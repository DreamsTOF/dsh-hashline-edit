/**
 * dsh 'apply_patch' — the single mutation entry point of the v4 surface.
 *
 * This module is host wiring only: 'src/apply-patch/tool.ts' owns the
 * parse -> plan -> commit -> render pipeline and returns the model-facing
 * '{ content, details }' envelope. The dsh-specific work is:
 *
 * - the wire payload is just '{ input: string }' plus the sandbox host's
 *   escalation fields;
 * - execution facts come from the dsh call ('exec.agent.session' and the live
 *   working directory), mapped once in './context.ts';
 * - every path the patch names is announced before the transaction and
 *   published after it, so the host's per-file observation state stays true;
 * - failures throw the typed 'DshToolError' so the registry renders them.
 *
 * @module dsh-hashline-edit/tools/apply-patch
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { FileDiff, ToolDefinition } from "@deepseek-ai/dsh-tools";

import { DomainError } from "../../src/domain-errors.js";
import { attributePayloadSubject } from "../../src/error-envelope.js";
import { loadP } from "../../src/prompts.js";
import { DEFAULT_OUTPUT_FORMAT, type OutputFormat } from "../output-format.js";
import { HASH_CLASS } from "../../src/hashline/alphabet.js";
import { APPLY_PATCH_TOOL_NAME, createApplyPatchTool } from "../../src/apply-patch/tool.js";
import type { ApplyPatchTool } from "../../src/apply-patch/tool.js";

/** Public tool name re-exported for host registration and surface tests. */
export { APPLY_PATCH_TOOL_NAME };
import type { ApplyPatchDetails, ApplyPatchToolResult } from "../../src/apply-patch/types.js";
import type { SandboxArgs, SandboxDecision, ToolDependencies } from "../contracts.js";
import { stopwatch } from "../metrics/events.js";
import { contentChars, errorCodeOf } from "../metrics/instrument.js";
import { announcePluginWrites, publishPluginWrites, resolveToolContext } from "./context.js";
import { toDshToolError } from "./errors.js";
import { HASHLINE_RESULT_OUTPUT, toCanonicalValue, type ToolResultOutput } from "./output.js";

/** The model-facing description; the prompt source is `prompts/apply-patch.md`, read at load time. */
const APPLY_PATCH_DESCRIPTIONS: Record<OutputFormat, string> = {
  anchored: loadP("../prompts/apply-patch.md"),
  native: loadP("../prompts/apply-patch-native.md"),
};

/** The native input help: fragment hunks are primary, anchored hunks need anchors already held. */
const APPLY_PATCH_NATIVE_INPUT_DESCRIPTION =
  "Patch text: start with *** Begin Patch and end with *** End Patch. `*** Update File: path`, optionally `*** Move to: path`, with fragment hunks matched by text: `@@` starts the search at the file start, `@@ <context>` moves it after that line, and body lines are prefixed space/+/- (byte-exact, must match once). `*** Add File: path` with + lines; `*** Delete File: path` deletes; `*** End of File` pins a hunk to the file end. Identity hunks (`@@<a>` / `@@<a>-<b>`) and `*** Copy From:` / `*** Cut From:` need anchors this session already holds; native output format serves none. Paths are workspace-relative or absolute.";

/** The dsh parameter schema: one raw patch string, plus the sandbox host's escalation fields. */
const APPLY_PATCH_PARAMETERS = {
  input: {
    type: "string",
    required: true,
    description:
      "Patch text: start with *** Begin Patch and end with *** End Patch. `*** Add File: path` with + lines; `*** Update File: path`, optionally `*** Move to: path`, with fragment hunks (`@@` or `@@ <context>`, body lines prefixed space/+/-) or identity hunks (`@@<a>` / `@@<a>-<b>`, + lines only; empty body deletes); `*** Copy From: path <a>-<b>` / `*** Cut From: path <a>-<b>` reuse a served span; `*** End of File` pins a hunk to the file end; `*** Delete File: path` deletes. Paths are workspace-relative or absolute.",
  },
} as const;

