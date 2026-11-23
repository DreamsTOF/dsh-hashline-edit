/**
 * `expand: "item"` — replace the whole syntax item that contains the anchor line (ADR-0031).
 *
 * One anchor is the model's entire act of naming a target: the AST decides where the item starts and
 * ends, so the model never restates a closing brace it cannot see and never hand-writes a doc comment
 * it would have to reproduce byte-exactly.
 *
 * Two authorities meet here and neither is inferred:
 *
 * - the licensing anchor still resolves through the session's leases — the same seam a range edit
 *   uses — so an anchor that was never served, or whose line identity is gone, still fails closed with
 *   the standard reject-and-serve rejection;
 * - the expanded start..end is the explicit authorization to replace the interior rows the model has
 *   not seen, computed from the same Tree-sitter machinery the read path expands with
 *   (`src/read-expansion/`): the innermost item whose span contains the anchor line, including its
 *   leading documentation/attributes and its closing delimiter.
 *
 * The replacement is written through the one line-list serializer the edit path uses
 * (`serializeLineList`), so the EOF and trailing-newline conventions are shared rather than copied.
 */
import { DomainError, type ExpandUnavailableReason } from "../domain-errors.js";
import { serializeLineList, changedRange } from "../hashline/apply.js";
import { defaultHashIdentity } from "../hashline/hash-identity.js";
import { resolveLeasedEdit } from "../hashline/lease-resolve.js";
import { warnUnicodeEsc, type HEdit, type LeaseSpanSource } from "../hashline/resolve.js";
import { createAstSpanProvider } from "../read-expansion/ast-provider.js";
import type { SpanProvider } from "../read-expansion/span-expansion.js";
import type { HashStore } from "../hash-store.js";
import {
  LITERAL_BYPASS_NOTICE,
  findNeverServedAnchorShapes,
  findServedHashEcho,
  trackServedEditRefusal,
  type ResolvedRange,
} from "../served-session/serve-render.js";
import { snapshotIOFor } from "../snapshot-store";
import { abortIf, splitLines } from "../utils.js";
import { applyAutoIndent, leadingWhitespaceOf, type IndentSummary } from "./edit-indent.js";
import type { ItemApplyOutcome } from "./types.js";

/**
 * The one provider an `expand` item reads through, created lazily so a session that never expands a
 * node pays nothing for the wasm runtime or the grammar cache. The read path composes its own provider
 * (Markdown, plain text, shell, optional qualified names); expansion is code-only by design, so the AST
 * provider alone is injected, and the dsh adapter may override it.
 */
let sharedProvider: SpanProvider | undefined;

function defaultExpandProvider(): SpanProvider {
  if (sharedProvider === undefined) sharedProvider = createAstSpanProvider();
  return sharedProvider;
}

/** The provider answer shape, named from the seam so no read-expansion type has to be re-declared. */
type SpanAnswer = Awaited<ReturnType<SpanProvider["enclosingSpan"]>>;

/** The innermost syntax item the provider placed around one line. */
interface ExpandedItem {
  startLine: number;
  endLine: number;
}

/**
 * The refusal a declined provider answer becomes. WHY one reason per condition instead of passing the
 * provider's internal word through: the model acts on the three causes differently (no grammar for this
 * file / the host has no grammar / no item owns the line), and the seam's own refusal vocabulary is an
 * audit concern, not a model-facing one.
 */
function refusalReasonOf(answer: SpanAnswer): ExpandUnavailableReason {
  if (answer === null) return "no-enclosing-item";
  if (!("refusal" in answer)) return "no-enclosing-item";
  switch (answer.refusal) {
    case "no_provider":
    case "not_text":
    case "toggle_off":
      return "non-code";
    case "grammar_unavailable":
    case "cold_grammar":
    case "runtime_absent":
      return "grammar-unavailable";
    default:
      return "no-enclosing-item";
  }
}

function expandUnavailable(args: {
  path: string;
  line: number;
  reason: ExpandUnavailableReason;
}): DomainError {
  return new DomainError("E_EXPAND_UNAVAILABLE", {
    path: args.path,
    line: args.line,
    reason: args.reason,
  });
}

