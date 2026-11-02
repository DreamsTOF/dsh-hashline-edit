/**
 * The dsh `read` tool: hash-anchored reads (`HASH│content` rows) that shadow
 * the built-in `read` on the agent's own scope layer. In the default `served`
 * mode every shown row is recorded as served, so a later `edit` can verify the
 * model was actually shown the lines it targets; `verbatim` mode is a plain
 * reference read that grants no anchor and leaves served state untouched.
 *
 * Host boundary: `src/read.ts` is the pi tool (TUI renderers, prompt snippets,
 * pi session plumbing). This module is the dsh-shaped wrapper over the same
 * host-agnostic core — admission, `prepareFile`, the served-session store and
 * the served-span fan-out. No `@earendil-works/pi-*` import lives here.
 *
 * Surface decisions (each mirrors the core's own contract):
 * - `mode` defaults to `served`; `verbatim` renders the identical page with no
 *   anchor prefix and performs no serve write (no lease, snapshot, mirror,
 *   epoch, drift clear, or span notification).
 * - `around_anchor` windows are admitted and resolved against this session's
 *   active lineage, for both modes (spec §4.3 carries no mode qualifier); only
 *   a served read leases the rows it renders.
 * - read expansion (AST widening) is inert: the host does not inject a
 *   `SpanProvider`, which is the core's own no-provider behavior.
 * - ADR-0043 stat-identity adoption is skipped: the wrapper materializes every
 *   read from its content, so a page is never served from a stat identity it
 *   could not prove. The cost is one content hash per read, not correctness.
 * @module dsh-hashline-edit/tools/read
 */

import { defineTool, type ToolDefinition, type ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { FileIO, ToolDependencies } from "../contracts.js";
import {
  decodeNormText,
  fileSnap,
  loadFileKindAndText,
  prepareFile,
  type LFile,
  type NormText,
  type PrepareResult,
} from "../../src/file-content/index.js";
import {
  admitReadRequest,
  planWindows,
  type AnchorResolver,
  type RawReadParams,
  type WindowPlan,
} from "../../src/file-content/admission.js";
import { MAX_READ_WINDOWS, SERVED_MAX_LINES } from "../../src/constants.js";
import { DomainError, withPayloadSubject } from "../../src/domain-errors.js";
import { reportDiagnostic } from "../../src/diagnostics.js";
import { contentChecksum } from "../../src/hashline/hasher.js";
import { loadHashStore } from "../../src/hash-store.js";
import { toCwd } from "../../src/paths.js";
import { notifyServedSpans, servedRowsToSpans } from "../../src/served-spans.js";
import { sessionFromContext } from "../../src/served-session/index.js";
import { snapshotHashFor, upsertSnapshotsFor } from "../../src/snapshot-store/index.js";
import { valAccess } from "../../src/validation.js";
import { resolveToolContext, upstreamContext } from "./context.js";

/** dsh tool name; the agent-layer registration shadows the preset's built-in `read`. */
const READ_TOOL_NAME = "read";

const READ_DESCRIPTION =
  "Read a file as hash-anchored rows (`HASH│content`). In the default `served` mode the 4-character " +
  "anchor before each line is the line identity an `edit` call must use, and every row shown is " +
  "recorded as served for this session. `verbatim` mode returns the same page as plain text with " +
  "no anchors, so nothing is served. Supports a single offset/limit page, several line windows " +
  "(offset/limit or around_anchor ± radius), and an explicit text encoding for files that are not " +
  "UTF-8.";

/** The canonical encoding names this tool can decode, in the order the refusal lists them. */
const SUPPORTED_ENCODINGS = [
  "utf8",
  "utf16le",
  "utf16be",
  "gbk",
  "big5",
  "shift_jis",
  "euc-kr",
  "windows-1251",
  "iso-8859-1",
] as const;

/** The non-UTF-8 names the model-facing schema advertises. */
const ADVERTISED_ENCODINGS = "gbk, big5, shift_jis, euc-kr, windows-1251, utf16le";

/** The render modes admission accepts; `served` is the default. */
const RENDER_MODES = ["served", "verbatim"] as const;

/**
 * Case-insensitive aliases collapsed onto a WHATWG decoder label. WHY a local
 * table instead of a dependency: every label below is served by Node's own
 * `TextDecoder` (full-ICU builds), so reopening a legacy-encoded file needs no
 * new package.
 */
const ENCODING_LABELS: Readonly<Record<string, string>> = {
  utf8: "utf-8",
  utf8bom: "utf-8",
  utf16le: "utf-16le",
  utf16be: "utf-16be",
  gbk: "gbk",
  gb18030: "gb18030",
  gb2312: "gbk",
  big5: "big5",
  shiftjis: "shift_jis",
  sjis: "shift_jis",
  euckr: "euc-kr",
  windows1251: "windows-1251",
  cp1251: "windows-1251",
  iso88591: "iso-8859-1",
  latin1: "iso-8859-1",
};

/** Resolve one user-supplied encoding name to a decoder label, or `undefined`. */
function normalizeEncoding(input: string): string | undefined {
  const compact = input
    .trim()
    .toLowerCase()
    .replace(/[-_\s]/g, "");
  return ENCODING_LABELS[compact];
}

/** The `{ text, warning? }` value the tool returns; `warning` is a separate second block. */
interface ReadResult {
  text: string;
  warning?: string;
}

/**
 * Decode the file's raw bytes under an explicit encoding. WHY this reads
 * through `deps.io` instead of the core's node:fs-bound loader: the encoding
 * override is a host concern (the platform lane owns byte-level decode
 * governance), and the `FileIO` seam is where a dsh deployment's bytes are
 * read. The decoded text is then handed back to the core as a preloaded file,
 * so admission and anchor derivation still run on the core's normalized text.
 */
async function decodeWithEncoding(
  io: FileIO,
  absolutePath: string,
  input: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const label = normalizeEncoding(input);
  if (label === undefined) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: `Unknown encoding: ${input}. Supported: ${SUPPORTED_ENCODINGS.join(", ")}`,
    });
  }
  const bytes = await io.read(absolutePath, signal);
  try {
    // WHY: ignoreBOM — the core's `decodeNormText` strips a leading BOM itself,
    // WHY: so the seam hands over the decoded code units unchanged.
    return new TextDecoder(label, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new DomainError("E_UNSUPPORTED_FILE", {
      path: absolutePath,
      kind: "binary",
      description: `bytes cannot be decoded as ${input}`,
    });
  }
}

