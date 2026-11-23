/**
 * Post-edit syntax health: parse the committed text and report only NEWLY introduced errors.
 *
 * WHY this exists: a hash-anchored range edit can match both anchors, commit, and still swallow
 * or leave one extra brace — an off-by-one at a boundary. Nothing in the anchor machinery can see
 * that, and waiting for a compiler wastes a whole tool round. A tree parse is 1-3 ms and turns that
 * silently-wrong case into a same-call warning the model can self-heal from.
 *
 * The signal is deliberately narrow. It compares the error-node count of the file BEFORE the edit
 * with the count AFTER it and speaks only when the edit ADDED errors to a previously clean file.
 * A file that arrives broken stays silent (no baseline to attribute a new error to) and a clean
 * file stays clean. No grammar, no wasm host, or an abort all mean say nothing — this seam never
 * blocks, never fails a call, and never invents a diagnosis.
 *
 * @module dsh-hashline-edit/syntax-health
 */

import type { FileIO } from "./contracts.js";
import type { GrammarHandle, SyntaxNodeLike } from "../src/read-expansion/ast-span.js";
import { ensureGrammar } from "../src/read-expansion/grammar-cache.js";
import { loadWebTreeSitterGrammar } from "../src/read-expansion/grammar-runtime.js";
import { decodeUtf8Strict } from "../src/file-content/index.js";

/** Extensions this seam can parse, mapped to the grammar manifest key. */
const GRAMMAR_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "tsx",
  ".mjs": "tsx",
  ".cjs": "tsx",
  ".jsx": "tsx",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".vue": "vue",
};

/** The grammar key for one path, or undefined when no grammar covers its extension. */
export function grammarForPath(path: string): string | undefined {
  const lower = path.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return undefined;
  return GRAMMAR_BY_EXTENSION[lower.slice(dot)];
}

/**
 * Collect the 1-based start lines of the ERROR nodes, capped. `hasError` short-circuits clean
/**
 * Collect the 1-based start lines of the damaged nodes, capped.
 *
 * WHY two sources: an unbalanced brace usually yields an explicit `ERROR` node, but the parser
 * often reports an UNCLOSED construct as a MISSING token instead — the ancestors carry `hasError`
 * while no node has type `ERROR`. Reporting nothing there would miss the very case this seam
 * exists for, so the deepest damaged node's line is the fallback. `hasError` short-circuits clean
 * subtrees, so only the damaged region of the tree is visited.
 */
function errorLines(root: SyntaxNodeLike, cap: number): number[] {
  const found: number[] = [];
  let deepestDamaged: number | undefined;
  const visit = (node: SyntaxNodeLike): void => {
    if (!node.hasError) return;
    const line = node.startPosition.row + 1;
    if (node.type === "ERROR") {
      if (found.length < cap) found.push(line);
      return;
    }
    deepestDamaged = deepestDamaged === undefined ? line : Math.max(deepestDamaged, line);
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  if (found.length > 0) return [...new Set(found)].sort((a, b) => a - b);
  return deepestDamaged === undefined ? [] : [deepestDamaged];
}

/** True when the caller's signal already cancelled the call; a named helper because a second
 *  inline `aborted === true` check on the same signal is narrowed away by the compiler. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface SyntaxHealthOptions {
  /** Override the grammar lookup (tests). */
  readonly grammarFor?: (path: string) => Promise<GrammarHandle | undefined>;
  /** Abort signal from the hosting tool call. */
  readonly signal?: AbortSignal | undefined;
}

async function defaultGrammarFor(path: string): Promise<GrammarHandle | undefined> {
  const language = grammarForPath(path);
  if (language === undefined) return undefined;
  const artifact = await ensureGrammar(language);
  if (artifact === undefined) return undefined;
  return loadWebTreeSitterGrammar(artifact.bytes);
}

/**
 * Diagnose one committed edit.
 *
 * @returns a one-line model-facing warning when this edit INTRODUCED parse errors, else undefined.
 *          Never throws: every internal failure is no signal.
 */