/** Resolve the innermost item around `anchorLine`, refusing every answer that is not one closed item. */
async function resolveEnclosingItem(args: {
  provider: SpanProvider;
  absolutePath: string;
  filePath: string;
  anchorLine: number;
  totalLines: number;
}): Promise<ExpandedItem> {
  const answer = await args.provider.enclosingSpan(args.absolutePath, {
    offset: args.anchorLine,
    limit: 1,
  });
  if (answer === null || "refusal" in answer) {
    throw expandUnavailable({
      path: args.filePath,
      line: args.anchorLine,
      reason: refusalReasonOf(answer),
    });
  }
  const startLine = answer.start;
  const endLine = answer.end;
  // WHY: the provider's contract already pins the window; re-checking it here keeps a future provider
  // WHY: (or a mis-keyed fake) from moving the splice onto lines the anchor never licensed.
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    startLine > args.anchorLine ||
    endLine < args.anchorLine ||
    endLine > args.totalLines
  ) {
    throw expandUnavailable({
      path: args.filePath,
      line: args.anchorLine,
      reason: "stale-content",
    });
  }
  return { startLine, endLine };
}

/**
 * Replace one whole line range of `content` with `lines`, reusing the edit path's own serializer for the
 * trailing-newline and EOF conventions. The returned text is byte-identical outside the range.
 */
function replaceItemSpan(
  content: string,
  startLine: number,
  endLine: number,
  lines: readonly string[],
): string {
  const fileLines = splitLines(content);
  const out = [...fileLines.slice(0, startLine - 1), ...lines, ...fileLines.slice(endLine)];
  return serializeLineList(content, fileLines, undefined, out);
}

/** Everything the expansion needs from the pipeline's per-item state. */
export interface ExpandedItemInput {
  /** The parsed item: its bounds name the licensing anchor, its `content_lines` the replacement. */
  edit: HEdit;
  /** The item's admitted `indent` mode, when it carried one. */
  indent?: "auto";
  /** The working buffer this item applies to. */
  content: string;
  /** Content hashes of `content`, indexed by line. */
  hashes: string[];
  /** The session's served mirror, used by the served hash echo gate only. */
  served: (string | null)[];
  /** Canon digests parallel to `served`; empty means no evidence. */
  canonDigests: (string | null)[];
  identity: LeaseSpanSource;
  absolutePath: string;
  /** The path the model named, for refusal text. */
  filePath: string;
  mode: "general" | "literal";
  sessionKey: string;
  store: HashStore;
  blockedHashes?: ReadonlySet<string>;
  /** Override seam; absent means the lazily created AST provider. */
  provider: SpanProvider | undefined;
  signal?: AbortSignal;
}

/**
 * Apply one `expand: "item"` item: license the anchor, resolve the enclosing item, splice the
 * replacement, and return the same outcome shape a range edit returns so every later stage (identity
 * bookkeeping, drift, undo, commit, serve) is shared.
 */