/**
 * Drop the loader's `stats` from a preloaded text file. WHY: `prepareFile` uses
 * `stats` for ADR-0043 stat-identity adoption, which serves only the page's
 * anchors; this wrapper then materializes the *whole* file's identity, so the
 * two disagree. Without `stats` the core derives the full anchor array, which
 * is exactly what the materialization descriptor needs.
 */
function withoutStats(file: LFile): LFile {
  if (file.kind !== "text") return file;
  return {
    kind: "text",
    text: file.text,
    ...(file.hadUtf8DecodeErrors === true ? { hadUtf8DecodeErrors: true as const } : {}),
  };
}

/** The `E_UNSUPPORTED_FILE` one non-text target owes, shaped exactly like the core's. */
function unsupportedFile(path: string, prepared: PrepareResult): DomainError {
  if (prepared.kind === "directory") {
    return new DomainError("E_UNSUPPORTED_FILE", { path, kind: "directory" });
  }
  if (prepared.kind === "binary") {
    return new DomainError("E_UNSUPPORTED_FILE", {
      path,
      kind: "binary",
      ...(prepared.description !== undefined ? { description: prepared.description } : {}),
    });
  }
  return new DomainError("E_UNSUPPORTED_FILE", { path, kind: "image" });
}

/**
 * The page request `prepareFile` should render. WHY a single offset window
 * becomes `offset`/`limit` instead of a one-entry `windows`: both render the
 * same rows, but only the single-page form carries the core's continuation
 * contract for a lone page.
 */
function pageOptions(plan: WindowPlan): {
  offset?: number;
  limit?: number;
  windows?: Array<{ offset: number; limit: number }>;
} {
  const windows = plan.windows;
  if (windows === undefined) return {};
  if (windows.length === 1) {
    const only = windows[0];
    if (only !== undefined) return { offset: only.offset, limit: only.limit };
  }
  return { windows };
}

/** The snapshot id of the version this read observed, best-effort (absence never fails a read). */
async function snapshotIdOf(prepared: PrepareResult): Promise<string | undefined> {
  try {
    const snapshot = await fileSnap(
      prepared.absolutePath,
      contentChecksum(prepared.normalized),
      prepared.stats,
    );
    return snapshot.snapshotId;
  } catch {
    return undefined;
  }
}

