/**
 * Tool-call telemetry for the dsh adapter.
 *
 * WHY: the M0 acceptance needs baseline numbers for token cost, first-attempt
 * success and p95 latency before any behavior change. A JSONL sink keeps the
 * measurement out of the tool path — no store schema change, no SQLite write —
 * and stays comparable across milestones.
 *
 * The sink is env-gated: without `DSH_HASHLINE_METRICS` there is no sink and the
 * tool path pays one undefined check. A failed write disables the sink instead
 * of failing the call: telemetry must never break an edit.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Every tool name this telemetry can carry.
 *
 * The named members are the tools this plugin measures itself; the open member
 * lets the global observer record any other host tool — the built-in `write`,
 * `pwsh`, `grep`, … — without widening this union once per tool.
 */
type ToolName = "read" | "apply_patch" | "undo_last_edit" | "write" | "shell_view" | (string & {});

/** One tool call, as written to the JSONL file. Character counts are exact; the
 *  token estimate belongs to the summarizer so the ratio stays a reporting
 *  choice instead of being frozen into the event stream. */
export interface ToolMetric {
  /** ISO-8601 timestamp of the call's start. */
  ts: string;
  tool: ToolName;
  ok: boolean;
  durationMs: number;
  session?: string;
  path?: string;
  /** Rejection code (`E_*` / `W_*`) when `ok` is false or a warning fired. */
  code?: string;
  fileLines?: number;
  servedLines?: number;
  changedLines?: number;
  charsIn?: number;
  charsOut?: number;
  /** 1-based position in a retry chain; absent means first attempt. */
  attempt?: number;
  meta?: Record<string, string | number | boolean>;
}

export interface MetricSink {
  readonly file: string;
  readonly disabled: boolean;
  record(event: ToolMetric): void;
}

export function createJsonlSink(file: string, onError?: (error: unknown) => void): MetricSink {
  let disabled = false;
  return {
    file,
    get disabled(): boolean {
      return disabled;
    },
    record(event: ToolMetric): void {
      if (disabled) return;
      try {
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify(event)}\n`, "utf8");
      } catch (error) {
        disabled = true;
        onError?.(error);
      }
    },
  };
}

export function metricSinkFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  onError?: (error: unknown) => void,
): MetricSink | undefined {
  const file = env.DSH_HASHLINE_METRICS?.trim();
  if (!file) return undefined;
  return createJsonlSink(file, onError);
}

/** Monotonic elapsed-time probe for wrapping one tool call. */
export function stopwatch(): () => number {
  const start = performance.now();
  return () => Math.round(performance.now() - start);
}
