/**
 * dsh `undo_last_edit` — revert the previous hashline edit of one file.
 *
 * The use case is core (`executeUndoLastEdit` in `src/edit-undo.ts`); this module is the dsh
 * adapter. Two host differences matter:
 *
 * - dsh reports failure by throwing, while the core returns `isError` results for every refusal
 *   (no history, stale bytes, defeated correlated revert). This adapter converts them into the
 *   typed {@link DshToolError}, which keeps the refusal message verbatim and the `E_*` code
 *   machine-readable; the loop's own error rendering is the only reporter.
 * - the core serialized the single-file revert through pi's per-path queue. dsh's registry already
 *   runs a tool without `isConcurrencySafe` exclusively (one call at a time), so this adapter
 *   supplies a pass-through queue instead of duplicating that lock.
 *
 * @module dsh-hashline-edit/tools/undo
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { DomainError } from "../../src/domain-errors.js";
import { attributePayloadSubject } from "../../src/error-envelope.js";
import {
  executeUndoLastEdit,
  type UndoLastEditResult,
  type UndoMutationQueue,
} from "../../src/edit-undo.js";
import type { SandboxArgs, SandboxDecision, ToolDependencies } from "../contracts.js";
import { stopwatch } from "../metrics/events.js";
import {
  changedLinesOf,
  contentChars,
  errorCodeOf,
  fileLinesOf,
  pathOf,
  servedLinesOf,
  warningCodeOf,
  warningsOf,
} from "../metrics/instrument.js";
import {
  captureEncodingBridge,
  finishEncodingBridge,
  restoreEncodingBridge,
  type EncodingBridge,
} from "../encoding-bridge.js";
import { resolveToolContext, upstreamContext } from "./context.js";
import { DshToolError, domainCodeOf, toDshToolError } from "./errors.js";
import { toCanonicalValue, TOOL_RESULT_OUTPUT } from "./output.js";

/** dsh tool name; `undo_last_edit` is plugin-owned (no preset shadow). */
export const UNDO_TOOL_NAME = "undo_last_edit";

/** The core's prompt text, kept in sync with `prompts/undo-last-edit.md`. */
const UNDO_DESCRIPTION =
  "Undo the last edit on the file at `path`, reverting it to its previous state. Use when an edit " +
  "produced incorrect results (e.g., wrong content, duplicated lines, broken syntax). The file " +
  "must be unchanged since that edit.";

/**
 * dsh schedules a non-concurrency-safe tool exclusively, so one undo body never overlaps another;
 * the core's per-path pi queue would add a second lock over the same guarantee.
 */
const EXCLUSIVE_MUTATION_QUEUE: UndoMutationQueue = (_path, run) => run();

/**
 * Build the dsh `undo_last_edit` tool for one agent install.
 * @param deps - the host seams this tool may touch; `sandbox` advertises and resolves escalation.
 * @returns a registry-ready dsh tool definition named `undo_last_edit`.
 */
export function buildUndoTool(deps: ToolDependencies): ToolDefinition {
  const sandboxFields = deps.sandbox.escalationModes.length > 0 ? deps.sandbox.schemaFields() : {};

  return defineTool({
    name: UNDO_TOOL_NAME,
    description: UNDO_DESCRIPTION,
    parameters: {
      path: { type: "string", required: true, description: "Path to the file to undo" },
      ...sandboxFields,
    },
    output: TOOL_RESULT_OUTPUT,
    async execute(args, exec) {
      const metrics = deps.metrics;
      const elapsed = metrics === undefined ? undefined : stopwatch();
      let decision: SandboxDecision | undefined;
      let bridge: EncodingBridge | undefined;
      try {
        decision = await deps.sandbox.resolve(UNDO_TOOL_NAME, args as unknown as SandboxArgs, exec);
        const path = admit(args as unknown as Record<string, unknown>, deps);
        const toolCtx = resolveToolContext(exec);
        // WHY: stage before the core runs — the core's undo loader only speaks UTF-8,
        // WHY: so a legacy/UTF-16 file must reach it as the decoded text, and its
        // WHY: restored UTF-8 result is re-encoded back to the recorded state below.
        bridge = await captureEncodingBridge(deps.io, path, toolCtx.cwd, toolCtx.signal);
        const result = await executeUndoLastEdit({ path }, upstreamContext(toolCtx), {
          withFileMutationQueue: EXCLUSIVE_MUTATION_QUEUE,
        });
        if (result.isError === true) throw refusal(result);
        const canonical = toCanonicalValue(result);
        if (bridge !== undefined) {
          const warning = await finishEncodingBridge(deps.io, bridge, "undo");
          if (warning !== undefined) canonical.content.push({ type: "text", text: warning });
        }
        metrics?.record({
          tool: "undo_last_edit",
          ok: true,
          durationMs: elapsed?.() ?? 0,
          exec,
          args,
          path: pathOf(args),
          charsOut: contentChars(canonical),
          fileLines: fileLinesOf(canonical),
          servedLines: servedLinesOf(canonical),
          changedLines: changedLinesOf(canonical),
          code: warningCodeOf(warningsOf(canonical)),
        });
        return canonical;
      } catch (error) {
        if (bridge !== undefined) await restoreEncodingBridge(deps.io, bridge, "undo");
        const mapped = decision === undefined ? error : deps.sandbox.mapError(error, decision);
        const surfaced = toDshToolError(mapped);
        metrics?.record({
          tool: "undo_last_edit",
          ok: false,
          durationMs: elapsed?.() ?? 0,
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

/**
 * Validate the dsh wire arguments. The dsh root parameter object is open by design, so unknown
 * fields are refused here — an alias such as `file_path` must fail loudly, not be silently ignored.
 * @param args - the schema-validated dsh arguments.
 * @param deps - the install seams, whose escalation modes decide which extra fields are legal.
 * @returns the file path to revert.
 */
function admit(args: Record<string, unknown>, deps: ToolDependencies): string {
  try {
    const allowed = new Set(["path"]);
    if (deps.sandbox.escalationModes.length > 0) {
      allowed.add("sandbox_permissions");
      allowed.add("justification");
    }
    const unknown = Object.keys(args).filter((key) => !allowed.has(key));
    if (unknown.length > 0) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `unsupported field(s) ${unknown.join(", ")}; undo_last_edit takes { path }.`,
      });
    }
    const path = args.path;
    if (typeof path !== "string" || path.length === 0) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: '"path" must be a non-empty string naming the file to revert.',
      });
    }
    return path;
  } catch (error) {
    throw attributePayloadSubject(error, UNDO_TOOL_NAME);
  }
}

/**
 * Convert one core `isError` result into a typed throw.
 *
 * WHY the fallback code: the no-history refusal is not a registry `DomainError` (it has no code),
 * and every other refusal renders its registry code into the message header. `E_UNDO_UNAVAILABLE`
 * is the closest host class for "there is nothing to revert"; the message stays the core's exact
 * wording.
 * @param result - the core's failed result envelope.
 * @returns the typed error to throw from the tool body.
 */
function refusal(result: UndoLastEditResult): DshToolError {
  const text = result.content.map((block) => block.text).join("\n");
  const code = domainCodeOf(new Error(text)) ?? "E_UNDO_UNAVAILABLE";
  return new DshToolError(code, text);
}