/**
 * Record the served rows for this dsh session and materialize the snapshot
 * their leases bind to. WHY both: the mirror is what later reads/edits consult
 * for what this session has seen, while the leases are what resolve an anchor
 * to a line identity. The materialization transaction grants the leases and
 * the mirror write follows it, exactly as the core read path does.
 */
async function recordServed(
  prepared: PrepareResult,
  plan: WindowPlan,
  sessionKey: string,
): Promise<string | undefined> {
  const rows = prepared.served;
  const snapshotHash = snapshotHashFor(prepared.normalized);
  const isFullRead = plan.windows === undefined && prepared.truncation === undefined;
  let warning: string | undefined;
  try {
    await upsertSnapshotsFor([
      {
        descriptor: {
          path: prepared.absolutePath,
          snapshotHash,
          lineCount: prepared.lineTotals.split,
          hashes: prepared.fileHashes,
          content: prepared.normalized,
        },
        options: { retireLeases: true, leases: { sessionKey, rows } },
      },
    ]);
  } catch (error) {
    // WHY: read rows are already computed and useful; a missed materialization
    // WHY: degrades the next edit to its fail-closed path. The model is warned in
    // WHY: a separate block, so it does not edit anchors that failed to record.
    reportDiagnostic("read", "Failed to commit read-path snapshot materialization:", error);
    warning =
      "The rows above were shown, but their anchors were NOT recorded as served; " +
      "re-read the file before editing.";
  }
  const session = sessionFromContext(
    { sessionManager: { getSessionId: () => sessionKey } },
    prepared.absolutePath,
  );
  const snapshotId = isFullRead ? await snapshotIdOf(prepared) : undefined;
  await session.recordEpoch({
    rows,
    lineCount: prepared.lineTotals.visible,
    ...(isFullRead ? { fullReadHashes: prepared.fileHashes } : {}),
    ...(isFullRead && snapshotId !== undefined ? { snapshotId } : {}),
    isFullRead,
  });
  if (isFullRead) await session.clearDrift();
  notifyServedSpans({
    filePath: prepared.absolutePath,
    spans: servedRowsToSpans(rows),
    source: "read",
    content: prepared.normalized,
  });
  return warning;
}

/**
 * Resolve `around_anchor` windows against this session's active lineage. WHY
 * the file is decoded here as well as in `prepareFile`: a window's line number
 * is not known until its anchor resolves, so the resolver needs the normalized
 * content before the page request exists. The decode is capped exactly where
 * the served path caps it (`verbatim` reads anchor windows against uncapped
 * content, matching the core's mode-dependent cap).
 */
async function resolveAnchorWindows(
  request: { file: string; mode: "served" | "verbatim" },
  ctx: { cwd: string; sessionKey: string; signal: AbortSignal | undefined },
  preloaded: LFile,
  store: Awaited<ReturnType<typeof loadHashStore>>,
): Promise<AnchorResolver | undefined> {
  if (preloaded.kind !== "text") return undefined;
  const resolved: NormText = await decodeNormText(request.file, ctx.cwd, {
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...(request.mode === "served" ? { maxLines: SERVED_MAX_LINES } : {}),
    preloadedFile: preloaded,
  });
  return {
    sessionKey: ctx.sessionKey,
    absolutePath: resolved.absolutePath,
    normalized: resolved.normalized,
    store,
  };
}

