/**
 * The codegraph source-view seam: rewrite the source blocks a codegraph query prints
 * into `HASH│content` rows served to the calling session.
 *
 * codegraph re-reads the files itself, so its blocks are verbatim on-disk source with
 * absolute line numbers (`explore`, `node`) or an absolute start line (`context`). The
 * seam verifies every row against the same governed decode the read tool uses, serves
 * the verified lines through that same seam, and only then rewrites the block; a block
 * that does not verify — a stale index, a binary file, an unreadable path — is left
 * exactly as codegraph printed it, because a guessed anchor is worse than none.
 *
 * @module dsh-hashline-edit/codegraph/view
 */
import { reportDiagnostic } from "../../src/diagnostics.js";
import { HASH_SEP } from "../../src/hashline/hash-identity.js";
import { lineGutter } from "../../src/hashline/gutter.js";
import { toCwd } from "../../src/paths.js";
import type { ToolDependencies } from "../contracts.js";
import { decodeFileLines, serveFileLines } from "../tools/read.js";

/** The file a source region belongs to, and the start line an unnumbered block begins at. */
interface FileContext {
  readonly file: string | undefined;
  readonly startLine: number | undefined;
}

/** One view request: codegraph's text plus where its relative paths resolve. */
export interface CodegraphViewRequest {
  /** The codegraph stdout to rewrite. */
  readonly text: string;
  /** Absolute project root the printed paths are relative to. */
  readonly projectPath: string;
  /** Session identity that keys the served anchors. */
  readonly sessionKey: string;
  /** Caller cancellation. */
  readonly signal: AbortSignal | undefined;
  /** Execution passed through to the host observation channel. */
  readonly exec: object;
}

/** The rewritten text plus the files whose lines were served. */
export interface CodegraphViewResult {
  readonly text: string;
  /** Absolute paths whose rows were served, ascending. */
  readonly servedFiles: readonly string[];
}

/** `**`path`** — symbols (kind), …`: the explore file header. */
const FILE_HEADER = /^\*\*`(.+?)`\*\* — /u;
/** `**path** — 427 lines, 34 symbols …`: node's file-mode header. */
const FILE_SUMMARY = /^\*\*(.+)\*\* — /u;
/** `**Location:** path:line`: node's symbol-mode location. */
const LOCATION = /^\*\*Location:\*\* (.+):(\d+)\b/u;
/** `#### Name (path:line)`: context's code-block section header. */
const CONTEXT_HEADER = /^#### .+ \((.+):(\d+)\)$/u;
/** `> ⚠`file` changed on disk after it was last indexed …`: node's full-current-source fallback. */
const DRIFT_NOTICE = /^> .*?`([^`]+)` changed on disk/u;
/** `41\tcode`: one numbered source row. */
const NUMBERED_ROW = /^(\d+)\t(.*)$/u;
/** An opening or closing code fence. */
const FENCE = /^```/u;

/** Per-call state shared by the block rewrites. */
interface AnchorState {
  readonly deps: ToolDependencies;
  readonly projectPath: string;
  readonly sessionKey: string;
  readonly signal: AbortSignal | undefined;
  readonly decoded: Map<string, Promise<string[] | undefined>>;
  readonly served: Set<string>;
}

/**
 * The printed file header a line introduces, when it introduces one.
 */
function contextOf(line: string): FileContext | undefined {
  const header = FILE_HEADER.exec(line);
  if (header !== null) return { file: header[1] ?? "", startLine: undefined };
  const location = LOCATION.exec(line);
  if (location !== null) return { file: location[1] ?? "", startLine: undefined };
  const summary = FILE_SUMMARY.exec(line);
  if (summary !== null) return { file: summary[1] ?? "", startLine: undefined };
  const section = CONTEXT_HEADER.exec(line);
  if (section !== null) return { file: section[1] ?? "", startLine: Number(section[2] ?? 0) };
  const drift = DRIFT_NOTICE.exec(line);
  if (drift !== null) return { file: drift[1] ?? "", startLine: undefined };
  return undefined;
}

/** The file's visible lines through the read seam, cached per view. */
function decodeOnce(state: AnchorState, file: string): Promise<string[] | undefined> {
  const cached = state.decoded.get(file);
  if (cached !== undefined) return cached;
  const pending = (async (): Promise<string[] | undefined> => {
    try {
      return await decodeFileLines(state.deps, {
        path: file,
        cwd: state.projectPath,
        signal: state.signal,
      });
    } catch {
      // WHY: an unreadable or non-UTF-8 target cannot be verified, which is exactly
      // WHY: the pass-through condition; the raw block stays as codegraph printed it.
      return undefined;
    }
  })();
  state.decoded.set(file, pending);
  return pending;
}

/**
 * Verify one ordered line set against the governed decode, then serve it and render
 * `HASH│content` rows. Returns undefined for any mismatch, so the caller can pass the
 * printed block through untouched.
 */
