/**
 * The diagnostics tool surface: compiler output as anchored, editable rows.
 *
 * One tool, three toolchains. Each call spawns the toolchain, parses its structured output
 * (cargo's JSON lines, tsc's `--pretty false` lines) and serves each selected diagnostic's
 * file window through {@link anchorDiagnosticsView}, so every reported location arrives as
 * anchors the following `edit`/`apply_patch` accepts without another `read`.
 *
 * WHY every expected failure is a successful text result: a missing toolchain, a missing
 * tsconfig, a timeout or output that carries no parseable diagnostic is something the agent
 * can work around, and an `isError` result would teach it the toolset is broken instead.
 *
 * @module dsh-hashline-edit/diagnostics/tools
 */
import { dirname, join } from "node:path";

import {
  defineTool,
  type ParameterSchemaSpec,
  type ToolDefinition,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";

import { toCwd } from "../../src/paths.js";
import type { ToolDependencies } from "../contracts.js";
import { resolveToolContext } from "../tools/context.js";
import {
  DIAGNOSTICS_TIMEOUT_MS,
  DIAGNOSTICS_TOOL_NAMES,
  isDiagnosticsTool,
  planDiagnosticsArgs,
  resolveCargoInvocation,
  resolveTscInvocation,
  runDiagnosticsCommand,
  type DiagnosticsResolution,
  type DiagnosticsRunResult,
  type DiagnosticsTool,
} from "./cli.js";
import {
  cleanText,
  launchFailureText,
  missingToolchainText,
  missingTsconfigText,
  rawOutputText,
  showingNote,
  skippedNote,
  summaryLine,
  timeoutText,
  unusableCwdText,
  type DiagnosticsCounts,
} from "./messages.js";
import { parseDiagnostics, type ParsedDiagnostic } from "./parse.js";
import { anchorDiagnosticsView } from "./view.js";

/** The tool name this module registers. */
export const DIAGNOSTICS_TOOL_NAME = "diagnostics";

/** Served lines above and below a diagnostic when the caller names none. */
const DEFAULT_CONTEXT_LINES = 2;

/** Diagnostics served in one call when the caller names no maximum. */
const DEFAULT_MAX_DIAGNOSTICS = 20;

/** Lower bound of the `contextLines` parameter. */
const MIN_CONTEXT_LINES = 1;

/** Upper bound of the `contextLines` parameter. */
const MAX_CONTEXT_LINES = 10;

/** Lower bound of the `maxDiagnostics` parameter. */
const MIN_MAX_DIAGNOSTICS = 1;

/** Upper bound of the `maxDiagnostics` parameter. */
const MAX_MAX_DIAGNOSTICS = 100;

/** The compiler config files `tsc` resolves when it runs without a project path. */
const TSCONFIG_NAMES: readonly string[] = ["tsconfig.json", "jsconfig.json"];

/** What one agent install hands the tool. */
export interface DiagnosticsToolOptions {
  /** Per-call wall clock budget; defaults to {@link DIAGNOSTICS_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
  /** Toolchain locator; defaults to the real `PATH`/node_modules resolution. */
  readonly resolve?: ((tool: DiagnosticsTool, cwd: string) => DiagnosticsResolution) | undefined;
}

/** The canonical value every diagnostics tool call returns. */
const OUTCOME_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", required: true },
  },
  additionalProperties: false,
} as const;

/** The row-served statement the description carries, spelled once. */
const SOURCE_NOTE =
  "Every diagnostic's file is served as `HASH│content` rows around the reported line, so the following `apply_patch` or `edit` needs no separate `read`.";

/** The model-facing tool description. */
const DESCRIPTION = [
  "Run a compiler or linter over a project and return its errors and warnings as anchored, editable rows.",
  "Supported `tool` values: `cargo-check`, `cargo-clippy` (the Rust `cargo` CLI) and `tsc` (the project's `node_modules/typescript`, else a `tsc` on PATH). " +
    SOURCE_NOTE +
    " The `— path:line:col` header above each block names the line its diagnostic points at, and the rows themselves stay byte-identical to a `read` page.",
  "Expected states — no toolchain, no tsconfig, a timeout, output that carries no parseable diagnostic — come back as text guidance, not as an error.",
].join("\n\n");

/** The dsh parameter schema. */
const PARAMETERS: ParameterSchemaSpec = {
  tool: {
    type: "string",
    required: true,
    enum: [...DIAGNOSTICS_TOOL_NAMES],
    description:
      "Toolchain to run: `cargo-check` (`cargo check`), `cargo-clippy` (`cargo clippy`) or `tsc` (`--noEmit`).",
  },
  cwd: {
    type: "string",
    description:
      "Project directory the toolchain runs in. Defaults to the session working directory; the cargo workspace root or the directory holding tsconfig.json is the right choice.",
  },
  contextLines: {
    type: "number",
    description:
      "Served lines above and below each diagnostic's own line, 1-10 (default 2). Out-of-range values are clamped, not refused.",
  },
  maxDiagnostics: {
    type: "number",
    description:
      "Maximum diagnostics to serve, 1-100 (default 20). Out-of-range values are clamped, not refused; the header still counts everything the toolchain reported.",
  },
};

