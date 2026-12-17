/**
 * The dsh `read` tool: hash-anchored reads (`HASH│content` rows) that shadow
 * the built-in `read` on the agent's own scope layer. In the default `served`
 * mode every shown row is recorded as served, so a later `apply_patch` identity hunk can verify the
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
 * - Read expansion mirrors `src/read.ts` — every attempt's audit record comes from
 *   the core seams, and a missing provider or unavailable grammar degrades to the
 *   exact requested window: expansion never fails a read.
 * - `encoding` — the word, and the parameter itself, is gone. This host reads and
 *   writes UTF-8 only: a target whose bytes are not valid UTF-8 is refused with
 *   `E_UNSUPPORTED_FILE` naming the path and telling the model to ask the user how
 *   to handle the file. The bytes still round-trip verbatim — only admission is
 *   narrowed.
 * - ADR-0043 stat-identity adoption mirrors the core: on the default decode path
 *   the loader's stat identity (ino/size/mtime/ctime) is passed through, so an
 *   unchanged file adopts its committed snapshot and reuses its anchors; a moved
 *   identity re-materializes, and a lying identity still falls back to the
 *   content hash.
 * - `outputFormat: "native"` switches the default page to the host's native line-numbered
 *   format (`./read-native.ts`): no anchors, no leases and no expansion; `folded` falls back
 *   to the native page behind one note.
 * @module dsh-hashline-edit/tools/read
 */

