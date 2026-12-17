/**
 * The `rg` tool: file-content search executed by the system `rg` executable.
 *
 * ## Why a replacement instead of the host's grep
 * The host's `grep` (`@deepseek-ai/dsh-tool-fs-search`) spawns the ripgrep binary vendored in
 * `@vscode/ripgrep` with one fixed argv. This plugin is personal tooling on machines that already
 * have ripgrep installed and configured (`RIPGREP_CONFIG_PATH`), and the user's own `rg` is the one
 * they keep current; a first-class tool also exposes the matching switches that fixed argv cannot
 * (`ignoreCase`, `fixedStrings`, `wordMatch`, `hidden`, `noIgnore`) without a shell command.
 *
 * ## Naming contract: `rg`, and the native `grep` is hidden
 * The tool is named `rg` — the executable it runs — never `grep`: a call therefore cannot be
 * confused with the host's built-in `grep` tool or with a shell `grep`/`rg` command, and no
 * same-name shadowing has to be reasoned about. While the `rg` switch is on, `dsh/index.ts`
 * removes the native `grep` from the agent's tool view through the native-hide lane
 * (`dsh/hide.ts`), and the native `tool:grep` prompt section goes dark because the name it
 * describes no longer resolves. This module owns the replacement brief (`tool:rg`, see
 * `prompts/rg-guidelines.md`).
 *
 * ## Serving contract: the native grep's value shape, plus the served anchor
 * The result value keeps the host grep's `{ matches: [{ path, lineNumber, line }] }`, so the
 * existing `dsh/shell-hook.ts` grep view can re-read each matched row from disk, serve it as
 * `HASH│content` and lease it whenever the `read` switch is on. That seam writes each served
 * anchor onto its match as `hash` — the value channel, which is also the only one a nested
 * `run_code` dispatch receives — and this module's renderer turns those rows into the shared
 * search page. This module never serves: anchors stay owned by that one seam.
 * In the `native` output format the tool serves no anchors: the hook passes the value through
 * untouched and the renderer always returns the line-numbered text, ignoring any `hash`.
 *
 * @module dsh-hashline-edit/rg/tools
 */
import {
  defineTool,
  type GenericCallView,
  type InferValue,
  type ParameterSchemaSpec,
  type ToolDefinition,
  type ToolResult,
  type ValueSchemaSpec,
} from "@deepseek-ai/dsh-tools";

import { DEFAULT_OUTPUT_FORMAT, type OutputFormat } from "../output-format.js";
import { resolveToolContext } from "../tools/context.js";
import {
  buildRgCommand,
  displayPath,
  parseRgArgs,
  parseRgOutput,
  type RgInput,
} from "./command.js";
import {
  RG_TIMEOUT_MS,
  resolveRgInvocation,
  runRg,
  type RgInvocation,
  type RgResolution,
  type RgRunOptions,
  type RgRunResult,
} from "./cli.js";
import { formatRgText, rgMeta, searchViewFromMeta } from "./view.js";
import { grepRowsPage, type GrepViewRow } from "../shell-view.js";
import { filterLookaheadMatches, planNegativeLookahead } from "./lookahead.js";

/** The tool name this module registers: the executable it runs, deliberately not `grep`. */
export const RG_TOOL_NAME = "rg";

/** The cooperative tool-call budget added above the spawn budget, so the spawn timer reports first. */
const CALL_TIMEOUT_MARGIN_MS = 5_000;

/** The capture ceiling `runRg` enforces, spelled once so the overflow guidance can name it. */
const CAPTURE_BUDGET_MB = 8;

/** The model-facing tool description. */
const DESCRIPTION = [
  "Search file contents with a ripgrep regular expression, executed by the `rg` on PATH (ripgrep's own config and ignore rules apply). Returns matching lines with line numbers, grouped by file.",
  "This tool is `rg`: use it — not a shell `grep` or `rg` command — for file-content search. Matching defaults to ripgrep's smart case; `ignoreCase`, `fixedStrings` and `wordMatch` change how the pattern matches, and `hidden`/`noIgnore` widen which files are searched.",
  "When the `read` switch is on, every matched line is served and leased: a direct call returns the shared `HASH│content` search page, and inside `run_code` each match carries its anchor in `hash`, so the following `edit` or `apply_patch` needs no separate `read`.",
  "Expected states — no `rg` on PATH, a rejected pattern, an unreadable target, the 30 s budget — come back as text guidance, not as an error.",
].join("\n\n");

