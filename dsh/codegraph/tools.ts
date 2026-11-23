/**
 * The codegraph tool surface: read-only graph queries with anchored source.
 *
 * Each tool maps one codegraph CLI subcommand onto the model surface. The three that
 * print source (`explore`, `node`, `context`) route their output through
 * {@link anchorCodegraphView}, so every returned file is served — and therefore
 * editable — exactly like a `read` page. The rest answer a structural question with
 * locations only, at a fraction of a source dump.
 *
 * WHY every expected failure is a successful text result: a missing CLI, an
 * unindexed workspace or a stale index is something the agent can work around, and an
 * `isError` result teaches it the toolset is broken instead (codegraph's own MCP
 * server makes the same trade).
 *
 * @module dsh-hashline-edit/codegraph/tools
 */
import {
  defineTool,
  type ParameterSchemaSpec,
  type ToolDefinition,
  type ToolRunContext,
} from "@deepseek-ai/dsh-tools";

import type { ToolDependencies } from "../contracts.js";
import { resolveToolContext } from "../tools/context.js";
import {
  CODEGRAPH_TIMEOUT_MS,
  runCodegraph,
  type CodegraphResolution,
  type CodegraphRunResult,
} from "./cli.js";
import { resolveProjectPath, type ProjectLookup } from "./project.js";
import { anchorCodegraphView } from "./view.js";

/** The tool names this module registers, in registration order. */
export const CODEGRAPH_TOOL_NAMES = [
  "codegraph_explore",
  "codegraph_node",
  "codegraph_context",
  "codegraph_search",
  "codegraph_callers",
  "codegraph_callees",
  "codegraph_impact",
  "codegraph_implementations",
] as const;

/** One registered codegraph tool name. */
type CodegraphToolName = (typeof CODEGRAPH_TOOL_NAMES)[number];

/** What one agent install hands the tool set. */
export interface CodegraphToolOptions {
  /** The located CLI, or why none was found; tools still register either way. */
  readonly resolution: CodegraphResolution;
  /** Per-call wall clock budget; defaults to {@link CODEGRAPH_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
}

/** The canonical value every codegraph tool returns. */
const OUTCOME_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string", required: true },
    projectPath: { type: "string" },
  },
  additionalProperties: false,
} as const;

/** The project path every tool accepts, so one workspace can query a sibling index. */
const PROJECT_PATH_PARAMETER = {
  type: "string",
  description:
    "Project path whose `.codegraph` index to query. Defaults to the nearest index at or above the session working directory.",
} as const;

/** One query: its schema, its CLI mapping and whether its output carries source. */
interface CodegraphQuery {
  readonly name: CodegraphToolName;
  readonly description: string;
  readonly parameters: ParameterSchemaSpec;
  /** The CLI subcommand the arguments map onto. */
  readonly subcommand: string;
  /** Whether stdout carries source blocks that must be served and anchored. */
  readonly anchors: boolean;
  /** Translate validated arguments into CLI arguments, or refuse locally. */
  readonly command: (args: Record<string, unknown>) => PlannedCommand;
}

/** One tool call's CLI arguments. */
interface PlannedCommand {
  readonly args: readonly string[];
  /** A refusal the caller can act on without spawning the CLI. */
  readonly problem?: string | undefined;
}

