/**
 * apply_patch v4 — renderer.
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
  PatchMetrics,
  PatchProblem,
  ServedFileBlock,
} from "./types.js";

const ZERO_METRICS: PatchMetrics = {
  files: 0,
  hunks: 0,
  addedLines: 0,
  removedLines: 0,
};

/**
 * Render one apply_patch outcome into the model-facing tool envelope.
 * @param result - the committed success or the collected rejection.
 * @returns `{ content, details }` ready for the dsh tool registry.
 */
export function renderApplyPatchResult(result: ApplyPatchResult): ApplyPatchToolResult {
  return result.ok ? renderSuccess(result) : renderFailure(result);
}

/**
 * Render a successful outcome.
 * @param success - committed file facts plus new anchor rows.
 * @returns the model-facing envelope.
 */
export function renderSuccess(success: ApplyPatchSuccess): ApplyPatchToolResult {
  const summary = renderFileSummary(success.files);
  const servedText = renderServedBlocks(success.served);
  const text = servedText === "" ? summary : `${summary}\n\n${servedText}`;
  return {
    content: [{ type: "text", text }],
    details: {
      summary,
      diff: success.diff,
      files: success.files,
      servedByPath: success.served,
      warnings: success.warnings,
      metrics: success.metrics,
    },
  };
}

/**
 * Render a rejected outcome: all problems first, then the served rows.
 * @param failure - the collected problems and current rows.
 * @returns the model-facing envelope (as an `isError` tool result at the host seam).
 */
export function renderFailure(failure: ApplyPatchFailure): ApplyPatchToolResult {
  const count = failure.problems.length;
  const headline =
    failure.changedNothing && failure.recovery === undefined
      ? count === 0
        ? failure.message
        : `Error: nothing changed (${count} problem${count === 1 ? "" : "s"})`
      : failure.message;
  const problemLines = failure.problems.map((problem) => formatPatchProblem(problem));
  const problemText = problemLines.join("\n");
  const servedText = renderServedBlocks(failure.served);
  const head = [headline, problemText].filter((section) => section !== "").join("\n");
  const text = servedText === "" ? head : `${head}\n\n${servedText}`;
  return {
    content: [{ type: "text", text }],
    details: {
      summary:
        failure.changedNothing && failure.recovery === undefined
          ? count === 0
            ? failure.message
            : `Nothing changed (${count} problem${count === 1 ? "" : "s"})`
          : failure.message,
      diff: "",
      files: [],
      servedByPath: failure.served,
      warnings: [],
      metrics: ZERO_METRICS,
    },
  };
}

/**
 * Render the file-level summary block: `Updated N files:` then one status line
 * per file (`R src/old.ts -> src/new.ts` for a rename).
 * @param files - the committed file summaries.
 * @returns the summary text.
 */
export function renderFileSummary(files: readonly AppliedFileSummary[]): string {
  const count = files.length;
  const header = `Updated ${count} file${count === 1 ? "" : "s"}:`;
  const lines = files.map((file) => {
    if (file.status === "R") {
      return `R ${file.fromPath ?? ""} -> ${file.path}`;
    }
    return `${file.status} ${file.path}`;
  });
  return [header, ...lines].join("\n");
}

/**
 * Render the new-anchor blocks for every changed file.
 * @param blocks - per-file served rows.
 * @returns one `<path>\nHASH│content` section per block.
 */
export function renderServedBlocks(blocks: readonly ServedFileBlock[]): string {
  return blocks
    .filter((block) => block.text !== "")
    .map((block) => `${block.path}\n${block.text}`)
    .join("\n\n");
}

/**
 * Render one problem line: `- patch line N ([E_*], path): message`.
 * @param problem - one collected problem.
 * @returns the single-line rendering, without a trailing newline.
 */
export function formatPatchProblem(problem: PatchProblem): string {
  const location = problem.path === undefined ? "" : `, ${problem.path}`;
  return `- patch line ${problem.patchLine} ([${problem.code}]${location}): ${problem.message}`;
}