export async function applyExpandedItem(input: ExpandedItemInput): Promise<ItemApplyOutcome> {
  abortIf(input.signal);

  const lines = splitLines(input.content);
  // WHY: the licensing anchor is resolved through the leases, never by content: an anchor the session
  // WHY: never held must fail with the standard rejection instead of being re-found by spelling.
  const leased = resolveLeasedEdit({
    edit: {
      content_lines: [],
      hash_bounds: [input.edit.hash_bounds[0], input.edit.hash_bounds[0]],
    },
    snapshot: {
      fileHashes: input.hashes,
      fileLines: lines,
      filePath: input.absolutePath,
    },
    served: input.served,
    source: input.identity,
  });
  const anchorLine = leased.resolved.hash_bounds[0].line;

  const provider = input.provider ?? defaultExpandProvider();
  const item = await resolveEnclosingItem({
    provider,
    absolutePath: input.absolutePath,
    filePath: input.filePath,
    anchorLine,
    totalLines: input.hashes.length,
  });

  let replacement = input.edit.content_lines;
  let indent: IndentSummary | undefined;
  if (input.indent === "auto" && replacement.length > 0) {
    const anchorText = lines[anchorLine - 1] ?? "";
    const rebased = applyAutoIndent(replacement.join("\n"), leadingWhitespaceOf(anchorText));
    if (rebased.changed) {
      replacement = rebased.text.split("\n");
      indent = {
        baseIndent: leadingWhitespaceOf(anchorText),
        strippedPrefix: rebased.strippedPrefix,
        changedLines: rebased.changedLines,
      };
    }
  }

  const nextContent = replaceItemSpan(input.content, item.startLine, item.endLine, replacement);
  const range: ResolvedRange = {
    startLine: item.startLine,
    endLine: item.endLine,
    startHash: input.hashes[item.startLine - 1]!,
    endHash: input.hashes[item.endLine - 1]!,
    delta: replacement.length - (item.endLine - item.startLine + 1),
  };

  const warnings: string[] = [];
  // WHY: the replacement reproduces served rows exactly like a range edit's `text`, so the same gate
  // WHY: reads it: one position-agnostic scan of the lines that will be written, no shape refusal.
  const echo = findServedHashEcho(replacement, input.served, input.canonDigests, 1);
  let literalBypass = false;
  if (echo !== undefined) {
    if (input.mode === "literal") {
      literalBypass = true;
      warnings.push(LITERAL_BYPASS_NOTICE);
    } else {
      const count = trackServedEditRefusal(
        input.sessionKey,
        input.absolutePath,
        input.edit.hash_bounds[0].hash,
        input.edit.hash_bounds[1].hash,
        replacement[echo.k - 1] ?? "",
      );
      throw new DomainError("E_SUSPICIOUS_TEXT", {
        target: "edit",
        path: input.filePath,
        line: echo.k,
        hash: echo.hash,
        servedLine: echo.servedLine,
        count,
      });
    }
  }

  const payloadEdit: HEdit = { ...input.edit, content_lines: replacement };
  warnUnicodeEsc(payloadEdit, warnings);
  const neverServedCount = findNeverServedAnchorShapes(replacement, input.served, 1).length;

  if (nextContent === input.content) {
    return {
      kind: "noop",
      range,
      noopEdit: {
        loc: input.edit.hash_bounds[0].hash,
        currentContent: lines.slice(item.startLine - 1, item.endLine).join("\n"),
      },
      anchorWarnings: warnings.length > 0 ? warnings : undefined,
      literalBypass,
      neverServedCount,
      ...(indent !== undefined ? { indent } : {}),
    };
  }

  // WHY: moving the file to zero bytes is refused for the same reason a range deletion is: the tool
  // WHY: has no empty-file write path, and the honest answer names the range instead of truncating.
  if (input.content !== "" && nextContent === "") {
    throw new DomainError("E_EMPTY_RANGE", {});
  }

  const removedHashes = new Set(input.hashes.slice(item.startLine - 1, item.endLine));
  // WHY: the working buffer is in-memory only — no snapshot and no lease is written here (spec
  // WHY: §3.2.4); the single materialization runs after `writeAtomic` in `apply`.
  const nextHashes = await defaultHashIdentity.hashesFor(nextContent, {
    path: input.absolutePath,
    prior: { content: input.content, hashes: input.hashes, removedHashes },
    persist: false,
    snapshotIO: snapshotIOFor(input.store),
    // SAFETY: the options object is typed by HashIdentity's internal parameter shape, which the caller
    // SAFETY: never sees; every field above is already typed, so the cast widens nothing.
    blockedHashes: input.blockedHashes as unknown as ReadonlySet<string> | undefined,
  } as unknown as Parameters<typeof defaultHashIdentity.hashesFor>[1]);
  const changed = changedRange(input.content, nextContent);

  return {
    kind: "applied",
    content: nextContent,
    hashes: nextHashes,
    removedHashes,
    range,
    firstChangedLine: changed?.firstChangedLine,
    lastChangedLine: changed?.lastChangedLine,
    anchorWarnings: warnings.length > 0 ? warnings : undefined,
    literalBypass,
    neverServedCount,
    sourceRange: undefined,
    mutationSpans: undefined,
    // WHY: the loop's fallback counts the item's own target span, which for an expansion is the one
    // WHY: anchor line rather than the whole item; the expansion reports its honest counts instead.
    mutationStats: {
      addedLines: replacement.length,
      removedLines: item.endLine - item.startLine + 1,
    },
    ...(indent !== undefined ? { indent } : {}),
  };
}