/** A string argument, when the model supplied a non-empty one. */
function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A number argument, when the model supplied a finite one. */
function numberArg(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A boolean flag, when the model set it. */
function booleanArg(args: Record<string, unknown>, key: string): boolean {
  return args[key] === true;
}

/** Append one optional value-taking flag. */
function pushValue(argv: string[], flag: string, value: number | string | undefined): void {
  if (value === undefined) return;
  argv.push(flag, String(value));
}

/** Why a call could not run: the CLI is missing, or the workspace has no index. */
function missingCliText(problem: string): string {
  return [
    `codegraph is unavailable for this call: ${problem}.`,
    "Install codegraph 1.6.4 or newer, or point this plugin's `codegraphPath` config at its executable; indexing a repository stays the user's decision (`codegraph init`).",
  ].join("\n\n");
}

/** No `.codegraph` index at or above the searched directory. */
function missingIndexText(searchedFrom: string): string {
  return [
    `No \`.codegraph\` index was found at or above ${searchedFrom}.` +
      " Nothing is indexed for this workspace, so the codegraph tools cannot answer.",
    "Indexing is the user's decision: ask before running `codegraph init` in the repository root.",
  ].join("\n\n");
}

/** The CLI ran past its deadline and was killed. */
function timeoutText(subcommand: string, timeoutMs: number): string {
  return `codegraph ${subcommand} did not finish within ${timeoutMs} ms and was stopped. Retry a narrower query, or use the built-in search tools for this call.`;
}

/** The CLI exited non-zero: report its own message. */
function failureText(subcommand: string, result: CodegraphRunResult): string {
  const detail = result.stderr.trim() === "" ? result.stdout.trim() : result.stderr.trim();
  return [
    `codegraph ${subcommand} failed (exit ${result.code === null ? "signal" : result.code}).`,
    detail === "" ? "It printed no error text." : detail,
  ].join("\n\n");
}

/** The CLI succeeded but printed nothing: an empty index or a query with no match. */
function emptyText(subcommand: string): string {
  return [
    `codegraph ${subcommand} returned no output.` +
      " That usually means the query matched nothing in the index, or the index is stale.",
    "Run `codegraph sync` in the project root to refresh an index that lags the working tree.",
  ].join("\n\n");
}

/** A launch failure the process layer reported (missing runtime, permission denied). */
function launchFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `codegraph could not be started: ${message}. Check the plugin's \`codegraphPath\` config and that the executable can run.`;
}

/** Name an auto-resolved index the session directory sits below, so a nested call is explainable. */
function withProjectNote(
  text: string,
  project: Extract<ProjectLookup, { readonly ok: true }>,
): string {
  if (project.distance === 0) return text;
  return `${text}\n\n_(codegraph index: ${project.projectPath})_`;
}

/** One query's outcome, already model-ready. */
interface QueryOutcome {
  readonly text: string;
  readonly projectPath?: string | undefined;
}

/**
 * Resolve the project, run one subcommand and (when it prints source) serve it.
 */
async function executeQuery(
  deps: ToolDependencies,
  options: CodegraphToolOptions,
  exec: ToolRunContext,
  query: CodegraphQuery,
  rawArgs: unknown,
): Promise<QueryOutcome> {
  const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Record<
    string,
    unknown
  >;
  const planned = query.command(args);
  if (planned.problem !== undefined) return { text: planned.problem };
  const ctx = resolveToolContext(exec);
  const project = await resolveProjectPath(deps.io, {
    requested: stringArg(args, "projectPath"),
    cwd: ctx.cwd,
    signal: ctx.signal,
  });
  if (!project.ok) return { text: missingIndexText(project.searchedFrom) };
  if (!options.resolution.ok) return { text: missingCliText(options.resolution.problem) };
  const timeoutMs = options.timeoutMs ?? CODEGRAPH_TIMEOUT_MS;
  let result: CodegraphRunResult;
  try {
    result = await runCodegraph(
      options.resolution.invocation,
      [...planned.args, "-p", project.projectPath],
      { cwd: ctx.cwd, signal: ctx.signal, timeoutMs },
    );
  } catch (error) {
    ctx.signal?.throwIfAborted();
    return { text: launchFailureText(error) };
  }
  if (result.timedOut) return { text: timeoutText(query.subcommand, timeoutMs) };
  if (result.code !== 0) return { text: failureText(query.subcommand, result) };
  const printed = result.stdout.replace(/\r\n/gu, "\n").trimEnd();
  if (printed === "") return { text: emptyText(query.subcommand) };
  if (!query.anchors) return { text: withProjectNote(printed, project) };
  const view = await anchorCodegraphView(deps, {
    text: printed,
    projectPath: project.projectPath,
    sessionKey: ctx.sessionKey,
    signal: ctx.signal,
    exec,
  });
  return { text: withProjectNote(view.text, project), projectPath: project.projectPath };
}

/** An anchored source block's shared suffix, spelled once. */
const SOURCE_NOTE =
  "The source is served as `HASH│content` rows, so treat these files as already read and edit them by their anchors instead of reading them again.";