async function serveVerifiedRows(
  state: AnchorState,
  file: string,
  lineNumbers: readonly number[],
  texts: readonly string[],
): Promise<string[] | undefined> {
  if (lineNumbers.length === 0 || lineNumbers.length !== texts.length) return undefined;
  const disk = await decodeOnce(state, file);
  if (disk === undefined) return undefined;
  for (let index = 0; index < lineNumbers.length; index += 1) {
    const line = lineNumbers[index] ?? 0;
    if (line < 1 || line > disk.length) return undefined;
    if (disk[line - 1] !== (texts[index] ?? "")) return undefined;
  }
  const absolutePath = toCwd(file, state.projectPath);
  try {
    const served = await serveFileLines(state.deps, {
      path: absolutePath,
      cwd: state.projectPath,
      sessionKey: state.sessionKey,
      signal: state.signal,
      lineNumbers,
    });
    if (served.length !== lineNumbers.length) return undefined;
    const hashes = new Map(served.map((row) => [row.line, row.hash] as const));
    const rows: string[] = [];
    for (let index = 0; index < lineNumbers.length; index += 1) {
      const hash = hashes.get(lineNumbers[index] ?? 0);
      if (hash === undefined) return undefined;
      rows.push(`${lineGutter(lineNumbers[index] ?? 0)}${hash}${HASH_SEP}${texts[index] ?? ""}`);
    }
    state.served.add(absolutePath);
    return rows;
  } catch (error) {
    reportDiagnostic(
      "codegraph-view",
      `Could not serve ${file}; leaving the block as printed:`,
      error,
    );
    return undefined;
  }
}

/** Rewrite one ordered run of rows, or return them unchanged when it does not verify. */
async function anchorRun(
  state: AnchorState,
  context: FileContext,
  rows: readonly string[],
): Promise<string[]> {
  const file = context.file;
  if (file === undefined || file === "" || rows.length === 0) return [...rows];
  const matches = rows.map((row) => NUMBERED_ROW.exec(row));
  if (matches.every((match) => match !== null)) {
    const lineNumbers = matches.map((match) => Number(match?.[1] ?? 0));
    const texts = matches.map((match) => match?.[2] ?? "");
    return (await serveVerifiedRows(state, file, lineNumbers, texts)) ?? [...rows];
  }
  if (matches.every((match) => match === null) && context.startLine !== undefined) {
    const startLine = context.startLine;
    const lineNumbers = rows.map((_row, index) => startLine + index);
    return (await serveVerifiedRows(state, file, lineNumbers, [...rows])) ?? [...rows];
  }
  return [...rows];
}

/**
 * Rewrite a fenced body. Explore prints numbered runs separated by `(gap)` markers, so
 * each run is verified on its own and the markers stay verbatim; context prints one
 * unnumbered body per section header, which maps to a consecutive line window.
 */
async function anchorFencedBody(
  state: AnchorState,
  context: FileContext,
  rows: readonly string[],
): Promise<string[]> {
  const numbered = rows.some((row) => NUMBERED_ROW.test(row));
  if (!numbered) return anchorRun(state, context, rows);
  const out: string[] = [];
  let index = 0;
  while (index < rows.length) {
    const row = rows[index] ?? "";
    if (!NUMBERED_ROW.test(row)) {
      out.push(row);
      index += 1;
      continue;
    }
    let end = index;
    while (end < rows.length && NUMBERED_ROW.test(rows[end] ?? "")) end += 1;
    out.push(...(await anchorRun(state, context, rows.slice(index, end))));
    index = end;
  }
  return out;
}

/**
 * Serve every source region a codegraph query printed and rewrite it into anchored
 * rows. Regions that do not verify are copied through byte for byte.
 */
export async function anchorCodegraphView(
  deps: ToolDependencies,
  request: CodegraphViewRequest,
): Promise<CodegraphViewResult> {
  const state: AnchorState = {
    deps,
    projectPath: request.projectPath,
    sessionKey: request.sessionKey,
    signal: request.signal,
    decoded: new Map(),
    served: new Set(),
  };
  const lines = request.text.replace(/\r\n/gu, "\n").split("\n");
  const out: string[] = [];
  let context: FileContext = { file: undefined, startLine: undefined };
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (FENCE.test(line)) {
      let close = index + 1;
      while (close < lines.length && !FENCE.test(lines[close] ?? "")) close += 1;
      const body = lines.slice(index + 1, close);
      out.push(line, ...(await anchorFencedBody(state, context, body)));
      if (close < lines.length) {
        out.push(lines[close] ?? "");
        index = close + 1;
      } else {
        index = close;
      }
      continue;
    }
    const introduced = contextOf(line);
    if (introduced !== undefined) {
      context = introduced;
      out.push(line);
      index += 1;
      continue;
    }
    if (context.file !== undefined && NUMBERED_ROW.test(line)) {
      let end = index;
      while (end < lines.length && NUMBERED_ROW.test(lines[end] ?? "")) end += 1;
      out.push(...(await anchorRun(state, context, lines.slice(index, end))));
      index = end;
      continue;
    }
    out.push(line);
    index += 1;
  }
  for (const absolutePath of state.served) {
    await deps.observations?.publish(
      absolutePath,
      request.exec,
      request.signal === undefined ? undefined : { signal: request.signal },
    );
  }
  return { text: out.join("\n"), servedFiles: [...state.served].sort() };
}