/** One read call: admit, load/decode, render the page, then (served only) record what was served. */
async function readAndServe(
  deps: ToolDependencies,
  rawArgs: unknown,
  exec: ToolRunContext,
): Promise<ReadResult> {
  const ctx = resolveToolContext(exec);
  const raw = rawArgs as RawReadParams;
  const requestedEncoding = raw.encoding;
  if (requestedEncoding !== undefined && typeof requestedEncoding !== "string") {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'Read request field "encoding" must be a string.',
    });
  }
  const encoding =
    typeof requestedEncoding === "string" && requestedEncoding !== ""
      ? requestedEncoding
      : undefined;

  const request = admitReadRequest(raw);
  const mode = request.mode;
  const absolutePath = toCwd(request.file, ctx.cwd);
  ctx.signal?.throwIfAborted();
  await valAccess(absolutePath, request.file);

  let preloaded: LFile;
  if (encoding === undefined) {
    preloaded = withoutStats(
      await loadFileKindAndText(absolutePath, { displayPath: request.file }),
    );
  } else {
    preloaded = {
      kind: "text",
      text: await decodeWithEncoding(deps.io, absolutePath, encoding, ctx.signal),
    };
  }

  const wantsAnchor = request.windows?.some((window) => window.kind === "anchor") === true;
  // WHY: the store opens only when this call can touch lineage — a served read,
  // WHY: or an anchor window that resolves against it (spec §4.3, no mode gate).
  const store = mode === "served" || wantsAnchor ? await loadHashStore() : undefined;
  const resolver =
    wantsAnchor && store !== undefined
      ? await resolveAnchorWindows(request, ctx, preloaded, store)
      : undefined;
  const plan = planWindows(request, resolver);
  if (plan.omittedAll) {
    return { text: plan.warnings.join("\n") };
  }

  const prepared = await prepareFile(request.file, ctx.cwd, {
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...pageOptions(plan),
    maxLines: SERVED_MAX_LINES,
    render: mode,
    ...(store !== undefined ? { store } : {}),
    noPersist: true,
    preloadedFile: preloaded,
  });
  if (prepared.kind !== "text") throw unsupportedFile(request.file, prepared);

  const text = [
    ...(plan.warnings.length > 0 ? [plan.warnings.join("\n")] : []),
    prepared.preview,
  ].join("\n\n");
  // WHY: a verbatim read is a reference read — it must not write served state
  // WHY: (no lease, snapshot, mirror, epoch, drift clear, or span notification).
  if (mode === "verbatim") return { text };
  const warning = await recordServed(
    prepared,
    plan,
    upstreamContext(ctx).sessionManager.getSessionId(),
  );
  return { text, ...(warning !== undefined ? { warning } : {}) };
}

/**
 * Build the dsh `read` tool definition. The host lane registers it on each
 * agent's own scope, so it shadows the preset's built-in `read` for that agent.
 */
export function buildReadTool(deps: ToolDependencies): ToolDefinition {
  return defineTool({
    name: READ_TOOL_NAME,
    description: READ_DESCRIPTION,
    parameters: {
      path: {
        type: "string",
        required: true,
        description: "Path to the file to read (relative or absolute).",
      },
      offset: {
        type: "number",
        description: "Line number to start reading from (1-indexed). Defaults to 1.",
      },
      limit: {
        type: "number",
        description:
          "Maximum number of lines to read. Defaults to 50 when `offset` names a window without one.",
      },
      windows: {
        type: "array",
        description:
          `Optional array of up to ${MAX_READ_WINDOWS} line windows to read in a single call. ` +
          "Each window is either an offset/limit range or an around_anchor radius around a " +
          "4-character anchor this session served; every served row is usable in one edit.",
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                around_anchor: {
                  type: "string",
                  required: true,
                  description:
                    "A 4-character anchor this session served: the window centres on its line",
                },
                radius: {
                  type: "number",
                  description: "Lines before and after the anchor (default 10)",
                },
              },
            },
            {
              type: "object",
              additionalProperties: false,
              properties: {
                offset: {
                  type: "number",
                  required: true,
                  description: "Line number to start reading from (1-indexed)",
                },
                limit: {
                  type: "number",
                  required: true,
                  description: "Maximum number of lines to read",
                },
              },
            },
          ],
        },
      },
      mode: {
        type: "string",
        enum: RENDER_MODES,
        description:
          'Render mode: "served" (default) returns each line as a 4-character anchor plus content ' +
          'and records every shown row as served; "verbatim" returns the same lines as plain text ' +
          "with no anchors and serves nothing, so an edit cannot target those lines.",
      },
      encoding: {
        type: "string",
        description:
          `Text encoding to reopen the file with (e.g. ${ADVERTISED_ENCODINGS}). ` +
          "Case-insensitive.",
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string", required: true },
          warning: { type: "string" },
        },
        additionalProperties: false,
      },
      render: (_args, value) => {
        const blocks: Array<{ type: "text"; text: string }> = [{ type: "text", text: value.text }];
        if (value.warning !== undefined) blocks.push({ type: "text", text: value.warning });
        return blocks;
      },
    },
    async execute(args, exec) {
      try {
        return await readAndServe(deps, args, exec);
      } catch (error) {
        throw withPayloadSubject(error, "read");
      }
    },
  });
}
