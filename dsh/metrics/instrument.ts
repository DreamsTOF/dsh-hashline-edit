/**
 * Shared emission helpers for the dsh tool-call telemetry.
 *
 * The tools and the shell hook call {@link createToolMetrics} at their boundary
 * with whatever counts they already hold; every extraction here is cheap
 * (string lengths, array lengths, one JSON stringify of the request). The
 * sink is optional: when no `DSH_HASHLINE_METRICS` file is configured the
 * callers skip the timer and this module is never reached, so the tool path
 * pays no allocation.
 *
 * Telemetry is observability only: a missing/disabled/throwing sink must
 * never fail or delay the call it measures.
 * @module dsh-hashline-edit/metrics/instrument
 */
import { domainCodeOf } from "../tools/errors.js";
import { HASH_CLASS } from "../../src/hashline/alphabet.js";
import { ROW_GUTTER_PREFIX } from "../../src/hashline/gutter.js";
import type { MetricSink, ToolMetric } from "./events.js";

/**
 * The execution facts one measured call carries.
 *
 * Structural on purpose: a tool boundary hands over a `ToolRunContext` while the
 * global observer sees the `tools/execute` view of the same call, and both expose
 * the caller agent. Only the agent's id is read (the session key the event
 * names), so neither caller has to manufacture a full `ToolExecution`.
 */
interface MetricExecution {
  /** The agent on whose behalf the call ran. */
  readonly agent?: { readonly id?: unknown } | undefined;
}

/** One event's facts, as the tool boundary knows them. */
interface MetricRecord {
  /** The metric tool key; `shell_view` is emitted only when the hook rewrites a result. */
  readonly tool: ToolMetric["tool"];
  /** Whether the tool call itself succeeded (a warning does not make it false). */
  readonly ok: boolean;
  /** Wall time of the tool call (or of the shell hook's rewrite). */
  readonly durationMs: number;
  /** The dsh execution; supplies the session id. */
  readonly exec: MetricExecution;
  /** The accepted tool arguments, used for the exact request-payload character count. */
  readonly args?: unknown;
  /** Explicit request character count; when omitted, `JSON.stringify(args).length`. */
  readonly charsIn?: number | undefined;
  /** Exact character count of the model-visible response text. */
  readonly charsOut: number;
  /** The request path, when the call names one. */
  readonly path?: string | undefined;
  /**
   * Retry-chain discriminator for a call that names no path: a shell call's
   * command, so re-running the same command is one chain.
   */
  readonly chain?: string | undefined;
  /** First `E_*`/`W_*` code on a refusal or a warning. */
  readonly code?: string | undefined;
  /** Final file line count, when the tool already computed it. */
  readonly fileLines?: number | undefined;
  /** Number of rows served by this call, when cheaply known. */
  readonly servedLines?: number | undefined;
  /** Added + removed lines for a mutation, when the details carry them. */
  readonly changedLines?: number | undefined;
}

/** The `W_*` code embedded in a registry warning (`[MODEL] [W_NOOP] …`). */
const WARNING_CODE = /\b(W_[A-Z0-9_]+)\b/u;

/**
 * A code embedded in a settled result's content (`[MODEL] [E_STALE_RANGE] …`).
 * WHY wider than {@link WARNING_CODE}: a host tool surfaces its refusal as an
 * `E_*` code in the text, not as a registry warning.
 */
const RESULT_CODE = /\b([EW]_[A-Z0-9_]+)\b/u;

/** A hash-anchored served row (`HASH│content`). */
const HASH_ROW = new RegExp(`^(?:${ROW_GUTTER_PREFIX})?${HASH_CLASS}│`, "u");

/** Exact UTF-16 text length of a JSON-serializable request payload. */
function jsonChars(value: unknown): number {
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return 0;
  }
}

/** The path argument (`path` for read/undo, `file` for edit) when present. */
export function pathOf(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const record = args as Record<string, unknown>;
  const path = record.path ?? record.file;
  return typeof path === "string" ? path : undefined;
}

/** The first `W_*` code among the supplied warning strings, if any. */
export function warningCodeOf(values: readonly (string | undefined)[]): string | undefined {
  for (const value of values) {
    if (value === undefined) continue;
    const code = WARNING_CODE.exec(value)?.[1];
    if (code !== undefined) return code;
  }
  return undefined;
}

/** The first `E_*`/`W_*` code carried by a settled result's content blocks. */
export function resultCodeOf(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const blocks = (result as { content?: unknown }).content;
  if (!Array.isArray(blocks)) return undefined;
  const texts: string[] = [];
  for (const block of blocks) {
    if (typeof block !== "object" || block === null) continue;
    const text = (block as { text?: unknown }).text;
    if (typeof text === "string") texts.push(text);
  }
  for (const text of texts) {
    const code = RESULT_CODE.exec(text)?.[1];
    if (code !== undefined) return code;
  }
  return undefined;
}

/** The registry code carried by a caught failure, if it carries one. */
export function errorCodeOf(error: unknown): string | undefined {
  return domainCodeOf(error);
}

/** Exact text length of `{ content: [{text}], … }` tool envelopes (edit/undo). */
export function contentChars(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const blocks = (value as { content?: unknown }).content;
  if (!Array.isArray(blocks)) return 0;
  let total = 0;
  for (const block of blocks) {
    if (typeof block === "object" && block !== null) {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") total += text.length;
    }
  }
  return total;
}

/** Exact text length of the read tool's `{ text, warning? }` value. */
export function readCharsOut(value: unknown): number {
  if (typeof value !== "object" || value === null) return 0;
  const record = value as { text?: unknown; warning?: unknown };
  const text = typeof record.text === "string" ? record.text.length : 0;
  const warning = typeof record.warning === "string" ? record.warning.length : 0;
  return text + warning;
}

