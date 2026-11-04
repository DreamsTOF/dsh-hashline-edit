/**
 * apply_patch v4 — renderer (stub).
 *
 * One renderer owns both surfaces:
 *
 * - success: file-level summary lines first (`A`/`M`/`R`/`D`), then the
 *   changed-line anchor rows (`HASH│content`) per file, so a second call needs
 *   no `read`;
 * - rejection: every problem as `- patch line N ([E_*], path): message`,
 *   followed by each problem file's current rows.
 *
 * @module dsh-hashline-edit/apply-patch/render
 */
import type {
  ApplyPatchFailure,
  ApplyPatchResult,
  ApplyPatchSuccess,
  ApplyPatchToolResult,
  AppliedFileSummary,
  PatchProblem,
  ServedFileBlock,
} from "./types.js";

/**
 * Render one apply_patch outcome into the model-facing tool envelope.
 * @param result - the committed success or the collected rejection.
 * @returns `{ content, details }` ready for the dsh tool registry.
 */
export function renderApplyPatchResult(result: ApplyPatchResult): ApplyPatchToolResult {
  void result;
  throw new Error("apply_patch: renderApplyPatchResult is not implemented (A0 contract stub)");
}

/**
 * Render a successful outcome.
 * @param success - committed file facts plus new anchor rows.
 * @returns the model-facing envelope.
 */
export function renderSuccess(success: ApplyPatchSuccess): ApplyPatchToolResult {
  void success;
  throw new Error("apply_patch: renderSuccess is not implemented (A0 contract stub)");
}

/**
 * Render a rejected outcome: all problems first, then the served rows.
 * @param failure - the collected problems and current rows.
 * @returns the model-facing envelope (as an `isError` tool result at the host seam).
 */
export function renderFailure(failure: ApplyPatchFailure): ApplyPatchToolResult {
  void failure;
  throw new Error("apply_patch: renderFailure is not implemented (A0 contract stub)");
}

/**
 * Render the file-level summary block: `Updated N files:` then one status line
 * per file (`R src/old.ts -> src/new.ts` for a rename).
 * @param files - the committed file summaries.
 * @returns the summary text.
 */
export function renderFileSummary(files: readonly AppliedFileSummary[]): string {
  void files;
  throw new Error("apply_patch: renderFileSummary is not implemented (A0 contract stub)");
}

/**
 * Render the new-anchor blocks for every changed file.
 * @param blocks - per-file served rows.
 * @returns one `<path>\nHASH│content` section per block.
 */
export function renderServedBlocks(blocks: readonly ServedFileBlock[]): string {
  void blocks;
  throw new Error("apply_patch: renderServedBlocks is not implemented (A0 contract stub)");
}

/**
 * Render one problem line: `- patch line N ([E_*], path): message`.
 * @param problem - one collected problem.
 * @returns the single-line rendering, without a trailing newline.
 */
export function formatPatchProblem(problem: PatchProblem): string {
  void problem;
  throw new Error("apply_patch: formatPatchProblem is not implemented (A0 contract stub)");
}
