/**
 * Global tool-call telemetry for the dsh host layer.
 *
 * Before this observer the adapter measured only its own surface: `read`,
 * `apply_patch` and `undo_last_edit` from the tool boundaries, plus `shell_view` from
 * the shell hook when it rewrites a result. Every other call the host
 * dispatched — the built-in `write` that sits next to this plugin's shadowed
 * tools, `pwsh`, `grep`, … — left no event at all, so no baseline could say
 * what those calls cost or how often they were retried. This listener closes
 * that hole with the tool's own name as the event's `tool`.
 *
 * It hangs off `tools/execute`, the host's around-dispatch waterfall (the one
 * the host documents for metrics), on the agent's own scope, so a
 * scope-filtered dispatch sends it that agent's calls only. It is installed
 * only when a sink exists: the unmeasured composition pays no listener and no
 * allocation.
 *
 * @module dsh-hashline-edit/metrics/observer
 */
import type { Context } from "@deepseek-ai/cordis";
import type { ToolDispatchExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import { stopwatch } from "./events.js";
import { contentChars, pathOf, resultCodeOf, type ToolMetrics } from "./instrument.js";

/**
 * Tools this plugin's own definitions already measure with richer facts (served
 * rows, changed lines, drift warnings). Recording them here as well would double
 * every count the summarizer reports.
 */
const SELF_MEASURED: readonly string[] = ["read", "apply_patch", "undo_last_edit"];

/**
 * Install the global observer for one agent.
 * @param agentCtx - the agent's scoped context; the listener sees only its calls.
 * @param metrics - the shared recorder; `undefined` installs nothing at all.
 * @returns the exact disposer that unregisters the listener.
 */
export function registerToolObserver(
  agentCtx: Context,
  metrics: ToolMetrics | undefined,
): () => void {
  // WHY: no listener without a sink — the tool path then has nothing to write
  // WHY: through, and skipping the registration keeps it allocation-free.
  if (metrics === undefined) return () => {};
  return agentCtx.on("tools/execute", async (exec, next) => {
    const elapsed = stopwatch();
    const result = await next();
    // WHY: after `next()` — the measurement is the dispatched call, and its result
    // WHY: decides `ok`; a throwing observer would break a call it only watches,
    // WHY: and `record` is contained by the recorder.
    recordObservedCall(metrics, exec, result, elapsed());
    return result;
  });
}

/** Append one event for a call this plugin does not already measure. */
function recordObservedCall(
  metrics: ToolMetrics,
  exec: ToolDispatchExecution,
  result: ToolExecutionResult,
  durationMs: number,
): void {
  if (SELF_MEASURED.includes(exec.name)) return;
  const args: unknown = exec.arguments;
  const path = pathOf(args);
  metrics.record({
    tool: exec.name,
    ok: !result.isError,
    durationMs,
    exec,
    args,
    path,
    // WHY: a command can stand in for the path: a retry chain needs a target, and
    // WHY: re-running the same shell command is exactly that chain.
    chain: path === undefined ? commandOf(args) : undefined,
    charsOut: contentChars(result),
    code: resultCodeOf(result),
  });
}

/** The `command` argument of one shell call, when it names a non-empty one. */
function commandOf(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const command = (args as { command?: unknown }).command;
  return typeof command === "string" && command.length > 0 ? command : undefined;
}
