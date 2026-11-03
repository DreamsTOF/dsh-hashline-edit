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
 * - Read expansion mirrors `src/read.ts`: the host entry injects the composed
 *   provider (`createDefaultReadSpanProvider`), the `read.expansion` mode and
 *   every attempt's audit record come from the core seams, and a missing
 *   provider or unavailable grammar degrades to the exact requested window —
 *   expansion never fails a read.
 * - ADR-0043 stat-identity adoption mirrors the core: on the default decode path
 *   the loader's stat identity (ino/size/mtime/ctime) is passed through, so an
 *   unchanged file adopts its committed snapshot and reuses its anchors; a moved
 *   identity re-materializes, and a lying identity still falls back to the
 *   content hash.
 * @module dsh-hashline-edit/tools/read
 */

import { defineTool, type ToolDefinition, type ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { ToolDependencies } from "../contracts.js";
import { stopwatch } from "../metrics/events.js";
import {
  errorCodeOf,
  pathOf,
  readCharsOut,
  servedLineCount,
  warningCodeOf,
} from "../metrics/instrument.js";
import {
  DEFAULT_ENCODING_CONFIG,
  decodeForOpen,
  recordEncodingState,
  stateFromDecode,
  versionOfStat,
  type DecodeResult,
  type EncodingConfig,
} from "../encoding.js";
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
  type AdmittedRequest,
  type AnchorResolver,
  type RawReadParams,
  type RenderMode,
  type WindowPlan,
} from "../../src/file-content/admission.js";
import { visibleLineTotal, walkLines } from "../../src/file-content/line-walker.js";
import { MAX_READ_WINDOWS, SERVED_MAX_LINES } from "../../src/constants.js";
import { DomainError, withPayloadSubject } from "../../src/domain-errors.js";
import { reportDiagnostic, reportWarning } from "../../src/diagnostics.js";
import { contentChecksum } from "../../src/hashline/hasher.js";
import { lineHashes } from "../../src/hashline/hash-identity.js";
import { loadHashStore } from "../../src/hash-store.js";
import { toCwd } from "../../src/paths.js";
import type { CoreReadIo } from "../../src/io-port.js";
import {
  recordReadExpansion,
  recordReadExpansionRuntimeAbsent,
  recordReadExpansionToggleOff,
  type ReadExpansionLogEntry,
} from "../../src/read-expansion/audit.js";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider.js";
import {
  applyExpansions,
  expansionNotes,
  foldWindows,
  widenWindow,
  TRIGGER_MAX,
  type ExpandedRead,
  type ExpansionDecision,
  type FoldedWindow,
  type OffsetWindow,
  type SpanProvider,
} from "../../src/read-expansion/span-expansion.js";
import { resolveReadExpansionModeWithSource } from "../../src/read-expansion-config.js";
import { notifyServedSpans, servedRowsToSpans } from "../../src/served-spans.js";
import { sessionFromContext } from "../../src/served-session/index.js";
import {
  adoptStatSnapshotFor,
  snapshotHashFor,
  snapshotIOFor,
  upsertSnapshotsFor,
} from "../../src/snapshot-store/index.js";
import { splitLines, visLines } from "../../src/utils.js";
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
  "UTF-8. A small requested window may widen to its enclosing function, method or section; a " +
  "`[widened …]` note names the block that was served.";

/** The non-UTF-8 names the model-facing schema advertises. */
const ADVERTISED_ENCODINGS = "gbk, big5, shift_jis, euc-kr, windows-1251, utf16le";

/** The render modes admission accepts; `served` is the default. */
const RENDER_MODES = ["served", "verbatim"] as const;

/** The `{ text, warning? }` value the tool returns; `warning` is a separate second block. */
interface ReadResult {
  text: string;
  warning?: string;
}

/** Optional host wiring for the read tool, mirroring `regRead`'s provider option. */
export interface ReadToolOptions {
  /**
   * Read-expansion provider. Absent keeps the exact pre-expansion read — the
   * same no-provider behavior as `src/read.ts` without `options.spanProvider`.
   */
  readonly spanProvider?: SpanProvider;
}

/**
 * The production read-expansion provider. The host entry creates one per agent
 * install (matching the pi entry's one-per-plugin `createReadSpanProvider()`),
 * then hands it to {@link buildReadTool} through {@link ReadToolOptions}.
 */
