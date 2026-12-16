/**
 * The pwsh/bash shell hook: rewrite a whitelisted file-view's stdout into
 * anchored rows served to the calling session.
 *
 * Installed as a `tools/post-execute` listener on the agent's own scope. The
 * hook never guesses: a failed call, a truncated capture, a value without a
 * foreground stdout channel, or a shell view that refuses (not whitelisted /
 * ambiguous alignment) all pass the decision through untouched. Only a
 * successful, uniquely aligned view is rewritten, and its rows are served
 * through the read tool's seam so a following `apply_patch` hunk resolves the anchors.
 * With `outputFormat: "native"` every result — shell stdout and the grep/rg match
 * values alike — passes through untouched: no anchors, no leases, no observation
 * and no `shell_view` metric.
 *
 * Both foreground value shapes the host may project are understood:
 * `{ kind: "foreground", stdout: { text, truncated } }` (the canonical
 * `dsh-tool-pwsh` / `dsh-tool-bash` value) and `{ foreground: { stdout } }`
 * (the host shim shape used by probes and older hosts). Every other field —
 * stderr, exit code, signal, sandbox facts — is copied untouched.
 *
 * @module dsh-hashline-edit/shell-hook
 */
import type { Context } from "@deepseek-ai/cordis";
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import type { FsObservationChannel, ToolDependencies } from "./contracts.js";
import { stopwatch } from "./metrics/events.js";
import type { ToolMetrics } from "./metrics/instrument.js";
import type { OutputFormat } from "./output-format.js";
import {
  GREP_TOOL_NAMES,
  plan,
  planGrepView,
  type GrepViewMatch,
  type GrepViewPlan,
  type GrepViewRequest,
  type GrepViewRow,
  type ShellViewPlan,
  type ShellViewRequest,
} from "./shell-view.js";
import { RG_TOOL_NAME } from "./rg/tools.js";
import { toCwd } from "../src/paths.js";

/** The shell tools whose value carries a foreground stdout channel. */
const SHELL_TOOL_NAMES: readonly string[] = ["pwsh", "bash"];

/**
 * Narrow the `grep`-shaped canonical value (the native grep's or this plugin's `rg` tool's) (`{ matches: [{ path, lineNumber, line }] }`).
 * A value of any other shape is not this tool's result, so the hook passes it through.
 */
function grepMatchesOf(value: unknown): GrepViewMatch[] | undefined {
  const record = asRecord(value);
  const raw = record?.matches;
  if (!Array.isArray(raw)) return undefined;
  const matches: GrepViewMatch[] = [];
  for (const item of raw) {
    const match = asRecord(item);
    if (match === undefined) return undefined;
    const { path, lineNumber, line } = match;
    if (typeof path !== "string" || typeof line !== "string") return undefined;
    if (typeof lineNumber !== "number" || !Number.isSafeInteger(lineNumber)) return undefined;
    matches.push({ path, lineNumber, line });
  }
  return matches;
}

/** The canonical value of one successful tool call (the JSON the schema declares). */
type ToolValue = Extract<ToolExecutionResult, { readonly isError: false }>["value"];

/**
 * The same grep value with each match's anchor attached, or `undefined` when the value and the
 * served rows do not describe the same match set.
 *
 * WHY the value and not a rendered page: a nested `run_code` dispatch only ever receives the
 * canonical value, so an anchor that rides only the content text is invisible to it.
 */
function withAnchorHashes(value: unknown, rows: readonly GrepViewRow[]): ToolValue | undefined {
  const record = asRecord(value);
  const raw = record?.matches;
  if (record === undefined || !Array.isArray(raw) || raw.length !== rows.length) return undefined;
  const hashOf = new Map(
    rows.map((row) => [`${row.path}\u0000${row.lineNumber}`, row.hash] as const),
  );
  const matches: Record<string, unknown>[] = [];
  for (const item of raw) {
    const match = asRecord(item);
    if (match === undefined) return undefined;
    const { path, lineNumber } = match;
    if (typeof path !== "string" || typeof lineNumber !== "number") return undefined;
    const hash = hashOf.get(`${path}\u0000${lineNumber}`);
    if (hash === undefined) return undefined;
    matches.push({ ...match, hash });
  }
  return { ...record, matches } as ToolValue;
}

/** The stdout channel read off a shell value, plus its exact container for replacement. */
interface StdoutChannel {
  /** The captured text. */
  readonly text: string;
  /** Whether the capture was truncated (the hook then passes the whole result through). */
  readonly truncated: boolean;
  /** Full-output spill path, when the capture overflowed. */
  readonly spillPath: string | undefined;
  /** The raw stdout object, copied verbatim with only `text` replaced. */
  readonly raw: Record<string, unknown>;
}