/** Number of `HASH│content` rows in a read/shell-view preview. */
export function servedLineCount(text: string): number {
  let count = 0;
  for (const line of text.split("\n")) {
    if (HASH_ROW.test(line)) count += 1;
  }
  return count;
}

/** The `details` object of an edit/undo canonical value, when present. */
function detailsRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const details = (value as { details?: unknown }).details;
  return typeof details === "object" && details !== null
    ? (details as Record<string, unknown>)
    : undefined;
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The final file line count recorded on an edit/undo details payload. */
export function fileLinesOf(value: unknown): number | undefined {
  return numberField(detailsRecord(value), "resultLineCount");
}

/** The served-row count recorded on an edit/undo details payload. */
export function servedLinesOf(value: unknown): number | undefined {
  const rows = detailsRecord(value)?.servedRows;
  return Array.isArray(rows) ? rows.length : undefined;
}

/** Added + removed lines from the upstream mutation metrics, when present. */
export function changedLinesOf(value: unknown): number | undefined {
  const metrics = detailsRecord(value)?.metrics;
  if (typeof metrics !== "object" || metrics === null) return undefined;
  const record = metrics as Record<string, unknown>;
  const added = numberField(record, "added_lines");
  const removed = numberField(record, "removed_lines");
  if (added === undefined && removed === undefined) return undefined;
  return (added ?? 0) + (removed ?? 0);
}

/** The warning strings (plus drift notice) recorded on an edit/undo details payload. */
export function warningsOf(value: unknown): string[] {
  const details = detailsRecord(value);
  const warnings = Array.isArray(details?.warnings)
    ? details.warnings.filter((warning): warning is string => typeof warning === "string")
    : [];
  const drift = details?.driftNotice;
  if (typeof drift === "string") warnings.push(drift);
  return warnings;
}

/** The recorder a tool boundary holds; absent when no sink is configured. */
export interface ToolMetrics {
  /** Append one event; any sink failure is swallowed. */
  record(init: MetricRecord): void;
}

/**
 * Consecutive-failure counter behind a metric event's `attempt`.
 *
 * One chain is consecutive calls of the same tool on the same target in the same
 * session. The first call of a chain reports nothing (`attempt` absent means
 * attempt 1); a call that follows failures reports its position, and so does the
 * successful call that ends the retry round. A success resets the chain, so the
 * next call starts over. The summarizer's retry count is exactly the number of
 * events carrying `attempt > 1`.
 */
interface AttemptTracker {
  /**
   * Record one outcome.
   * @param key - the chain identity: session, tool and target.
   * @param ok - whether this call succeeded.
   * @returns the 1-based attempt when the call continues a chain, else `undefined`.
   */
  next(key: string, ok: boolean): number | undefined;
}

/** Bound on tracked failing chains; a long session must not retain every path it retried. */
const MAX_TRACKED_CHAINS = 128;

/** Create the tracker one recorder owns — one recorder means one plugin install. */
function createAttemptTracker(): AttemptTracker {
  // WHY: only failing chains are stored: a success deletes its key, so the map
  // WHY: holds exactly the targets currently being retried.
  const failures = new Map<string, number>();
  return {
    next(key, ok) {
      const failed = failures.get(key);
      failures.delete(key);
      if (ok) return failed === undefined ? undefined : failed + 1;
      const attempt = (failed ?? 0) + 1;
      failures.set(key, attempt);
      while (failures.size > MAX_TRACKED_CHAINS) {
        const oldest = failures.keys().next().value;
        if (oldest === undefined) break;
        failures.delete(oldest);
      }
      return attempt > 1 ? attempt : undefined;
    },
  };
}

/** Build one event from the boundary facts. */
function buildEvent(init: MetricRecord, attempts: AttemptTracker): ToolMetric {
  const sessionId = init.exec.agent?.id;
  const attempt = attempts.next(chainKey(init), init.ok);
  return {
    ts: new Date().toISOString(),
    tool: init.tool,
    ok: init.ok,
    durationMs: init.durationMs,
    ...(sessionId === undefined ? {} : { session: String(sessionId) }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(init.path === undefined ? {} : { path: init.path }),
    ...(init.code === undefined ? {} : { code: init.code }),
    ...(init.fileLines === undefined ? {} : { fileLines: init.fileLines }),
    ...(init.servedLines === undefined ? {} : { servedLines: init.servedLines }),
    ...(init.changedLines === undefined ? {} : { changedLines: init.changedLines }),
    charsIn: init.charsIn ?? jsonChars(init.args),
    charsOut: init.charsOut,
  };
}

/** Retry chains are per session, tool and target; a target is the path, else the request's own discriminator. */
function chainKey(init: MetricRecord): string {
  const session = init.exec.agent?.id;
  const target = init.path ?? init.chain ?? "";
  return `${session === undefined ? "" : String(session)}\u0000${init.tool}\u0000${target}`;
}

/**
 * Wrap one sink into the tool-facing recorder. `undefined` in means `undefined`
 * out, so a call site can use `metrics?.record({...})`: optional chaining does
 * not evaluate the event literal when no sink is configured, giving the
 * unmeasured tool path zero allocation. A throwing custom sink is contained.
 */
export function createToolMetrics(sink: MetricSink | undefined): ToolMetrics | undefined {
  if (sink === undefined) return undefined;
  // WHY: inside this branch: no sink means no tracker and no per-call state, which
  // WHY: is what keeps the unmeasured tool path allocation-free.
  const attempts = createAttemptTracker();
  return {
    record(init) {
      try {
        sink.record(buildEvent(init, attempts));
      } catch {
        // WHY: telemetry is observability only; a throwing sink must never surface to the model.
      }
    },
  };
}