export function createDefaultReadSpanProvider(io?: CoreReadIo): SpanProvider {
  const readTextFile =
    io === undefined
      ? undefined
      : async (path: string): Promise<string | undefined> => {
          try {
            return new TextDecoder("utf-8", { fatal: false }).decode(
              await io.readFile(await io.resolve(path)),
            );
          } catch {
            return undefined;
          }
        };
  return createReadSpanProvider(readTextFile === undefined ? {} : { readTextFile });
}

/**
 * Decode the file's raw bytes through the host encoding governance (explicit hint
 * → BOM sniff → strict UTF-8 → autoGuess gate → Top-3). WHY through `deps.io`:
 * byte-level encoding is a host concern and the `FileIO` seam is where a dsh
 * deployment's bytes live; the decoded text is handed back to the core as a
 * preloaded file so admission and anchor derivation still run on the core's
 * normalized text.
 */
function decodeGoverned(
  bytes: Uint8Array,
  displayPath: string,
  encodingHint: string | undefined,
  config: EncodingConfig = DEFAULT_ENCODING_CONFIG,
): DecodeResult {
  return decodeForOpen(bytes, config, {
    displayPath,
    ...(encodingHint === undefined ? {} : { encodingHint }),
  });
}

/** Read raw bytes through the bridge when present; local FileIO otherwise. */
async function readTargetBytes(
  deps: ToolDependencies,
  absolutePath: string,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  const io = deps.coreIo;
  if (io === undefined) return deps.io.read(absolutePath, signal);
  return io.readFile(await io.resolve(absolutePath), signal);
}

/** True for a missing-file error, whichever layer reported it. */
function isMissingFileError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "E_NOT_FOUND";
}

/** Version token for the encoding memo; undefined for identity-less backends. */
async function versionOfTarget(
  deps: ToolDependencies,
  absolutePath: string,
  signal: AbortSignal | undefined,
  stats?: { readonly size: number; readonly mtimeMs: number },
): Promise<string | undefined> {
  if (stats !== undefined) return versionOfStat(stats);
  const io = deps.coreIo;
  if (io === undefined) return versionOfStat(await deps.io.stat(absolutePath, signal));
  const info = await io.stat(await io.resolve(absolutePath));
  return info.size !== undefined && info.identity !== undefined
    ? versionOfStat({ size: info.size, mtimeMs: info.identity.mtimeMs })
    : undefined;
}

/**
 * Load the target and decode it through governance. WHY the loader still runs
 * first on the no-hint path: it classifies a directory or an image and enforces
 * the byte/sniff guard, which a decode refusal alone cannot name; a target the
 * loader calls `binary` is still decode-first, because a BOM (UTF-16 is not
 * UTF-8) is exactly the case governance resolves that the loader rejects.
 */