/** Host seams one shell hook needs; a product of `ctx`/`deps` at apply time. */
export interface ShellHookDeps {
  /** Plan anchored rows for a whitelisted command; `undefined` means pass through. */
  plan(request: ShellViewRequest): Promise<ShellViewPlan | undefined>;
  /** Plan anchored rows for a built-in `grep` result; `undefined` means pass through. */
  planGrep(request: GrepViewRequest): Promise<GrepViewPlan | undefined>;
  /**
   * Optional host observation channel: a granted view is a read of that file, so
   * the host's read-before-write guard must see it.
   */
  readonly observations?: FsObservationChannel;
  /** Host diagnostic sink; the hook must never throw through this. */
  warn(message: string): void;
  /** Optional telemetry recorder; emits `shell_view` only when a result is rewritten. */
  readonly metrics?: ToolMetrics;
  /**
   * The configured output format. `native` passes every shell and search result through
   * untouched: no anchors, no leases, no observation and no `shell_view` metric.
   */
  readonly outputFormat?: OutputFormat;
}

/** Options for the production shell-hook dependency set and its registration. */
export interface ShellHookOptions {
  /** The configured output format; absent keeps `anchored`. */
  readonly outputFormat?: OutputFormat;
}

/** The listener the hook installs. The test surface is this function, not `ctx.on`. */
export interface ShellHooks {
  postExecute(
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision>;
}

interface SessionLike {
  readonly id?: string;
  readonly header?: { readonly cwd?: string };
}

interface AgentLike {
  readonly id?: string;
  readonly session?: SessionLike;
  readonly ctx?: { readonly get?: (name: string) => unknown };
}

interface WorkingDirectoryLike {
  get(session: SessionLike): string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Narrow an unknown JSON node to a plain object (arrays are never containers here). */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

/**
 * Read the foreground stdout channel off one shell value.
 *
 * WHY both shapes: the canonical dsh value is flat with `kind: "foreground"`,
 * while the host shim nests the run under `foreground`. Reading either keeps
 * the hook working across the versions the compose files may mount.
 */
function stdoutChannel(value: unknown): StdoutChannel | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const nested = asRecord(record.foreground);
  const container = nested ?? (record.kind === "foreground" ? record : undefined);
  if (container === undefined) return undefined;
  const stdout = asRecord(container.stdout);
  if (stdout === undefined || typeof stdout.text !== "string") return undefined;
  return {
    text: stdout.text,
    truncated: stdout.truncated === true,
    spillPath: typeof stdout.spillPath === "string" ? stdout.spillPath : undefined,
    raw: stdout,
  };
}

/** The same shell value with only its stdout text replaced. */
function replaceStdoutText(value: unknown, stdout: StdoutChannel, text: string): unknown {
  const record = asRecord(value);
  if (record === undefined) return value;
  const nested = asRecord(record.foreground);
  if (nested !== undefined) {
    return {
      ...record,
      foreground: { ...nested, stdout: { ...stdout.raw, text } },
    };
  }
  return { ...record, stdout: { ...stdout.raw, text } };
}

/**
 * Split captured stdout into lines for alignment: CRLF normalizes to LF (the
 * disk decode normalizes the same way) and the trailing empty element of a
 * final newline is dropped.
 */
function splitStdoutLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.replace(/\r\n/gu, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The command argument of one shell call, read-only and never rewritten. */
function commandOf(exec: ToolExecution): string | undefined {
  const args = asRecord(exec.arguments);
  const command = args?.command;
  return typeof command === "string" && command.trim().length > 0 ? command : undefined;
}

/**
 * The execution's live working directory and session key, mirroring the read
 * and edit tools: the `workingDirectory` service when the agent scope can see
 * it, else the session header's creation directory; a session-less call has no
 * served state to attach rows to.
 */
function execContext(exec: ToolExecution): {
  cwd: string | undefined;
  sessionKey: string | undefined;
} {
  const agent = exec.agent as unknown as AgentLike | undefined;
  const session = agent?.session;
  const get = agent?.ctx?.get;
  const workingDirectory =
    typeof get === "function" && agent?.ctx !== undefined
      ? (get.call(agent.ctx, "workingDirectory") as Partial<WorkingDirectoryLike> | undefined)
      : undefined;
  const cwd =
    session === undefined
      ? undefined
      : workingDirectory !== undefined && typeof workingDirectory.get === "function"
        ? workingDirectory.get(session)
        : session.header?.cwd;
  // WHY: the served key is the agent id, matching dsh/tools/context.ts — the same key the
  // WHY: read and edit tools lease against. A session id here would make every hook-served
  // WHY: anchor unreachable from the next edit (a silent E_UNKNOWN_ANCHOR).
  const sessionKey = agent?.id;
  return { cwd, sessionKey };
}

/**
 * Rewrite one `grep`-shaped result (the native grep's or this plugin's `rg` tool's) into anchored
 * rows. Passes through unless the call succeeded, the composed decision is a plain accept (no
 * policy already replaced a projection), the value is the grep match list, and the shared serve
 * seam can align and price every matched line.
 *
 * The served anchors ride the channel each tool's caller actually reads: this plugin's `rg` value,
 * which a nested `run_code` dispatch receives too, and the native `grep` content, whose value
 * schema is host-owned and whose only model-facing lane is a root call.
 */
async function grepPostExecute(
  deps: ShellHookDeps,
  exec: ToolExecution,
  result: Readonly<ToolExecutionResult>,
  decision: PostToolDecision,
  elapsed: (() => number) | undefined,
): Promise<PostToolDecision> {
  if (result.isError || decision.kind !== "accept") return decision;
  // WHY: a policy that already replaced either projection owns this result; rewriting it
  // WHY: here would drop that decision instead of stacking on it.
  if (Object.hasOwn(decision, "content") || Object.hasOwn(decision, "value")) return decision;
  // WHY: a nested `run_code` dispatch has no model-facing content channel (the host's own
  // WHY: search spill defers there too) — but this plugin's `rg` value declares the anchor on
  // WHY: each match, so that lane is served through the value instead of being skipped.
  if (exec.parent !== undefined && exec.name !== RG_TOOL_NAME) return decision;
  const matches = grepMatchesOf(result.value);
  if (matches === undefined || matches.length === 0) return decision;
  const { cwd, sessionKey } = execContext(exec);
  if (cwd === undefined || sessionKey === undefined) return decision;

  let planned: GrepViewPlan | undefined;
  try {
    planned = await deps.planGrep({ matches, cwd, sessionKey, signal: exec.signal });
  } catch (error) {
    if (exec.signal.aborted) throw error;
    deps.warn(`grep view failed open: ${errorMessage(error)}`);
    return decision;
  }
  if (planned === undefined) return decision;

  // WHY: same contract as the shell view — every served grep hit is a read of that file, so
  // WHY: the host's observation policy must record each target; otherwise a built-in write or
  // WHY: edit over a file only grep has shown is refused as unobserved. The channel dedupes
  // WHY: per call and path, so overlapping matches cannot publish twice.
  for (const matchedPath of planned.paths) {
    await deps.observations?.publish(toCwd(matchedPath, cwd), exec, { signal: exec.signal });
  }

  deps.metrics?.record({
    tool: "shell_view",
    ok: true,
    durationMs: elapsed?.() ?? 0,
    exec,
    args: exec.arguments,
    charsOut: planned.text.length,
    servedLines: planned.servedLines,
    ...(planned.paths.length === 1 && planned.paths[0] !== undefined
      ? { path: planned.paths[0] }
      : {}),
  });
  // WHY: the rg value, not its content — that tool declares a canonical value plus its own
  // WHY: render projection, so the anchors ride the value where both a direct call and a
  // WHY: nested `run_code` caller read them.
  if (exec.name === RG_TOOL_NAME) {
    const anchored = withAnchorHashes(result.value, planned.rows);
    if (anchored === undefined) return decision;
    return {
      kind: "accept",
      value: anchored,
      ...(decision.additionalContexts === undefined
        ? {}
        : { additionalContexts: decision.additionalContexts }),
    };
  }
  // WHY: content, not value — the native `grep` tool's value schema is host-owned, so the
  // WHY: shared search banner and bare `HASH│content` rows are the model-facing text there.
  return {
    kind: "accept",
    content: [{ type: "text", text: planned.text }],
    ...(decision.additionalContexts === undefined
      ? {}
      : { additionalContexts: decision.additionalContexts }),
  };
}

/**
 * Compose the shell and built-in-grep hooks around one dependency set. Both listen on
 * `tools/post-execute` and share the serve/lease seam; this single entry point keeps the
 * registration one listener. The returned function is the test surface;
 * {@link registerShellHook} is a thin `agentCtx.on` binding.
 */
export function createShellHooks(deps: ShellHookDeps): ShellHooks {
  return {
    async postExecute(exec, result, next) {
      // WHY: the native output format serves no anchors: every shell and search result —
      // WHY: pwsh/bash stdout and the grep/rg match values — passes through untouched, with
      // WHY: no lease, no observation and no `shell_view` metric.
      if (deps.outputFormat === "native") return next();
      const elapsed = deps.metrics === undefined ? undefined : stopwatch();
      const decision = await next();
      if (GREP_TOOL_NAMES.includes(exec.name))
        return grepPostExecute(deps, exec, result, decision, elapsed);
      if (!SHELL_TOOL_NAMES.includes(exec.name)) return decision;
      if (result.isError || decision.kind !== "accept") return decision;
      const command = commandOf(exec);
      if (command === undefined) return decision;

      const value: unknown = "value" in decision ? decision.value : result.value;
      const stdout = stdoutChannel(value);
      if (stdout === undefined) return decision;
      // WHY: a truncated capture (or a spill file) is not the whole output, so
      // WHY: alignment against the disk file cannot be proved — pass through.
      if (stdout.truncated || stdout.spillPath !== undefined) return decision;
      const stdoutLines = splitStdoutLines(stdout.text);
      if (stdoutLines.length === 0) return decision;

      const { cwd, sessionKey } = execContext(exec);
      if (sessionKey === undefined || cwd === undefined) return decision;

      let planned: ShellViewPlan | undefined;
      try {
        planned = await deps.plan({
          command,
          stdoutLines,
          cwd,
          sessionKey,
          signal: exec.signal,
        });
      } catch (error) {
        if (exec.signal.aborted) throw error;
        deps.warn(`shell view failed open: ${errorMessage(error)}`);
        return decision;
      }
      if (planned === undefined || planned.rows.length === 0) return decision;
      // WHY: here: the view served anchors for this session, which is exactly the
      // WHY: read the host's observation policy must record — otherwise a built-in
      // WHY: write over the viewed file is refused as unobserved.
      await deps.observations?.publish(toCwd(planned.path, cwd), exec, { signal: exec.signal });

      // WHY: the anchored block replaces stdout only; stderr, exit facts and
      // WHY: every other field ride the copied value unchanged, and the tool's
      // WHY: own render projection turns the rows into the model-facing text.
      // WHY: the header names the served range, so the model keeps the positions the raw output
      // WHY: used to carry. The upstream `[Bash view: …]` grammar is the single shape for it.
      const anchoredText = `${planned.header}\n${planned.rows.join("\n")}\n`;
      deps.metrics?.record({
        tool: "shell_view",
        ok: true,
        durationMs: elapsed?.() ?? 0,
        exec,
        args: { command },
        charsIn: command.length + stdout.text.length,
        charsOut: anchoredText.length,
        path: planned.path,
        servedLines: planned.rows.length,
      });
      const replaced = replaceStdoutText(value, stdout, anchoredText);
      // WHY: value, not content — the shell definition declares a canonical value
      // WHY: plus its own render projection, so a value replacement re-renders
      // WHY: through that contract; replacing `content` alone would desync the two
      // WHY: views and drop the anchored text for consumers reading the value.
      return {
        kind: "accept",
        value: replaced as ToolValue,
        ...(decision.additionalContexts === undefined
          ? {}
          : { additionalContexts: decision.additionalContexts }),
      };
    },
  };
}

/** The production dependency set: the shell-view planner plus the host diagnostic sink. */
export function defaultShellHookDeps(
  deps: ToolDependencies,
  warn: (message: string) => void,
  options: ShellHookOptions = {},
): ShellHookDeps {
  return {
    plan: (request) => plan(deps, request),
    planGrep: (request) => planGrepView(deps, request),
    warn,
    ...(deps.observations === undefined ? {} : { observations: deps.observations }),
    ...(deps.metrics === undefined ? {} : { metrics: deps.metrics }),
    ...(options.outputFormat === undefined ? {} : { outputFormat: options.outputFormat }),
  };
}

function warnVia(rootCtx: Context, message: string): void {
  const logger = (rootCtx as unknown as { logger?: { warn?: (text: string) => void } }).logger;
  if (typeof logger?.warn === "function") logger.warn(`dsh-hashline-edit: ${message}`);
}

/**
 * Register the shell and built-in-grep integrations for one agent on its own scope layer.
 *
 * @param rootCtx - host context, used only for diagnostics.
 * @param agentCtx - the agent's scoped context; the listener sees only that agent's calls.
 * @param deps - the host seams the shell view and the grep view plan and serve through.
 * @returns the exact disposer that unregisters the listener.
 */
export function registerShellHook(
  rootCtx: Context,
  agentCtx: Context,
  deps: ToolDependencies,
  options: ShellHookOptions = {},
): () => void {
  const hooks = createShellHooks(
    defaultShellHookDeps(deps, (message) => warnVia(rootCtx, message), options),
  );
  return agentCtx.on("tools/post-execute", (exec, result, next) =>
    hooks.postExecute(exec, result, next),
  );
}