/** A non-empty string argument, when the model supplied one. */
function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A bounded integer argument: out-of-range values clamp, absent or non-finite ones fall back. */
function clampedArg(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** The default locator: `cargo` from `PATH`, `tsc` from the project's node_modules then `PATH`. */
function defaultResolve(tool: DiagnosticsTool, cwd: string): DiagnosticsResolution {
  return tool === "tsc" ? resolveTscInvocation(cwd) : resolveCargoInvocation();
}

/** Whether `tsc` would find a project to check at or above the directory. */
async function hasProjectConfig(
  deps: ToolDependencies,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  let directory = cwd;
  for (;;) {
    for (const name of TSCONFIG_NAMES) {
      const info = await deps.io.stat(join(directory, name), signal).catch(() => undefined);
      if (info?.isFile === true) return true;
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

/** The per-level counts the summary line reports. */
function countsOf(parsed: readonly ParsedDiagnostic[]): DiagnosticsCounts {
  let errors = 0;
  let warnings = 0;
  for (const diagnostic of parsed) {
    if (diagnostic.level === "error") errors += 1;
    else if (diagnostic.level === "warning") warnings += 1;
  }
  return { total: parsed.length, errors, warnings };
}

/** Join the summary, the served blocks and the two notes into one model-ready text. */
function composeText(
  tool: DiagnosticsTool,
  cwd: string,
  parsed: readonly ParsedDiagnostic[],
  selected: number,
  blocks: readonly string[],
  skipped: number,
): string {
  const sections: string[] = [summaryLine(tool, cwd, countsOf(parsed))];
  sections.push(...blocks);
  if (selected < parsed.length) sections.push(showingNote(parsed.length, selected));
  if (skipped > 0) sections.push(skippedNote(skipped));
  return sections.join("\n\n");
}

/** One call: validate, locate, run, parse, serve. */
async function executeDiagnostics(
  deps: ToolDependencies,
  options: DiagnosticsToolOptions,
  exec: ToolRunContext,
  rawArgs: unknown,
): Promise<string> {
  const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Record<
    string,
    unknown
  >;
  const ctx = resolveToolContext(exec);
  const tool = args.tool;
  // WHY: the parameter schema already refuses an unknown `tool`; this guard narrows
  // WHY: the argument for the compiler and still fails closed if the schema is bypassed.
  if (!isDiagnosticsTool(tool)) {
    return `diagnostics needs \`tool\`: one of ${DIAGNOSTICS_TOOL_NAMES.map((name) => `\`${name}\``).join(", ")}.`;
  }
  const cwd = toCwd(stringArg(args, "cwd") ?? ".", ctx.cwd);
  const directory = await deps.io.stat(cwd, ctx.signal).catch(() => undefined);
  if (directory?.isDirectory !== true) return unusableCwdText(cwd);
  const contextLines = clampedArg(
    args.contextLines,
    MIN_CONTEXT_LINES,
    MAX_CONTEXT_LINES,
    DEFAULT_CONTEXT_LINES,
  );
  const maxDiagnostics = clampedArg(
    args.maxDiagnostics,
    MIN_MAX_DIAGNOSTICS,
    MAX_MAX_DIAGNOSTICS,
    DEFAULT_MAX_DIAGNOSTICS,
  );
  const locate = options.resolve ?? defaultResolve;
  const resolution = locate(tool, cwd);
  if (!resolution.ok) return missingToolchainText(tool, resolution.problem);
  if (tool === "tsc" && !(await hasProjectConfig(deps, cwd, ctx.signal))) {
    return missingTsconfigText(cwd);
  }
  const timeoutMs = options.timeoutMs ?? DIAGNOSTICS_TIMEOUT_MS;
  let result: DiagnosticsRunResult;
  try {
    result = await runDiagnosticsCommand(resolution.invocation, planDiagnosticsArgs(tool), {
      cwd,
      signal: ctx.signal,
      timeoutMs,
    });
  } catch (error) {
    ctx.signal?.throwIfAborted();
    return launchFailureText(tool, error);
  }
  if (result.timedOut) return timeoutText(tool, timeoutMs);
  const parsed = parseDiagnostics(tool, result.stdout);
  if (parsed.length === 0) {
    const quiet = `${result.stdout}${result.stderr}`.trim() === "" && result.code === 0;
    return quiet ? cleanText(tool, cwd) : rawOutputText(tool, result);
  }
  const selected = parsed.slice(0, maxDiagnostics);
  const view = await anchorDiagnosticsView(deps, {
    diagnostics: selected,
    cwd,
    contextLines,
    sessionKey: ctx.sessionKey,
    signal: ctx.signal,
    exec,
  });
  return composeText(tool, cwd, parsed, selected.length, view.blocks, view.skipped);
}

/** Build the diagnostics tool definition. */
function buildDiagnosticsTool(
  deps: ToolDependencies,
  options: DiagnosticsToolOptions,
): ToolDefinition {
  return defineTool({
    name: DIAGNOSTICS_TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTCOME_SCHEMA,
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    async execute(args, exec) {
      return { text: await executeDiagnostics(deps, options, exec, args) };
    },
  });
}

/**
 * Build the diagnostics tool set for one agent install.
 *
 * Registration is unconditional once the switch is on: a missing toolchain or a project
 * without a tsconfig is reported by the call, not by an absent schema, so the model gets
 * guidance instead of silently falling back to re-reading build logs.
 */
export function buildDiagnosticsTools(
  deps: ToolDependencies,
  options: DiagnosticsToolOptions = {},
): readonly ToolDefinition[] {
  return [buildDiagnosticsTool(deps, options)];
}