async function loadGovernedText(
  deps: ToolDependencies,
  absolutePath: string,
  displayPath: string,
  encoding: string | undefined,
  signal: AbortSignal | undefined,
  config: EncodingConfig = DEFAULT_ENCODING_CONFIG,
): Promise<{ preloaded: LFile; decoded: DecodeResult }> {
  if (encoding !== undefined) {
    // WHY: an explicit encoding reinterprets the bytes, so the committed snapshot's
    // WHY: normalized text cannot be assumed to match this read; withhold the stat
    // WHY: identity and let the content hash decide.
    const decoded = decodeGoverned(
      await readTargetBytes(deps, absolutePath, signal),
      displayPath,
      encoding,
      config,
    );
    return { preloaded: { kind: "text", text: decoded.text }, decoded };
  }
  const loaded = await loadFileKindAndText(absolutePath, {
    displayPath,
    ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (loaded.kind === "directory") throw unsupportedLoaded(displayPath, loaded);
  try {
    const decoded = decodeGoverned(
      await readTargetBytes(deps, absolutePath, signal),
      displayPath,
      undefined,
      config,
    );
    // WHY: the loader's stat identity is what ADR-0043 adoption needs; it is
    // WHY: offered only on this default decode path, where a committed snapshot
    // WHY: was authored by the same decode.
    const stats = loaded.kind === "text" ? loaded.stats : undefined;
    return {
      preloaded: {
        kind: "text",
        text: decoded.text,
        ...(stats !== undefined ? { stats } : {}),
      },
      decoded,
    };
  } catch (error) {
    // WHY: the loader names the richer kind (an image is not a mis-encoded text
    // WHY: file); a text-classified target keeps the governance refusal with its Top-3.
    if (loaded.kind !== "text") throw unsupportedLoaded(displayPath, loaded);
    throw error;
  }
}

/**
 * The `E_UNSUPPORTED_FILE` one loader-classified non-text target owes, shaped
 * exactly like the core's. WHY not reuse `unsupportedFile`: that helper takes a
 * `PrepareResult`, and the governance path refuses before `prepareFile` runs.
 */
function unsupportedLoaded(path: string, file: LFile): DomainError {
  if (file.kind === "directory") {
    return new DomainError("E_UNSUPPORTED_FILE", { path, kind: "directory" });
  }
  if (file.kind === "binary") {
    return new DomainError("E_UNSUPPORTED_FILE", {
      path,
      kind: "binary",
      ...(file.description !== undefined ? { description: file.description } : {}),
    });
  }
  return new DomainError("E_UNSUPPORTED_FILE", { path, kind: "image" });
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

/** Whether an original requested window sits inside a folded span. */
function windowInside(outer: OffsetWindow, inner: OffsetWindow): boolean {
  return (
    inner.offset >= outer.offset && inner.offset + inner.limit - 1 <= outer.offset + outer.limit - 1
  );
}

/** One audit record for an applied or refused expansion attempt. */
function auditEntryFor(
  decision: ExpansionDecision,
  group: FoldedWindow,
  file: string,
  mode: RenderMode,
): ReadExpansionLogEntry {
  const base = { file, mode, requested: group.requested, outcome: decision.outcome } as const;
  if (decision.outcome === "applied") {
    const { window, record } = decision.expansion;
    return {
      ...base,
      served: { startLine: window.offset, endLine: window.offset + window.limit - 1 },
      label: `${record.kind} ${record.name}`,
      kind: record.kind,
      name: record.name,
      source: record.source,
      ...(record.clamped === true ? { clamped: true } : {}),
      ...(record.source === "md" ? { section: record.span } : {}),
    };
  }
  return {
    ...base,
    reason: decision.reason,
    ...(decision.span === undefined ? {} : { section: decision.span }),
    ...(decision.kind === undefined ? {} : { kind: decision.kind }),
    ...(decision.name === undefined ? {} : { name: decision.name }),
    ...(decision.source === undefined ? {} : { source: decision.source }),
    ...(decision.language === undefined ? {} : { language: decision.language }),
    ...(decision.blockSize === undefined ? {} : { blockSize: decision.blockSize }),
    ...(decision.kind === undefined || decision.name === undefined
      ? {}
      : { label: `${decision.kind} ${decision.name}` }),
  };
}

/** What one requested page became after the expansion attempt. */
interface ExpansionOutcome {
  expandedRead?: ExpandedRead;
}

/** Everything one expansion attempt needs from the read it belongs to. */
interface ExpansionRequest {
  readonly provider: SpanProvider;
  readonly request: AdmittedRequest;
  readonly plan: WindowPlan;
  readonly mode: RenderMode;
  readonly cwd: string;
  readonly sessionKey: string;
  /** The normalized text, decoded lazily (and only once) through the read's own seam. */
  readonly normalized: () => Promise<NormText | undefined>;
}

/**
 * The expansion step of one read, mirroring `src/read.ts`: resolve the
 * `read.expansion` rung, fold the requested windows, widen each fold against
 * the provider, and audit every attempt. WHY it returns the plan's replacement
 * instead of throwing: a missing grammar, a cold fetch or a provider fault is
 * "no boundary", so the caller renders exactly the window it was asked for.
 */
async function expandPage(input: ExpansionRequest): Promise<ExpansionOutcome> {
  const { provider, request, plan, mode, cwd, sessionKey } = input;
  const windows = plan.windows;
  if (windows === undefined || windows.length === 0) return {};
  const readExpansion = resolveReadExpansionModeWithSource(cwd, (reason) =>
    reportWarning("read-expansion", reason),
  );
  if (readExpansion.value === "off") {
    // WHY: off still answers "why did this read not widen?" without provider work.
    for (const group of foldWindows(windows)) {
      recordReadExpansionToggleOff(
        auditEntryFor({ outcome: "refused", reason: "toggle_off" }, group, request.file, mode),
        sessionKey,
        readExpansion.source,
      );
    }
    return {};
  }

  const folded = foldWindows(windows);
  const needsText = folded.some((group) => group.window.limit <= TRIGGER_MAX);
  let totalLines = 0;
  let textReady = true;
  if (needsText) {
    const resolved = await input.normalized();
    textReady = resolved !== undefined;
    if (resolved !== undefined) {
      totalLines = visibleLineTotal(resolved.normalized, walkLines(resolved.normalized).total);
    }
  }

  const decisions: ExpansionDecision[] = [];
  for (const group of folded) {
    const decision: ExpansionDecision =
      group.window.limit > TRIGGER_MAX
        ? { outcome: "refused", reason: "above_trigger" }
        : !textReady
          ? { outcome: "refused", reason: "not_text" }
          : await widenWindow({
              file: toCwd(request.file, cwd),
              totalLines,
              window: group.window,
              requested: group.requested,
              provider,
            });
    decisions.push(decision);
    const entry = auditEntryFor(decision, group, request.file, mode);
    if (decision.outcome === "refused" && decision.reason === "runtime_absent") {
      recordReadExpansionRuntimeAbsent(entry, sessionKey, readExpansion.source);
    } else {
      recordReadExpansion(entry, sessionKey, readExpansion.source);
    }
  }

  const servedWindows = windows.map((window) => {
    const index = folded.findIndex((group) => windowInside(group.window, window));
    const decision = index < 0 ? undefined : decisions[index];
    return decision?.outcome === "applied" ? decision.expansion.window : window;
  });
  const applied = decisions.flatMap((decision) =>
    decision.outcome === "applied" ? [decision.expansion] : [],
  );
  const expandedRead = applyExpansions(servedWindows, applied);
  return expandedRead === undefined ? {} : { expandedRead };
}

/** The snapshot id of the version this read observed, best-effort (absence never fails a read). */
async function snapshotIdOf(prepared: PrepareResult): Promise<string | undefined> {
  // WHY: identity-less backends have no ADR-0043 epoch id; content hashing still
  // WHY: materializes the snapshot, so absence is not a read failure.
  if (prepared.stats === undefined) return undefined;
  try {
    const snapshot = await fileSnap(
      prepared.absolutePath,
      contentChecksum(prepared.normalized),
      prepared.stats,
    );
    return snapshot?.snapshotId;
  } catch {
    return undefined;
  }
}

/**
 * The full anchor array a materialization descriptor must carry. WHY it can be
 * shorter after a stat adoption: ADR-0043 serves only the page's anchors, so a
 * fallback after a failed adoption re-derives the rest without persisting.
 */
async function fullHashesFor(prepared: PrepareResult): Promise<string[]> {
  if (prepared.fileHashes.length === prepared.lineTotals.split) return prepared.fileHashes;
  return lineHashes(
    prepared.normalized,
    prepared.absolutePath,
    undefined,
    snapshotIOFor(await loadHashStore()),
    false,
  );
}

/**
 * Record the served rows for this dsh session and materialize (or adopt) the
 * snapshot their leases bind to. WHY both: the mirror is what later reads/edits
 * consult for what this session has seen, while the leases are what resolve an
 * anchor to a line identity. An unchanged stat identity adopts its committed
 * snapshot (ADR-0043) and reuses that lineage; everything else materializes from
 * the content hash, exactly as the core read path does.
 */
async function recordServed(
  prepared: PrepareResult,
  plan: WindowPlan,
  sessionKey: string,
): Promise<string | undefined> {
  const rows = prepared.served;
  const snapshotHash = snapshotHashFor(prepared.normalized);
  const isFullRead = plan.windows === undefined && prepared.truncation === undefined;
  const statKey = prepared.statKey;
  const adopted = prepared.statAdoption;
  let snapshotId: string | undefined;
  let warning: string | undefined;
  try {
    if (adopted !== undefined && statKey !== undefined) {
      // WHY: ADR-0043 — an unchanged (ino, size, mtime, ctime) identity names the
      // WHY: committed snapshot; adoption reuses its lineage and grants the served
      // WHY: leases in the same transaction instead of re-hashing the whole file.
      const committed = await adoptStatSnapshotFor(
        { path: prepared.absolutePath, statKey, snapshotHash: adopted.snapshotHash },
        { retireLeases: true, leases: { sessionKey, rows } },
      );
      if (committed) snapshotId = adopted.snapshotId;
    }
    if (snapshotId === undefined) {
      await upsertSnapshotsFor([
        {
          descriptor: {
            path: prepared.absolutePath,
            snapshotHash,
            lineCount: prepared.lineTotals.split,
            hashes: await fullHashesFor(prepared),
            content: prepared.normalized,
          },
          options: {
            retireLeases: true,
            leases: { sessionKey, rows },
            ...(statKey !== undefined ? { statKey } : {}),
          },
        },
      ]);
      snapshotId = isFullRead ? await snapshotIdOf(prepared) : undefined;
    }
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

/** One served line a shell view (or any non-read consumer) may edit by anchor. */
export interface ServedFileLine {
  /** 1-based line number the anchor addresses. */
  readonly line: number;
  /** The line's 4-character anchor, usable by `edit`. */
  readonly hash: string;
  /** The line's decoded text, without the anchor prefix. */
  readonly text: string;
}

/** The facts one line-set serve needs; `autoGuess` admits a probabilistic decode. */
export interface ServeFileLinesOptions {
  readonly path: string;
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
  /**
   * Admit a probabilistic decode. WHY off for the read tool: only a caller with
   * independent evidence of the text (a shell view's own stdout, aligned line by
   * line) may accept a guessed code page.
   */
  readonly autoGuess?: boolean;
}

/** A line-set serve: the file plus the lines to materialize and lease. */
export interface ServeFileLinesRequest extends ServeFileLinesOptions {
  readonly sessionKey: string;
  /** 1-based line numbers; duplicates collapse and the result is ascending. */
  readonly lineNumbers: readonly number[];
}

/** The governance config one host serve uses; the read tool keeps the strict default. */
function decodeConfigFor(autoGuess: boolean | undefined): EncodingConfig {
  if (autoGuess !== true) return DEFAULT_ENCODING_CONFIG;
  return {
    autoGuessEncoding: true,
    supportedEncodings: DEFAULT_ENCODING_CONFIG.supportedEncodings,
  };
}

/**
 * The file's visible lines after the same governance decode a serve uses, with
 * no serve write. WHY exported: an alignment consumer (the shell view) must see
 * exactly the lines the serving seam anchors, or its line numbers would drift.
 */
export async function decodeFileLines(
  deps: ToolDependencies,
  request: ServeFileLinesOptions,
): Promise<string[]> {
  const absolutePath = toCwd(request.path, request.cwd);
  request.signal?.throwIfAborted();
  await valAccess(absolutePath, request.path, undefined, deps.coreIo);
  const { preloaded } = await loadGovernedText(
    deps,
    absolutePath,
    request.path,
    undefined,
    request.signal,
    decodeConfigFor(request.autoGuess),
  );
  if (preloaded.kind !== "text") throw unsupportedLoaded(request.path, preloaded);
  const resolved = await decodeNormText(request.path, request.cwd, {
    ...(request.signal !== undefined ? { signal: request.signal } : {}),
    maxLines: SERVED_MAX_LINES,
    preloadedFile: preloaded,
    ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
  });
  return visLines(resolved.normalized);
}

/** Merge 1-based line numbers into ascending contiguous offset windows. */
function lineWindows(lineNumbers: readonly number[]): Array<{ offset: number; limit: number }> {
  const windows: Array<{ offset: number; limit: number }> = [];
  for (const line of lineNumbers) {
    const last = windows[windows.length - 1];
    if (last !== undefined && line === last.offset + last.limit) last.limit += 1;
    else windows.push({ offset: line, limit: 1 });
  }
  return windows;
}

/**
 * Serve exactly the requested lines through the read tool's own path — governed
 * decode, `prepareFile`, ADR-0043 stat adoption, snapshot materialization and
 * the served leases — and return each line's anchor and decoded text.
 *
 * WHY a separate seam: the shell view must turn already-aligned disk lines into
 * editable anchors without re-implementing the read pipeline, and those anchors
 * must be leased to the session the following `edit` uses.
 */
export async function serveFileLines(
  deps: ToolDependencies,
  request: ServeFileLinesRequest,
): Promise<ServedFileLine[]> {
  const lineNumbers = [...new Set(request.lineNumbers)]
    .filter((line) => Number.isInteger(line) && line >= 1)
    .sort((left, right) => left - right);
  if (lineNumbers.length === 0) return [];
  const absolutePath = toCwd(request.path, request.cwd);
  request.signal?.throwIfAborted();
  await valAccess(absolutePath, request.path, undefined, deps.coreIo);
  const { preloaded, decoded } = await loadGovernedText(
    deps,
    absolutePath,
    request.path,
    undefined,
    request.signal,
    decodeConfigFor(request.autoGuess),
  );
  if (preloaded.kind !== "text") throw unsupportedLoaded(request.path, preloaded);
  const store = await loadHashStore();
  const windows = lineWindows(lineNumbers);
  const rows: ServedFileLine[] = [];
  for (let start = 0; start < windows.length; start += MAX_READ_WINDOWS) {
    const chunk = windows.slice(start, start + MAX_READ_WINDOWS);
    const plan: WindowPlan = { windows: chunk, warnings: [], omittedAll: false };
    const prepared = await prepareFile(request.path, request.cwd, {
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      windows: chunk,
      maxLines: SERVED_MAX_LINES,
      render: "served",
      store,
      noPersist: true,
      preloadedFile: preloaded,
      ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
    });
    if (prepared.kind !== "text") throw unsupportedFile(request.path, prepared);
    const lines = splitLines(prepared.normalized);
    await recordServed(prepared, plan, request.sessionKey);
    for (const served of prepared.served) {
      const text = lines[served.position];
      if (text !== undefined) rows.push({ line: served.position + 1, hash: served.hash, text });
    }
  }
  // WHY: the following edit must invert the encoding this serve decoded, exactly
  // WHY: as a read records it; the shell view is a read that arrived through stdout.
  recordEncodingState(
    absolutePath,
    stateFromDecode(decoded, await versionOfTarget(deps, absolutePath, request.signal)),
  );
  return rows.sort((left, right) => left.line - right.line);
}

/** One read call: admit, load/decode, expand, render the page, then (served only) record what was served. */
async function readAndServe(
  deps: ToolDependencies,
  rawArgs: unknown,
  exec: ToolRunContext,
  spanProvider: SpanProvider | undefined,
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
  try {
    await valAccess(absolutePath, request.file, undefined, deps.coreIo);
  } catch (error) {
    // WHY: emit absent before rethrowing: the host's policy distinguishes "this
    // WHY: session confirmed the target missing" from "never seen", and that
    // WHY: evidence authorizes a later guarded create.
    if (isMissingFileError(error)) {
      await deps.observations?.publish(absolutePath, exec, { signal: ctx.signal });
    }
    throw error;
  }

  const { preloaded, decoded } = await loadGovernedText(
    deps,
    absolutePath,
    request.file,
    encoding,
    ctx.signal,
  );

  // WHY: one lazy decode shared by anchor resolution and expansion — a window's
  // WHY: line number is not known until its anchor resolves, and the widening
  // WHY: decision needs the file's total line count — both read the same text.
  let resolvedText: Promise<NormText | undefined> | undefined;
  const normalized = (): Promise<NormText | undefined> => {
    resolvedText ??= (async () => {
      if (preloaded.kind !== "text") return undefined;
      return decodeNormText(request.file, ctx.cwd, {
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        ...(mode === "served" ? { maxLines: SERVED_MAX_LINES } : {}),
        preloadedFile: preloaded,
        ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
      });
    })();
    return resolvedText;
  };

  const wantsAnchor = request.windows?.some((window) => window.kind === "anchor") === true;
  // WHY: the store opens only when this call can touch lineage — a served read,
  // WHY: or an anchor window that resolves against it (spec §4.3, no mode gate).
  const store = mode === "served" || wantsAnchor ? await loadHashStore() : undefined;
  const anchorText = wantsAnchor ? await normalized() : undefined;
  const resolver: AnchorResolver | undefined =
    anchorText !== undefined && store !== undefined
      ? {
          sessionKey: ctx.sessionKey,
          absolutePath: anchorText.absolutePath,
          normalized: anchorText.normalized,
          store,
        }
      : undefined;
  const plan = planWindows(request, resolver);
  if (plan.omittedAll) {
    return { text: plan.warnings.join("\n") };
  }

  const expansion =
    spanProvider === undefined
      ? {}
      : await expandPage({
          provider: spanProvider,
          request,
          plan,
          mode,
          cwd: ctx.cwd,
          sessionKey: ctx.sessionKey,
          normalized,
        });
  const effectivePlan: WindowPlan =
    expansion.expandedRead === undefined
      ? plan
      : { ...plan, windows: expansion.expandedRead.windows };

  const prepared = await prepareFile(request.file, ctx.cwd, {
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...pageOptions(effectivePlan),
    maxLines: SERVED_MAX_LINES,
    render: mode,
    ...(store !== undefined ? { store } : {}),
    noPersist: true,
    preloadedFile: preloaded,
    ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
  });
  if (prepared.kind !== "text") throw unsupportedFile(request.file, prepared);

  const notes = expansionNotes(expansion.expandedRead?.blocks ?? [], prepared.shownRange);
  const text = [
    ...notes,
    ...(plan.warnings.length > 0 ? [plan.warnings.join("\n")] : []),
    prepared.preview,
  ].join("\n\n");
  // WHY: a verbatim read is a reference read — it must not write served state
  // WHY: (no lease, snapshot, mirror, epoch, drift clear, or span notification).
  if (mode === "verbatim") {
    // WHY: a verbatim read still observes the file: the host's guard asks whether
    // WHY: this session has seen the target, and it has — only the served lease is
    // WHY: withheld, because a reference read writes no served state.
    await deps.observations?.publish(prepared.absolutePath, exec, { signal: ctx.signal });
    return { text };
  }
  const warning = await recordServed(
    prepared,
    effectivePlan,
    upstreamContext(ctx).sessionManager.getSessionId(),
  );
  // WHY: the write lanes invert this state on save, so record it only once the
  // WHY: served rows (the anchor evidence an edit needs) exist, bounded to the
  // WHY: version this read observed so a stale entry cannot steer a later write.
  recordEncodingState(
    prepared.absolutePath,
    stateFromDecode(
      decoded,
      await versionOfTarget(deps, prepared.absolutePath, ctx.signal, prepared.stats),
    ),
  );
  // WHY: here: the host's observation policy fills its state only from
  // WHY: fs/observed, so a file this session served must count as read — otherwise
  // WHY: the built-in write that follows is refused as "file has not been read"
  // WHY: and re-reading can never clear it.
  await deps.observations?.publish(prepared.absolutePath, exec, { signal: ctx.signal });
  return { text, ...(warning !== undefined ? { warning } : {}) };
}

/**
 * Build the dsh `read` tool definition. The host lane registers it on each
 * agent's own scope, so it shadows the preset's built-in `read` for that agent.
 * @param deps - host seams (filesystem, sandbox) the tool may touch.
 * @param options - optional read-expansion provider; absent keeps the exact read.
 */
export function buildReadTool(
  deps: ToolDependencies,
  options: ReadToolOptions = {},
): ToolDefinition {
  const { spanProvider } = options;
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
      const metrics = deps.metrics;
      if (metrics === undefined) {
        try {
          return await readAndServe(deps, args, exec, spanProvider);
        } catch (error) {
          throw withPayloadSubject(error, "read");
        }
      }
      const elapsed = stopwatch();
      try {
        const value = await readAndServe(deps, args, exec, spanProvider);
        metrics.record({
          tool: "read",
          ok: true,
          durationMs: elapsed(),
          exec,
          args,
          path: pathOf(args),
          charsOut: readCharsOut(value),
          servedLines: servedLineCount(value.text),
          code: warningCodeOf([value.warning]),
        });
        return value;
      } catch (error) {
        const surfaced = withPayloadSubject(error, "read");
        metrics.record({
          tool: "read",
          ok: false,
          durationMs: elapsed(),
          exec,
          args,
          path: pathOf(args),
          charsOut: 0,
          code: errorCodeOf(surfaced),
        });
        throw surfaced;
      }
    },
  });
}