/** The model-facing tool description when the native output format serves no anchors. */
const DESCRIPTION_NATIVE = [
  "Search file contents with a ripgrep regular expression, executed by the `rg` on PATH (ripgrep's own config and ignore rules apply). Returns line-numbered text grouped by file: a `Found N matches` header, then each file path and its `Line N: content` rows.",
  "This tool is `rg`: use it — not a shell `grep` or `rg` command — for file-content search. Matching defaults to ripgrep's smart case; `ignoreCase`, `fixedStrings` and `wordMatch` change how the pattern matches, and `hidden`/`noIgnore` widen which files are searched.",
  "This output format serves no hash anchors and leases no rows, so matches cannot be targeted by `edit` anchors or `apply_patch` identity hunks: edit by text (`old_string`/`new_string` in `edit`, or a fragment hunk in `apply_patch`). Call `read` when you need surrounding context.",
  "Expected states — no `rg` on PATH, a rejected pattern, an unreadable target, the 30 s budget — come back as text guidance, not as an error.",
].join("\n\n");

/** The dsh parameter schema: the host grep's three arguments plus ripgrep's matching switches. */
const PARAMETERS: ParameterSchemaSpec = {
  pattern: {
    type: "string",
    required: true,
    description: "Regular expression to search for (ripgrep syntax).",
  },
  path: {
    type: "string",
    description:
      "File or directory to search. Defaults to the session working directory; a relative path resolves against it.",
  },
  include: {
    type: "string",
    description:
      'One glob filter for which files to search (e.g. "*.ts", "*.{js,jsx}"). Not a list; negation is not supported.',
  },
  ignoreCase: {
    type: "boolean",
    description:
      "Search case-insensitively (`-i`). Default keeps ripgrep's smart case: insensitive only when the pattern has no uppercase letter.",
  },
  fixedStrings: {
    type: "boolean",
    description: "Treat `pattern` as literal text (`-F`) instead of a regular expression.",
  },
  wordMatch: {
    type: "boolean",
    description: "Only match whole words (`-w`).",
  },
  hidden: {
    type: "boolean",
    description: "Also search hidden files and directories (`--hidden`).",
  },
  noIgnore: {
    type: "boolean",
    description: "Ignore `.gitignore`/`.ignore` rules and search every file (`--no-ignore`).",
  },
};

/**
 * The canonical value: the host grep's match list (what the grep view narrows and serves) plus an
 * optional `note` carrying guidance for a search that did not run or did not finish. A match's
 * `hash` is its served anchor and is present only when the grep view served the whole match set —
 * it is the anchor channel a nested (`run_code`) caller reads, because that caller never receives
 * the rendered content. A `note` is always accompanied by an empty `matches` list, so the view
 * passes such a result through and the model reads the note instead of an empty result page.
 */
const OUTCOME_SCHEMA = {
  type: "object",
  properties: {
    matches: {
      type: "array",
      required: true,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string", required: true },
          lineNumber: { type: "integer", required: true },
          line: { type: "string", required: true },
          hash: { type: "string" },
        },
      },
    },
    note: { type: "string" },
  },
  additionalProperties: false,
} as const satisfies ValueSchemaSpec;

/** The inferred canonical value type of {@link OUTCOME_SCHEMA}. */
type RgOutput = InferValue<typeof OUTCOME_SCHEMA>;

/** What one agent install hands the tool. */
export interface RgToolOptions {
  /** ripgrep locator; defaults to the real PATH resolution. Re-run per call, so a PATH change is seen. */
  readonly resolveRg?: (() => RgResolution) | undefined;
  /** Search runner; defaults to the real spawn. */
  readonly run?:
    | ((
        invocation: RgInvocation,
        args: readonly string[],
        options: RgRunOptions,
      ) => Promise<RgRunResult>)
    | undefined;
  /** Per-call wall clock budget; defaults to {@link RG_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
  /**
   * The configured output format; `native` renders unanchored line-numbered text and serves
   * no anchors. Absent keeps `anchored`.
   */
  readonly outputFormat?: OutputFormat | undefined;
}

/** Guidance for a machine with no runnable `rg`. */
function missingRgText(problem: string): string {
  return (
    "rg could not run: " +
    problem +
    ". Install ripgrep (https://github.com/BurntSushi/ripgrep) and put `rg` on PATH, or set this plugin's `rgPath` config to the executable."
  );
}

/** The most useful tail of one stream, for a failure the caller can act on. */
function tail(text: string, maxLines = 20): string {
  const lines = text.trimEnd().split("\n");
  return lines.slice(Math.max(0, lines.length - maxLines)).join("\n");
}

/**
 * Classify a finished run into either matches or guidance.
 *
 * WHY a non-zero exit is text and not a tool error: ripgrep exits 2 for a regex it rejects and for
 * an unreadable target — both are ordinary states of a search tool whose message names the fix, and
 * an `isError` result would teach the model that the toolset is broken. Exit 1 means the search ran
 * and found nothing, which is a normal empty result.
 */