/** The eight queries, in registration order. */
const QUERIES: readonly CodegraphQuery[] = [
  {
    name: "codegraph_explore",
    subcommand: "explore",
    anchors: true,
    description: `Explore an area: the verbatim current source of the relevant symbols grouped by file, plus the call paths among them and what depends on them. ${SOURCE_NOTE} Prefer this over grep/find for architecture, flow, "where is X" and "what would changing X break" questions whenever the workspace has a \`.codegraph\` index.`,
    parameters: {
      query: {
        type: "string",
        required: true,
        description:
          'Symbol names, file names or a short natural-language question (e.g. "AuthService loginUser session-manager"). For a flow question, name the symbols spanning the flow.',
      },
      maxFiles: {
        type: "number",
        description: "Maximum number of files to include source from.",
      },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const query = stringArg(args, "query") ?? "";
      const argv = ["explore", query];
      pushValue(argv, "--max-files", numberArg(args, "maxFiles"));
      return { args: argv };
    },
  },
  {
    name: "codegraph_node",
    subcommand: "node",
    anchors: true,
    description: `One symbol's source plus the functions it calls and the functions that call it — or, in file mode, a line window of one file with its dependents. ${SOURCE_NOTE}`,
    parameters: {
      symbol: {
        type: "string",
        description: "Symbol name to inspect (function, method, class, interface, type).",
      },
      file: {
        type: "string",
        description:
          "File mode: read this file's line window with its dependents; also disambiguates same-named symbols.",
      },
      offset: { type: "number", description: "File mode: 1-based first line." },
      limit: { type: "number", description: "File mode: maximum lines." },
      symbolsOnly: {
        type: "boolean",
        description: "File mode: return only the file's symbol map and dependents.",
      },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const symbol = stringArg(args, "symbol");
      const file = stringArg(args, "file");
      if (symbol === undefined && file === undefined) {
        return { args: [], problem: "codegraph_node needs `symbol` or `file`." };
      }
      const argv = ["node"];
      if (symbol !== undefined) argv.push(symbol);
      if (file !== undefined) argv.push("-f", file);
      pushValue(argv, "--offset", numberArg(args, "offset"));
      pushValue(argv, "--limit", numberArg(args, "limit"));
      if (booleanArg(args, "symbolsOnly")) argv.push("--symbols-only");
      return { args: argv };
    },
  },
  {
    name: "codegraph_context",
    subcommand: "context",
    anchors: true,
    description: `Build context for a task: entry points, related symbols, their relationships and their code blocks. ${SOURCE_NOTE}`,
    parameters: {
      task: {
        type: "string",
        required: true,
        description:
          'The task or question to gather context for (e.g. "add a retry to the upload path").',
      },
      maxNodes: { type: "number", description: "Maximum number of symbols to include." },
      noCode: { type: "boolean", description: "Omit code blocks and return structure only." },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const argv = ["context", stringArg(args, "task") ?? ""];
      pushValue(argv, "-n", numberArg(args, "maxNodes"));
      if (booleanArg(args, "noCode")) argv.push("--no-code");
      return { args: argv };
    },
  },
  {
    name: "codegraph_search",
    subcommand: "query",
    anchors: false,
    description:
      "Quick symbol search by name. Returns locations only (no source): use codegraph_explore to understand an area, or codegraph_node for one symbol's served source.",
    parameters: {
      query: {
        type: "string",
        required: true,
        description: 'Symbol name or partial name (e.g. "auth", "signIn", "UserService").',
      },
      kind: {
        type: "string",
        enum: [
          "function",
          "method",
          "class",
          "interface",
          "type",
          "variable",
          "route",
          "component",
        ],
        description: "Filter by node kind.",
      },
      limit: { type: "number", description: "Maximum results (default: 10)." },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const argv = ["query", stringArg(args, "query") ?? ""];
      const kind = stringArg(args, "kind");
      if (kind !== undefined) argv.push("-k", kind);
      pushValue(argv, "-l", numberArg(args, "limit"));
      return { args: argv };
    },
  },
  {
    name: "codegraph_callers",
    subcommand: "callers",
    anchors: false,
    description:
      "List the functions that call a symbol, including callback registrations a text search cannot follow. Returns locations; call codegraph_node or codegraph_explore when the source is needed.",
    parameters: {
      symbol: {
        type: "string",
        required: true,
        description: "Function, method or class to find callers for.",
      },
      file: {
        type: "string",
        description:
          "Narrow to the definition in this file (path or suffix) when several same-named symbols exist.",
      },
      limit: { type: "number", description: "Maximum number of callers (default: 20)." },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const argv = ["callers", stringArg(args, "symbol") ?? ""];
      const file = stringArg(args, "file");
      if (file !== undefined) argv.push("-f", file);
      pushValue(argv, "-l", numberArg(args, "limit"));
      return { args: argv };
    },
  },
  {
    name: "codegraph_callees",
    subcommand: "callees",
    anchors: false,
    description:
      "List the functions a symbol calls. Returns locations; call codegraph_node or codegraph_explore when the source is needed.",
    parameters: {
      symbol: {
        type: "string",
        required: true,
        description: "Function, method or class to find callees for.",
      },
      file: {
        type: "string",
        description:
          "Narrow to the definition in this file (path or suffix) when several same-named symbols exist.",
      },
      limit: { type: "number", description: "Maximum number of callees (default: 20)." },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const argv = ["callees", stringArg(args, "symbol") ?? ""];
      const file = stringArg(args, "file");
      if (file !== undefined) argv.push("-f", file);
      pushValue(argv, "-l", numberArg(args, "limit"));
      return { args: argv };
    },
  },
  {
    name: "codegraph_impact",
    subcommand: "impact",
    anchors: false,
    description:
      "Analyze what is affected by changing a symbol: the dependents reachable from it within a traversal depth. Returns locations; fetch bodies with codegraph_node.",
    parameters: {
      symbol: { type: "string", required: true, description: "Symbol to analyze." },
      file: {
        type: "string",
        description:
          "Narrow to the definition in this file (path or suffix) when several same-named symbols exist.",
      },
      depth: { type: "number", description: "Traversal depth (default: 2)." },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const argv = ["impact", stringArg(args, "symbol") ?? ""];
      const file = stringArg(args, "file");
      if (file !== undefined) argv.push("-f", file);
      pushValue(argv, "-d", numberArg(args, "depth"));
      return { args: argv };
    },
  },
  {
    name: "codegraph_implementations",
    subcommand: "implementations",
    anchors: false,
    description:
      "List the types that implement or extend a trait, interface or class, down to a subtype depth. Returns locations; fetch bodies with codegraph_node.",
    parameters: {
      symbol: {
        type: "string",
        required: true,
        description: "Trait, interface or class to find implementors of.",
      },
      file: {
        type: "string",
        description:
          "Narrow to the definition in this file (path or suffix) when several same-named symbols exist.",
      },
      depth: { type: "number", description: "Levels of subtypes to list, 1-6 (default: 1)." },
      projectPath: PROJECT_PATH_PARAMETER,
    },
    command: (args) => {
      const argv = ["implementations", stringArg(args, "symbol") ?? ""];
      const file = stringArg(args, "file");
      if (file !== undefined) argv.push("-f", file);
      pushValue(argv, "-d", numberArg(args, "depth"));
      return { args: argv };
    },
  },
];

/** Build one registry-ready tool definition from its query. */
function buildTool(
  deps: ToolDependencies,
  options: CodegraphToolOptions,
  query: CodegraphQuery,
): ToolDefinition {
  return defineTool({
    name: query.name,
    description: query.description,
    parameters: query.parameters,
    output: {
      schema: OUTCOME_SCHEMA,
      render: (_args, value) => [{ type: "text", text: value.text }],
    },
    async execute(args, exec) {
      const outcome = await executeQuery(deps, options, exec, query, args);
      return outcome.projectPath === undefined
        ? { text: outcome.text }
        : { text: outcome.text, projectPath: outcome.projectPath };
    },
  });
}

/**
 * Build the whole codegraph tool set for one agent install.
 *
 * Registration is unconditional: a missing CLI or an unindexed workspace is reported
 * by the tool call, not by an absent schema, so the model can ask for one `init`
 * rather than silently falling back to grep.
 */
export function buildCodegraphTools(
  deps: ToolDependencies,
  options: CodegraphToolOptions,
): readonly ToolDefinition[] {
  return QUERIES.map((query) => buildTool(deps, options, query));
}