import { defineTool, type ToolDefinition, type ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { ToolContext, ToolDependencies } from "../contracts.js";
import { stopwatch } from "../metrics/events.js";
import {
  errorCodeOf,
  pathOf,
  readCharsOut,
  servedLineCount,
  warningCodeOf,
} from "../metrics/instrument.js";
import {
  decodeNormText,
  decodeUtf8Strict,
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
import { withFileMutationQueue } from "../../src/host-utils.js";
import { toCwd } from "../../src/paths.js";
import { loadP } from "../../src/prompts.js";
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
  type SkeletonAnswer,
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
import { DEFAULT_OUTPUT_FORMAT, type OutputFormat } from "../output-format.js";

import {
  admitFoldedRequest,
  foldedUnavailableNote,
  renderFoldedPage,
  type FoldedUnavailable,
} from "./read-folded.js";
import { readPageFor, type ReadPageMetadata } from "./read-page.js";
import { renderNativeReadPage, type NativeReadPage } from "./read-native.js";
/** dsh tool name; the agent-layer registration shadows the preset's built-in `read`. */
const READ_TOOL_NAME = "read";

const READ_DESCRIPTIONS: Record<OutputFormat, string> = {
  anchored: loadP("../prompts/read-description.md"),
  native: loadP("../prompts/read-description-native.md"),
};

/** The `mode` parameter's description for each output format. */
const READ_MODE_DESCRIPTIONS: Record<OutputFormat, string> = {
  anchored:
    "`served` (default) returns `HASH│content` rows and records them as served; `verbatim` returns plain text with no anchors; `folded` returns the file's structural skeleton — one anchored row per syntax item — and always covers the whole file.",
  native:
    "`served` (default) returns the native line-numbered page (`<path>`/`<type>`/`<content>`, `N: content` rows, native footer) and serves no anchors; `verbatim` returns plain text with no line numbers, still bounded by the same 2000-line / 50 KB page caps; `folded` requires anchors, so it falls back to the native page with a note.",
};
/** The modes `read` accepts; `served` is the default and the only one a window page consumes. */
const READ_MODES = ["served", "verbatim", "folded"] as const;

/**
 * The structured read projection a UI card renders: the exact lines of the page, each with its own
 * file line number, plus the file's total so the card can show "showing N of M".
 *
 * WHY the tool carries it in its value: a card that re-derived line numbers from the served page
 * would have to guess them across omitted ranges, and the built-in `read` has the same data in its
 * own canonical value for the same reason. `text` stays the model-facing page, unchanged.
 */
type ReadPresentation = {
  readonly path: string;
  readonly offset: number;
  readonly lines: Array<{ readonly number: number; readonly text: string }>;
  readonly totalLines: number;
};

/** The `{ text, warning?, presentation?, page? }` value the tool returns; `warning` is a separate second block. */
interface ReadResult {
  text: string;
  warning?: string;
  presentation?: ReadPresentation;
  page?: ReadPageMetadata;
}

/** Optional host wiring for the read tool, mirroring `regRead`'s provider option. */
export interface ReadToolOptions {
  /**
   * Read-expansion provider. Absent keeps the exact pre-expansion read — the
   * same no-provider behavior as `src/read.ts` without `options.spanProvider`.
   */
  readonly spanProvider?: SpanProvider;
  /**
   * The configured output format. `native` renders the host's native line-numbered page and
   * serves no anchors; absent keeps the shipped `anchored` behavior.
   */
  readonly outputFormat?: OutputFormat;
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
 * Load the target as text through the one admission this host has: strict UTF-8.
 * WHY the loader still runs: it classifies a directory, an image or a BOM-carrying
 * UTF-16/UTF-32 file (which strict UTF-8 must refuse by name), and its stat identity
 * is what ADR-0043 adoption below needs. The bytes then pass one fatal decode, so a
 * non-UTF-8 target is refused instead of handed over as U+FFFD text.
 */
async function loadGovernedText(
  deps: ToolDependencies,
  absolutePath: string,
  displayPath: string,
  signal: AbortSignal | undefined,
): Promise<{ preloaded: LFile; decoded: string }> {
  const loaded = await loadFileKindAndText(absolutePath, {
    displayPath,
    ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
    ...(signal === undefined ? {} : { signal }),
  });
  if (loaded.kind !== "text") throw unsupportedLoaded(displayPath, loaded);
  const decoded = decodeUtf8Strict(
    deps.coreIo === undefined
      ? await deps.io.read(absolutePath, signal)
      : await deps.coreIo.readFile(await deps.coreIo.resolve(absolutePath), signal),
    displayPath,
  );
  // WHY: the loader's stat identity is what ADR-0043 adoption needs; it is
  // WHY: offered only on this default decode path, where a committed snapshot
  // WHY: was authored by the same decode.
  const stats = loaded.stats;
  return {
    preloaded: {
      kind: "text",
      text: decoded,
      ...(stats !== undefined ? { stats } : {}),
    },
    decoded,
  };
}

/** True for a missing-file error, whichever layer reported it. */
function isMissingFileError(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "E_NOT_FOUND";
}

/**
 * The `E_UNSUPPORTED_FILE` one loader-classified non-text target owes, shaped
 * exactly like the core's. WHY not reuse `unsupportedFile`: that helper takes a
 * `PrepareResult`, and this path refuses before `prepareFile` runs.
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
  /** The line's served anchor, usable by `apply_patch`. */
  readonly hash: string;
  /** The line's decoded text, without the anchor prefix. */
  readonly text: string;
}

/** The facts one line-set serve needs. */
export interface ServeFileLinesOptions {
  readonly path: string;
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
}
/** A line-set serve: the file plus the lines to materialize and lease. */
export interface ServeFileLinesRequest extends ServeFileLinesOptions {
  readonly sessionKey: string;
  /** 1-based line numbers; duplicates collapse and the result is ascending. */
  readonly lineNumbers: readonly number[];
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
  const { preloaded } = await loadGovernedText(deps, absolutePath, request.path, request.signal);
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
 * must be leased to the session the following `apply_patch` hunk uses.
 */
export async function serveFileLines(
  deps: ToolDependencies,
  request: ServeFileLinesRequest,
): Promise<ServedFileLine[]> {
  if (request.lineNumbers.length === 0) return [];
  request.signal?.throwIfAborted();
  const absolutePath = toCwd(request.path, request.cwd);
  await valAccess(absolutePath, request.path, undefined, deps.coreIo);
  return withFileMutationQueue(absolutePath, () => serveLinesUnderLock(deps, request));
}

async function serveLinesUnderLock(
  deps: ToolDependencies,
  request: ServeFileLinesRequest,
): Promise<ServedFileLine[]> {
  const lineNumbers = [...new Set(request.lineNumbers)]
    .filter((line) => Number.isInteger(line) && line >= 1)
    .sort((left, right) => left - right);
  if (lineNumbers.length === 0) return [];
  const absolutePath = toCwd(request.path, request.cwd);
  request.signal?.throwIfAborted();
  const { preloaded } = await loadGovernedText(deps, absolutePath, request.path, request.signal);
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
  return rows.sort((left, right) => left.line - right.line);
}

/** One read call: admit, load/decode, expand, render the page, then (served only) record what was served. */
async function readAndServe(
  deps: ToolDependencies,
  rawArgs: unknown,
  exec: ToolRunContext,
  spanProvider: SpanProvider | undefined,
  outputFormat: OutputFormat,
): Promise<ReadResult> {
  const ctx = resolveToolContext(exec);
  const raw = rawArgs as RawReadParams;
  // WHY: a folded read is admitted here, not by the shared seam: its page never reaches
  // WHY: `prepareFile` (whose render mode is served/verbatim), and its own admission refuses the
  // WHY: window fields rather than letting a mode it cannot honour silently ignore them.
  const folded = admitFoldedRequest(raw);
  const request = folded === undefined ? admitReadRequest(raw) : folded.request;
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

  return withFileMutationQueue(absolutePath, () =>
    readUnderLock(
      deps,
      exec,
      ctx,
      request,
      absolutePath,
      spanProvider,
      outputFormat,
      folded?.foldDepth,
    ),
  );
}

async function readUnderLock(
  deps: ToolDependencies,
  exec: ToolRunContext,
  ctx: ToolContext,
  request: AdmittedRequest,
  absolutePath: string,
  spanProvider: SpanProvider | undefined,
  outputFormat: OutputFormat,
  foldDepth?: number,
): Promise<ReadResult> {
  ctx.signal?.throwIfAborted();
  const mode = request.mode;
  const { preloaded } = await loadGovernedText(deps, absolutePath, request.file, ctx.signal);

  // WHY: one lazy decode shared by anchor resolution and expansion — a window's
  // WHY: line number is not known until its anchor resolves, and the widening
  // WHY: decision needs the file's total line count — both read the same text.
  let resolvedText: Promise<NormText | undefined> | undefined;
  const normalized = (): Promise<NormText | undefined> => {
    resolvedText ??= (async () => {
      if (preloaded.kind !== "text") return undefined;
      return decodeNormText(request.file, ctx.cwd, {
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        ...(mode === "served" && outputFormat === "anchored" ? { maxLines: SERVED_MAX_LINES } : {}),
        preloadedFile: preloaded,
        ...(deps.coreIo === undefined ? {} : { io: deps.coreIo }),
      });
    })();
    return resolvedText;
  };

  if (foldDepth !== undefined) {
    // WHY: a folded skeleton exists only to carry anchors; in native format it falls back
    // WHY: to the native page behind one note instead of serving rows the format promised not to.
    if (outputFormat === "native") {
      const native = await readUnderLock(
        deps,
        exec,
        ctx,
        admitReadRequest({ path: request.file, mode: "served" }),
        absolutePath,
        spanProvider,
        outputFormat,
      );
      return {
        text: `${foldedUnavailableNote("native_format", "native")}\n\n${native.text}`,
        ...(native.warning === undefined ? {} : { warning: native.warning }),
        ...(native.presentation === undefined ? {} : { presentation: native.presentation }),
      };
    }
    return foldedReadPage({
      deps,
      exec,
      ctx,
      request,
      absolutePath,
      normalized,
      spanProvider,
      foldDepth,
      outputFormat,
    });
  }

  if (outputFormat === "native" && mode === "served") {
    return nativeReadPage({ deps, exec, ctx, request, normalized });
  }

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
  const { page, footer } = readPageFor({ prepared, windows: effectivePlan.windows });
  const text = [
    ...notes,
    ...(plan.warnings.length > 0 ? [plan.warnings.join("\n")] : []),
    prepared.preview,
    ...(footer === undefined ? [] : [footer]),
  ].join("\n\n");
  // WHY: a verbatim read is a reference read — it must not write served state
  // WHY: (no lease, snapshot, mirror, epoch, drift clear, or span notification).
  if (mode === "verbatim") {
    // WHY: a verbatim read still observes the file: the host's guard asks whether
    // WHY: this session has seen the target, and it has — only the served lease is
    // WHY: withheld, because a reference read writes no served state.
    await deps.observations?.publish(prepared.absolutePath, exec, { signal: ctx.signal });
    const presentation = readPresentationFor(prepared, request);
    return { text, page, ...(presentation === undefined ? {} : { presentation }) };
  }
  const warning = await recordServed(
    prepared,
    effectivePlan,
    upstreamContext(ctx).sessionManager.getSessionId(),
  );
  // WHY: here: the host's observation policy fills its state only from
  // WHY: fs/observed, so a file this session served must count as read — otherwise
  // WHY: the built-in write that follows is refused as "file has not been read"
  // WHY: and re-reading can never clear it.
  await deps.observations?.publish(prepared.absolutePath, exec, { signal: ctx.signal });
  const presentation = readPresentationFor(prepared, request);
  return {
    text,
    page,
    ...(warning !== undefined ? { warning } : {}),
    ...(presentation === undefined ? {} : { presentation }),
  };
}

/** Everything one folded read needs from the call it belongs to. */
interface FoldedReadInput {
  readonly deps: ToolDependencies;
  readonly exec: ToolRunContext;
  readonly ctx: ToolContext;
  readonly request: AdmittedRequest;
  readonly absolutePath: string;
  /** The read's own lazy normalization, decoded only once the skeleton has to be laid out. */
  readonly normalized: () => Promise<NormText | undefined>;
  readonly spanProvider: SpanProvider | undefined;
  readonly foldDepth: number;
  readonly outputFormat: OutputFormat;
}

/**
 * Render one `mode: "folded"` read: the file's skeleton when its grammar names the items, else the
 * exact served page behind one note row.
 *
 * WHY it fails open: an optional grammar is not a precondition of reading a file, so a missing or
 * declined grammar must cost the model the skeleton, never the read. The fallback is the ordinary
 * served read — same admission, same leases, same page — with the note prepended, so nothing about
 * the fallback page is a second implementation.
 */
async function foldedReadPage(input: FoldedReadInput): Promise<ReadResult> {
  const { deps, exec, ctx, request, absolutePath, spanProvider, outputFormat } = input;
  const fallback = async (reason: FoldedUnavailable): Promise<ReadResult> => {
    // WHY: The folded read already holds this file's queue entry.
    const served = await readUnderLock(
      deps,
      exec,
      ctx,
      admitReadRequest({ path: request.file, mode: "served" }),
      absolutePath,
      spanProvider,
      outputFormat,
    );
    return {
      text: `${foldedUnavailableNote(reason)}\n\n${served.text}`,
      ...(served.warning === undefined ? {} : { warning: served.warning }),
      ...(served.presentation === undefined ? {} : { presentation: served.presentation }),
    };
  };

  const provider = spanProvider;
  if (provider === undefined || provider.skeleton === undefined) return fallback("no_provider");
  let answer: SkeletonAnswer;
  try {
    answer = await provider.skeleton(absolutePath);
  } catch {
    // SAFETY: a parser fault is "no skeleton"; the served page the fallback renders stays exact.
    answer = { refusal: "provider_error" };
  }
  if ("refusal" in answer) return fallback(answer.refusal);

  const text = await input.normalized();
  if (text === undefined) return fallback("not_text");
  const totalLines = visibleLineTotal(text.normalized, walkLines(text.normalized).total);
  // WHY: an empty file has no item and no gap, and the served page is what carries the one anchor an
  // WHY: insert into it needs — so it folds open rather than rendering a header with no rows.
  if (totalLines === 0) return fallback("empty_file");

  const page = await renderFoldedPage({
    file: request.file,
    totalLines,
    foldDepth: input.foldDepth,
    items: answer.items,
    serve: (lineNumbers) =>
      serveLinesUnderLock(deps, {
        path: request.file,
        cwd: ctx.cwd,
        sessionKey: ctx.sessionKey,
        signal: ctx.signal,
        lineNumbers,
      }),
  });
  if (page === undefined) return fallback("unanchored");
  // WHY: the rows above are leased and served state is what the host's observation guard counts, so
  // WHY: a folded page publishes exactly the evidence a served page publishes.
  await deps.observations?.publish(absolutePath, exec, { signal: ctx.signal });
  return { text: page.text };
}

/**
 * WHY these caps: a card is a reading aid, not the payload — the metadata is persisted in the
 * session log beside every read, so it stays within the same order as the preset's own read meta
 * (which carries the lines its byte cap already bounded). The first lines are the ones the window
 * starts at, so truncating the tail keeps `offset` and every number in it exact.
 */
const MAX_PRESENTATION_LINES = 400;
const MAX_PRESENTATION_LINE_CHARS = 2_048;

/** Cut one line at the character budget, naming the cut so the card never reads as the whole line. */
function capPresentationLine(text: string): string {
  return text.length <= MAX_PRESENTATION_LINE_CHARS
    ? text
    : `${text.slice(0, MAX_PRESENTATION_LINE_CHARS)}…`;
}

/**
 * Project the page the read just rendered into the structured card payload: every shown line with
 * its own file line number, then the file's exact total.
 *
 * WHY `served` is the source: it is the list the read itself rendered and leased, so a number here
 * can never disagree with the row the model saw. A verbatim read leases nothing, so its lines come
 * from the page's own `shownRange` instead.
 *
 * @param prepared - the prepared text page this call rendered.
 * @param request - the admitted read request, whose path the card labels.
 * @returns the card payload, or `undefined` when the call rendered no file content.
 */
function readPresentationFor(
  prepared: PrepareResult,
  request: AdmittedRequest,
): ReadPresentation | undefined {
  if (prepared.kind !== "text") return undefined;
  const lines = splitLines(prepared.normalized);
  let shown = prepared.served
    .map((row) => ({
      number: row.position + 1,
      text: capPresentationLine(lines[row.position] ?? ""),
    }))
    .sort((left, right) => left.number - right.number);
  if (shown.length === 0 && prepared.shownRange !== undefined) {
    shown = [];
    for (
      let number = prepared.shownRange.startLine;
      number <= prepared.shownRange.endLine;
      number++
    ) {
      const text = lines[number - 1];
      if (text === undefined) break;
      shown.push({ number, text: capPresentationLine(text) });
    }
  }
  if (shown.length === 0) return undefined;
  const capped = shown.slice(0, MAX_PRESENTATION_LINES);
  return {
    path: request.file,
    offset: capped[0]!.number,
    lines: capped,
    totalLines: prepared.lineTotals.split,
  };
}

/** What one native-format read needs from the call it belongs to. */
interface NativeReadInput {
  readonly deps: ToolDependencies;
  readonly exec: ToolRunContext;
  readonly ctx: ToolContext;
  readonly request: AdmittedRequest;
  readonly normalized: () => Promise<NormText | undefined>;
}

/**
 * Render one `outputFormat: "native"` read: the host's native line-numbered page, with no
 * anchors, no leases, no snapshot and no read expansion. The only write is the host
 * observation, so a built-in `write` over this file still sees it as read.
 */
async function nativeReadPage(input: NativeReadInput): Promise<ReadResult> {
  const { deps, exec, ctx, request, normalized } = input;
  const text = await normalized();
  if (text === undefined) {
    throw new Error("native read: the admitted target is not text");
  }
  const wantsAnchor = request.windows?.some((window) => window.kind === "anchor") === true;
  let resolver: AnchorResolver | undefined;
  if (wantsAnchor) {
    const store = await loadHashStore();
    resolver = {
      sessionKey: ctx.sessionKey,
      absolutePath: text.absolutePath,
      normalized: text.normalized,
      store,
    };
  }
  const plan = planWindows(request, resolver);
  if (plan.omittedAll) return { text: plan.warnings.join("\n") };
  const page = renderNativeReadPage(text.absolutePath, text.normalized, plan.windows);
  await deps.observations?.publish(text.absolutePath, exec, { signal: ctx.signal });
  const blocks = [...(plan.warnings.length > 0 ? [plan.warnings.join("\n")] : []), page.text];
  const presentation = nativePresentationFor(page, request);
  return {
    text: blocks.join("\n\n"),
    page: nativePageMetadata(page),
    ...(presentation === undefined ? {} : { presentation }),
  };
}

/** Project a native page into the structured `page` value the read schema declares. */
function nativePageMetadata(page: NativeReadPage): ReadPageMetadata {
  return {
    offset: page.offset,
    totalLines: page.totalLines,
    ...(page.shownRange === undefined ? {} : { shownRange: page.shownRange }),
    ...(page.nextOffset === undefined ? {} : { nextOffset: page.nextOffset }),
    ...(page.truncatedBy === undefined ? {} : { truncatedBy: page.truncatedBy }),
    complete: page.complete,
  };
}

/**
 * Project a native page into the read card payload: every shown line once, in file order,
 * capped at the same card budgets a served read uses.
 */
function nativePresentationFor(
  page: NativeReadPage,
  request: AdmittedRequest,
): ReadPresentation | undefined {
  const only = page.windows.length === 1 ? page.windows[0] : undefined;
  if (
    page.lines.length === 0 &&
    (only?.outOfRange === true ||
      page.totalLines > 0 ||
      page.windows.some((window) => window.outOfRange))
  ) {
    return undefined;
  }
  const byNumber = new Map<number, string>();
  for (const line of page.lines) byNumber.set(line.number, line.text);
  const shown = [...byNumber.entries()]
    .sort(([left], [right]) => left - right)
    .map(([number, text]) => ({ number, text: capPresentationLine(text) }));
  const capped = shown.slice(0, MAX_PRESENTATION_LINES);
  return {
    path: request.file,
    offset: capped[0]?.number ?? page.offset,
    lines: capped,
    totalLines: page.totalLines,
  };
}

/**
 * Narrow persisted metadata back to the card payload, applying the same shape gate the built-in
 * Web Client applies: a malformed payload is absent, never half-rendered.
 * @param meta - the durable metadata projected by the read output declaration.
 * @returns the card payload, or `undefined` when it is not usable.
 */
function readPresentationOf(meta: unknown): ReadPresentation | undefined {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return undefined;
  const { path, offset, lines, totalLines } = meta as Record<string, unknown>;
  if (typeof path !== "string" || path === "") return undefined;
  if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 1) return undefined;
  if (typeof totalLines !== "number" || !Number.isInteger(totalLines) || totalLines < 0)
    return undefined;
  if (!Array.isArray(lines)) return undefined;
  const narrowed: Array<{ number: number; text: string }> = [];
  let previous = offset - 1;
  for (const line of lines) {
    if (typeof line !== "object" || line === null || Array.isArray(line)) return undefined;
    const { number, text } = line as Record<string, unknown>;
    if (typeof number !== "number" || !Number.isInteger(number) || number <= previous)
      return undefined;
    if (number > totalLines || typeof text !== "string") return undefined;
    previous = number;
    narrowed.push({ number, text });
  }
  return { path, offset, lines: narrowed, totalLines };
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
  const outputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
  return defineTool({
    name: READ_TOOL_NAME,
    // SAFETY: The per-file queue covers the snapshot, lease, epoch and observation together.
    isConcurrencySafe: () => true,
    description: READ_DESCRIPTIONS[outputFormat],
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
        description: `Optional array of up to ${MAX_READ_WINDOWS} windows, each an offset/limit range or an around_anchor + radius around a served anchor.`,
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                around_anchor: {
                  type: "string",
                  required: true,
                  description: "A served anchor: the window centres on its line",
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
        enum: READ_MODES,
        description: READ_MODE_DESCRIPTIONS[outputFormat],
      },
      foldDepth: {
        type: "number",
        description:
          "Folded mode only: how deeply the skeleton nests, 1-3 (default 1). 1 keeps top-level items and each value reaches one level deeper. Refused unless `mode` is `folded`; in native output format a folded read falls back to the native page with a note.",
      },
    },
    output: {
      schema: {
        type: "object",
        properties: {
          text: { type: "string", required: true },
          warning: { type: "string" },
          presentation: { type: "json" },
          page: {
            type: "object",
            additionalProperties: false,
            properties: {
              offset: { type: "number", required: true },
              totalLines: { type: "number", required: true },
              shownRange: {
                type: "object",
                additionalProperties: false,
                properties: {
                  startLine: { type: "number", required: true },
                  endLine: { type: "number", required: true },
                },
              },
              nextOffset: { type: "number" },
              truncatedBy: { type: "string", enum: ["bytes", "lines"] },
              complete: { type: "boolean", required: true },
            },
          },
        },
        additionalProperties: false,
      },
      render: (_args, value) => {
        const blocks: Array<{ type: "text"; text: string }> = [{ type: "text", text: value.text }];
        if (value.warning !== undefined) blocks.push({ type: "text", text: value.warning });
        return blocks;
      },
      // WHY: the card's own payload is projected here, not inside `render`: the model-facing page
      // WHY: stays byte-identical while a UI gets the structured lines it cannot re-derive.
      // SAFETY: the payload is strings, numbers and arrays only, so it is lossless JSON by
      // SAFETY: construction; the registry re-snapshots it before it is persisted.
      presentationMeta: ((_args: unknown, value: ReadResult) =>
        value.presentation ?? {}) as unknown as NonNullable<
        ToolDefinition["output"]["presentationMeta"]
      >,
    },
    // WHY: the pending card stays generic: a read call carries no content until `execute`
    // WHY: returns, which is exactly the comment the preset's own `read` carries.
    presentCall(args) {
      const path = typeof args.path === "string" ? args.path : "";
      const offset =
        typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 1
          ? args.offset
          : undefined;
      const limit =
        typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit > 0
          ? args.limit
          : undefined;
      const from = offset ?? 1;
      const window =
        limit !== undefined
          ? ` (${from} - ${from + limit - 1})`
          : offset !== undefined
            ? ` (from line ${offset})`
            : "";
      return {
        card: "generic",
        title: `Read ${path}${window}`,
        kind: "read",
        locations: [{ path, line: from }],
      };
    },
    // WHY: a failed or unsupported read keeps the generic card; a served one becomes the
    // WHY: line-numbered file card, rebuilt from the metadata projected below.
    presentResult(_args, result) {
      if (result.isError) return undefined;
      const presentation = readPresentationOf(result.meta);
      if (presentation === undefined) return undefined;
      return {
        card: "read",
        title: `Read ${presentation.path}`,
        path: presentation.path,
        offset: presentation.offset,
        lines: presentation.lines,
        totalLines: presentation.totalLines,
        content: result.content,
      };
    },

    async execute(args, exec) {
      const metrics = deps.metrics;
      if (metrics === undefined) {
        try {
          return await readAndServe(deps, args, exec, spanProvider, outputFormat);
        } catch (error) {
          throw withPayloadSubject(error, "read");
        }
      }
      const elapsed = stopwatch();
      try {
        const value = await readAndServe(deps, args, exec, spanProvider, outputFormat);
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
