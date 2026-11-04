/**
 * apply_patch v4 — tool use case (stub).
 *
 * The deep module the dsh host adapter calls. One `execute` owns the whole
 * pipeline for one call:
 *
 *   grammar.parseApplyPatch → plan.planApplyPatch → commit.commitPlan → render
 *
 * and returns the model-facing `{ content, details }` envelope. Rejections
 * throw a `DomainError` carrying the shared `[E_*]` envelope (code, served
 * rows, served block) exactly like the existing edit use case, so the host
 * adapter only maps the throw to `DshToolError`.
 *
 * @module dsh-hashline-edit/apply-patch/tool
 */
import type { ApplyPatchContext, ApplyPatchToolResult, PlanPatchResult } from "./types.js";

/** The registered tool name; `apply_patch` is the only mutation entry point. */
export const APPLY_PATCH_TOOL_NAME = "apply_patch";

/** The use-case seam: one narrow interface over the pipeline. */
export interface ApplyPatchTool {
  /**
   * Execute one apply_patch call.
   * @param input - the raw patch text.
   * @param ctx - live cwd, session identity and cancellation.
   * @returns the model-facing envelope for a committed call.
   * @throws DomainError with the shared envelope on any rejection (nothing written).
   */
  execute(input: string, ctx: ApplyPatchContext): Promise<ApplyPatchToolResult>;

  /**
   * Parse + plan without writing, for previews and tests.
   * @param input - the raw patch text.
   * @param ctx - live cwd, session identity and cancellation.
   * @returns the plan or every collected problem.
   */
  plan(input: string, ctx: ApplyPatchContext): Promise<PlanPatchResult>;
}

/**
 * Build the apply_patch use case.
 * @returns the tool seam bound to the real hashline engine and store.
 */
export function createApplyPatchTool(): ApplyPatchTool {
  throw new Error("apply_patch: createApplyPatchTool is not implemented (A0 contract stub)");
}