export async function syntaxWarningForEdit(
  path: string,
  before: string,
  after: string,
  options: SyntaxHealthOptions = {},
): Promise<string | undefined> {
  if (before === after) return undefined;
  if (aborted(options.signal)) return undefined;
  try {
    const grammar = await (options.grammarFor ?? defaultGrammarFor)(path);
    if (grammar === undefined) return undefined;
    if (aborted(options.signal)) return undefined;

    const beforeTree = grammar.parse(before);
    // WHY: only a file that parsed cleanly before can be accused of a newly introduced error. A
    // WHY: file already carrying errors gives no baseline, so it stays silent by design.
    const beforeClean = beforeTree !== null && beforeTree.rootNode.hasError === false;
    beforeTree?.delete?.();
    if (beforeClean === false) return undefined;

    const afterTree = grammar.parse(after);
    if (afterTree === null) return undefined;
    let lines: number[];
    try {
      if (!afterTree.rootNode.hasError) return undefined;
      lines = errorLines(afterTree.rootNode, 5);
    } finally {
      afterTree.delete?.();
    }
    if (lines.length === 0) return undefined;

    const first = lines[0]!;
    const noun = lines.length === 1 ? "a syntax error" : "syntax errors";
    return [
      "[W_SYNTAX] This edit introduced " + noun + " near line " + lines.join(", ") + ".",
      "The file was committed as written. The usual cause is a replaced range that swallowed or left",
      "one extra closing brace or bracket — re-read around line " +
        first +
        " and correct the range.",
    ].join(" ");
  } catch {
    // WHY: a syntax warning is a bonus signal. A missing grammar, a wasm mismatch or a parser
    // WHY: crash must never surface as an edit failure.
    return undefined;
  }
}

/** A pre-edit snapshot: the absolute path and the text the file held before the write. */
export interface SyntaxBaseline {
  readonly path: string;
  readonly text: string;
}

/**
 * Read one path as strict UTF-8, or undefined when it cannot be admitted.
 * A file the host cannot decode has no parse baseline, so the seam stays silent.
 */
async function readText(
  io: Pick<FileIO, "read">,
  path: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    return decodeUtf8Strict(await io.read(path, signal), path);
  } catch {
    // SAFETY: unreadable, non-UTF-8 or aborted reads are all "no baseline".
    return undefined;
  }
}

/**
 * Snapshot one file's text BEFORE its edit commits, when a grammar covers its extension.
 *
 * WHY the extension gate comes first: a path no grammar parses never needs a read, so an edit to a
 * lockfile or a config pays nothing for this seam.
 * @param io - the call's filesystem seam.
 * @param path - the absolute path the edit will write.
 * @param signal - caller cancellation.
 * @returns the baseline, or undefined when the path is unsupported, unreadable or already aborted.
 */
export async function readSyntaxBaseline(
  io: Pick<FileIO, "read">,
  path: string,
  signal?: AbortSignal,
): Promise<SyntaxBaseline | undefined> {
  if (signal?.aborted === true) return undefined;
  if (grammarForPath(path) === undefined) return undefined;
  const text = await readText(io, path, signal);
  return text === undefined ? undefined : { path, text };
}

/**
 * Re-read the committed file and diagnose the edit against its baseline.
 *
 * Split from {@link syntaxWarningForEdit} so the pre-edit read happens before the write and the
 * post-edit read happens after it: one function cannot straddle the mutation it measures.
 * @param io - the call's filesystem seam.
 * @param baseline - the snapshot {@link readSyntaxBaseline} took before the write.
 * @param options - grammar override (tests) and caller cancellation.
 * @returns the model-facing warning, or undefined when the edit introduced no parse error.
 */
export async function syntaxWarningAfterEdit(
  io: Pick<FileIO, "read">,
  baseline: SyntaxBaseline,
  options: SyntaxHealthOptions = {},
): Promise<string | undefined> {
  const after = await readText(io, baseline.path, options.signal);
  if (after === undefined) return undefined;
  return syntaxWarningForEdit(baseline.path, baseline.text, after, options);
}