function outcomeFor(run: RgRunResult, cwd: string, timeoutMs: number): RgOutput {
  if (run.timedOut) {
    return {
      matches: [],
      note:
        "rg stopped after " +
        timeoutMs +
        " ms without finishing. Narrow the pattern, path, or include.",
    };
  }
  if (run.overflow) {
    return {
      matches: [],
      note:
        "rg produced more output than the " +
        CAPTURE_BUDGET_MB +
        " MB capture budget and was not parsed. Narrow the pattern, path, or include.",
    };
  }
  if (run.code === 1) return { matches: [] };
  if (run.code !== 0) {
    const diagnostics = tail(run.stderr);
    const detail = diagnostics === "" ? " (no stderr output)" : "\n" + diagnostics;
    return { matches: [], note: "rg exited with code " + String(run.code) + ":" + detail };
  }
  return {
    matches: parseRgOutput(run.stdout).map((match) => ({
      ...match,
      path: displayPath(match.path, cwd),
    })),
  };
}

/**
 * The model-facing text of one `rg` result: guidance when the search did not run; in the anchored
 * format the shared anchored search page when every match carries its served anchor and the
 * line-numbered fallback otherwise (an unserved search, or a value recorded before anchors
 * existed); in the native format always the line-numbered text, ignoring any `hash`.
 */
function rgText(value: RgOutput, outputFormat: OutputFormat): string {
  if (value.note !== undefined) return value.note;
  // WHY: the native format promises no anchors, so a stale `hash` on a value (a replayed or
  // WHY: foreign payload) must never leak an anchored page; the line-numbered text is the page.
  if (outputFormat === "native") return formatRgText(value.matches);
  const rows = anchoredRows(value.matches);
  return rows === undefined ? formatRgText(value.matches) : grepRowsPage(rows);
}

/** The served rows behind a value whose matches all carry their anchor, else `undefined`. */
function anchoredRows(matches: RgOutput["matches"]): GrepViewRow[] | undefined {
  if (matches.length === 0) return undefined;
  const rows: GrepViewRow[] = [];
  for (const match of matches) {
    if (match.hash === undefined) return undefined;
    rows.push({
      path: match.path,
      lineNumber: match.lineNumber,
      hash: match.hash,
      text: match.line,
    });
  }
  return rows;
}
/** Present the pending call as the shared search card, titled by the pattern and target. */
function presentCall(args: { pattern: string; path?: string; include?: string }): GenericCallView {
  const where = args.path !== undefined ? " in " + args.path : "";
  const filter = args.include !== undefined && args.include !== "" ? " (" + args.include + ")" : "";
  return {
    card: "generic",
    title: "Rg " + args.pattern + where + filter,
    kind: "search",
    rawInput: args.pattern,
  };
}

/**
 * Build the `rg` tool definition.
 *
 * @param options - optional seams: a ripgrep locator, a runner and the wall clock budget.
 * @returns the tool definition, ready for a scoped registration.
 */
export function buildRgTool(options: RgToolOptions = {}): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? RG_TIMEOUT_MS;
  const outputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
  return defineTool({
    name: RG_TOOL_NAME,
    // SAFETY: Each body owns its process and buffers. The host sequences the serving hook at commit.
    isConcurrencySafe: () => true,
    description: outputFormat === "native" ? DESCRIPTION_NATIVE : DESCRIPTION,
    parameters: PARAMETERS,
    // WHY: the spawn timer reports its own timeout as guidance, so the cooperative budget must
    // WHY: never preempt that message — it only backstops a run that never settles.
    timeoutMs: timeoutMs + CALL_TIMEOUT_MARGIN_MS,
    output: {
      schema: OUTCOME_SCHEMA,
      render: (_args, value) => [{ type: "text", text: rgText(value, outputFormat) }],
      presentationMeta: (_args, value) => rgMeta(value.matches, value.note !== undefined),
    },
    async execute(args, exec) {
      const input: RgInput = parseRgArgs(args);
      const lookahead = planNegativeLookahead(input);
      const ctx = resolveToolContext(exec);
      const locate = options.resolveRg ?? ((): RgResolution => resolveRgInvocation());
      const resolution = locate();
      if (!resolution.ok) return { matches: [], note: missingRgText(resolution.problem) };
      const runner = options.run ?? runRg;
      let run: RgRunResult;
      try {
        const searchInput: RgInput =
          lookahead === undefined ? input : { ...input, pattern: lookahead.searchPattern };
        run = await runner(resolution.invocation, buildRgCommand(searchInput), {
          cwd: ctx.cwd,
          signal: ctx.signal,
          timeoutMs,
        });
      } catch (error) {
        // WHY: a cancelled call is the caller's own abort, not a search failure — surface it as one.
        ctx.signal?.throwIfAborted();
        return {
          matches: [],
          note: "rg could not start: " + (error instanceof Error ? error.message : String(error)),
        };
      }
      const outcome = outcomeFor(run, ctx.cwd, timeoutMs);
      if (lookahead === undefined || outcome.note !== undefined) return outcome;
      const matches = filterLookaheadMatches(outcome.matches, lookahead);
      return matches.length === 0 ? { matches: [] } : { matches };
    },
    presentCall,
    presentResult: (_args, result: ToolResult) =>
      result.isError ? undefined : searchViewFromMeta(result.meta),
  });
}