/** Reference-hunk header: `*** Copy From|Cut From: <path> <anchor>[-<anchor>]`. */
const REFERENCE_HEADER = new RegExp(
  `^\\*\\*\\* (?:Copy From|Cut From): (.+) (${HASH_CLASS}(?:-${HASH_CLASS})?)$`,
  "u",
);

/** Cut-From header: `*** Cut From: <path> <anchor>[-<anchor>]`. */
const CUT_HEADER = new RegExp(`^\\*\\*\\* Cut From: (.+) (${HASH_CLASS}(?:-${HASH_CLASS})?)$`, "u");

/** One call's intended file diffs, parsed from the patch headers for the pending card. */
interface PatchPreview {
  readonly diffs: FileDiff[];
  readonly locations: string[];
}

/**
 * Scan the patch headers for the pending card. This is a presentation-only
 * projection: it never decides whether the patch is valid (the grammar and
 * planner do), and it never throws on malformed text.
 * @param input - the raw patch text.
 * @returns the intended additions and every path the patch names.
 */
export function previewPatch(input: string): PatchPreview {
  const diffs: FileDiff[] = [];
  const locations: string[] = [];
  let path: string | undefined;
  let kind: "add" | "update" | undefined;
  let added: string[] = [];
  const flush = (): void => {
    if (path !== undefined && kind !== undefined && (kind === "add" || added.length > 0)) {
      diffs.push({ path, oldText: null, newText: added.join("\n") });
    }
    path = undefined;
    kind = undefined;
    added = [];
  };
  for (const line of input.split("\n")) {
    const header = /^\*\*\* (Add File|Update File|Delete File): (.+)$/u.exec(line);
    if (header !== null) {
      flush();
      locations.push(header[2]!.trim());
      path = header[2]!.trim();
      kind = header[1] === "Add File" ? "add" : header[1] === "Update File" ? "update" : undefined;
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/u.exec(line);
    if (move !== null) {
      locations.push(move[1]!.trim());
      continue;
    }
    const reference = REFERENCE_HEADER.exec(line);
    if (reference !== null) {
      locations.push(reference[1]!.trim());
      continue;
    }
    if (line.startsWith("***")) {
      flush();
      continue;
    }
    if (kind !== undefined && line.startsWith("+")) added.push(line.slice(1));
  }
  flush();
  return { diffs, locations: [...new Set(locations)] };
}

/** Every path this patch writes, including a Cut From source; Copy From sources are read-only. */
export function writtenPatchPaths(input: string): string[] {
  const paths: string[] = [];
  const add = (path: string): void => {
    const trimmed = path.trim();
    if (trimmed !== "" && !paths.includes(trimmed)) paths.push(trimmed);
  };
  for (const line of input.split("\n")) {
    const header = /^\*\*\* (?:Add File|Update File|Delete File): (.+)$/u.exec(line);
    if (header !== null) {
      add(header[1]!);
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/u.exec(line);
    if (move !== null) {
      add(move[1]!);
      continue;
    }
    const cut = CUT_HEADER.exec(line);
    if (cut !== null) add(cut[1]!);
  }
  return paths;
}

/** The output declaration: the shared envelope plus a multi-file-aware presentation projection. */
const APPLY_PATCH_OUTPUT = {
  schema: HASHLINE_RESULT_OUTPUT.schema,
  render: HASHLINE_RESULT_OUTPUT.render,
  presentationMeta: (args: unknown, value: ToolResultOutput) => {
    const details = value.details as Partial<ApplyPatchDetails> | undefined;
    const first = Array.isArray(details?.files)
      ? details.files.find((file) => typeof file.path === "string")
      : undefined;
    return HASHLINE_RESULT_OUTPUT.presentationMeta?.({ path: first?.path ?? "" }, value) ?? null;
  },
} as const;

/** Options for {@link buildApplyPatchTool}; the factory seam is for tests. */
export interface ApplyPatchToolOptions {
  /** Test seam: build the use case without touching the real engine/store. */
  readonly create?: () => ApplyPatchTool;
  /**
   * The configured output format. `native` selects the plain-text fragment-hunk description
   * and input help; absent keeps the shipped `anchored` contract.
   */
  readonly outputFormat?: OutputFormat;
}

/**
 * Build the dsh 'apply_patch' tool for one agent install.
 *
 * The use case is created lazily: building a tool definition must not touch the
 * engine or the store, and a composition where 'apply_patch' is skipped must
 * still install the rest of the toolset.
 *
 * @param deps - the host seams this tool may touch; 'sandbox' advertises and resolves escalation.
 * @param options - test seam for the use case.
 * @returns a registry-ready dsh tool definition named 'apply_patch'.
 */
export function buildApplyPatchTool(
  deps: ToolDependencies,
  options: ApplyPatchToolOptions = {},
): ToolDefinition {
  const outputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
  const sandboxFields = deps.sandbox.escalationModes.length > 0 ? deps.sandbox.schemaFields() : {};
  let tool: ApplyPatchTool | undefined;
  const useCase = (): ApplyPatchTool => {
    tool ??= options.create?.() ?? createApplyPatchTool();
    return tool;
  };

  return defineTool({
    name: APPLY_PATCH_TOOL_NAME,
    description: APPLY_PATCH_DESCRIPTIONS[outputFormat],
    parameters: {
      ...APPLY_PATCH_PARAMETERS,
      ...(outputFormat === "native"
        ? {
            input: {
              ...APPLY_PATCH_PARAMETERS.input,
              description: APPLY_PATCH_NATIVE_INPUT_DESCRIPTION,
            },
          }
        : {}),
      ...sandboxFields,
    },
    output: APPLY_PATCH_OUTPUT,
    // WHY: the pending card shows the additions the patch declares; every other
    // WHY: shape (delete, move, reference) is a located generic card because the
    // WHY: prior content is not available until the transaction resolves it.
    presentCall(args) {
      const preview = previewPatch(args.input);
      if (preview.diffs.length === 0) {
        return {
          card: "generic",
          title: "Apply patch",
          kind: "edit",
          rawInput: args.input,
          locations: preview.locations.map((path) => ({ path })),
        };
      }
      return {
        card: "diff",
        title: "Apply patch",
        diffs: preview.diffs,
        locations: preview.locations.map((path) => ({ path })),
      };
    },
    // WHY: a failed or no-op call keeps the generic path; an applied one becomes
    // WHY: the card its persisted hunks describe, exactly like the retired edit tool.
    presentResult(_args, result) {
      return diffView(result);
    },
    async execute(args, exec) {
      const metrics = deps.metrics;
      const elapsed = metrics === undefined ? undefined : stopwatch();
      let decision: SandboxDecision | undefined;
      try {
        decision = await deps.sandbox.resolve(
          APPLY_PATCH_TOOL_NAME,
          args as unknown as SandboxArgs,
          exec,
        );
        const input = admit(args as unknown as Record<string, unknown>, deps);
        const toolCtx = resolveToolContext(exec);
        // WHY: announcement happens before the transaction so host listeners see
        // WHY: the write intent for every named path; publication re-stats after.
        const written = writtenPatchPaths(input);
        await announcePluginWrites(deps, written, toolCtx, exec);
        const result = await useCase().execute(input, {
          cwd: toolCtx.cwd,
          sessionKey: toolCtx.sessionKey,
          ...(toolCtx.signal === undefined ? {} : { signal: toolCtx.signal }),
        });
        const canonical = toCanonicalValue(
          result as unknown as Parameters<typeof toCanonicalValue>[0],
        );
        await publishPluginWrites(deps, writtenApplyPatchPaths(result), toolCtx, exec);
        metrics?.record({
          tool: "apply_patch",
          ok: true,
          durationMs: elapsed?.() ?? 0,
          exec,
          args,
          path: singlePathOf(result),
          charsOut: contentChars(canonical),
          servedLines: servedRowCount(result),
          changedLines: changedLineCount(result),
        });
        return canonical;
      } catch (error) {
        const attributed = attributePayloadSubject(error, APPLY_PATCH_TOOL_NAME);
        const mapped =
          decision === undefined ? attributed : deps.sandbox.mapError(attributed, decision);
        const surfaced = toDshToolError(mapped);
        metrics?.record({
          tool: "apply_patch",
          ok: false,
          durationMs: elapsed?.() ?? 0,
          exec,
          args,
          path: undefined,
          charsOut: 0,
          code: errorCodeOf(surfaced),
        });
        throw surfaced;
      }
    },
  });
}

/** The result card for one completed call, or undefined when nothing reflects a change. */
function diffView(result: {
  readonly isError: boolean;
  readonly meta?: unknown;
}): { card: "diff"; title: string; diffs: FileDiff[] } | undefined {
  if (result.isError) return undefined;
  const meta = result.meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  const diffs = (meta as { diffs?: unknown }).diffs;
  if (!Array.isArray(diffs) || diffs.length === 0) return undefined;
  const valid = diffs.filter(
    (diff): diff is FileDiff =>
      typeof diff === "object" &&
      diff !== null &&
      typeof (diff as FileDiff).path === "string" &&
      typeof (diff as FileDiff).newText === "string" &&
      ((diff as FileDiff).oldText === null || typeof (diff as FileDiff).oldText === "string"),
  );
  return valid.length === 0 ? undefined : { card: "diff", title: "Apply patch", diffs: valid };
}

/** Validate the wire arguments. Unknown fields fail loudly, never silently ignored. */
function admit(args: Record<string, unknown>, deps: ToolDependencies): string {
  try {
    const allowed = new Set(["input"]);
    if (deps.sandbox.escalationModes.length > 0) {
      allowed.add("sandbox_permissions");
      allowed.add("justification");
    }
    const unknown = Object.keys(args).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: "unsupported field(s) " + unknown.join(", ") + "; apply_patch takes { input }.",
      });
    }
    const input = args.input;
    if (typeof input !== "string") {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: '"input" must be the complete patch text as a string.',
      });
    }
    return input;
  } catch (error) {
    throw attributePayloadSubject(error, APPLY_PATCH_TOOL_NAME);
  }
}

/** Every file the committed result wrote, including both sides of a rename. */
function writtenApplyPatchPaths(result: ApplyPatchToolResult): string[] {
  const paths: string[] = [];
  const add = (path: unknown): void => {
    if (typeof path === "string" && path !== "" && !paths.includes(path)) paths.push(path);
  };
  for (const file of result.details.files ?? []) {
    add(file.path);
    add(file.fromPath);
  }
  return paths;
}

/** The single changed path when a call names exactly one, for the metric chain. */
function singlePathOf(result: ApplyPatchToolResult): string | undefined {
  return result.details.files.length === 1 ? result.details.files[0]?.path : undefined;
}

/** The number of fresh anchored rows the result serves. */
function servedRowCount(result: ApplyPatchToolResult): number | undefined {
  if (!Array.isArray(result.details.servedByPath)) return undefined;
  return result.details.servedByPath.reduce((total, block) => total + (block.rows?.length ?? 0), 0);
}

/** Added + removed lines across every file of the result. */
function changedLineCount(result: ApplyPatchToolResult): number | undefined {
  const metrics = result.details.metrics;
  if (metrics === undefined) return undefined;
  return (metrics.addedLines ?? 0) + (metrics.removedLines ?? 0);
}
