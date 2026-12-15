/**
 * apply_patch v4 — tool use case.
 *
 * The deep module the dsh host adapter calls. One `execute` owns the whole pipeline for one call:
 *
 *   grammar.parseApplyPatch → plan.planApplyPatch → commit.commitPlan → render
 *
 * and returns the model-facing `{ content, details }` envelope. A rejection carries the rendered
 * `[E_*]` envelope and is marked `isError`; nothing was written because plan/grammar own every
 * pre-commit check and commit rolls back or reports its recovery report.
 *
 * The orchestration deps are injectable so the transaction lane can test the complete
 * parse→plan→commit→render path before the grammar/resolve lanes merge into this branch.
 *
 * @module dsh-hashline-edit/apply-patch/tool
 */
import { parseApplyPatch, type ParsePatchOptions } from "./grammar.js";
import { normalizePatch } from "./normalize.js";
import { planApplyPatch, type PlanApplyPatchOptions } from "./plan.js";
import { commitPlan, type CommitPlanOptions, type CommitPlanResult } from "./commit.js";
import { renderFailure, renderSuccess } from "./render.js";
import type {
  ApplyPatchContext,
  ApplyPatchFailure,
  ApplyPatchSuccess,
  ApplyPatchToolResult,
  AppliedFileSummary,
  PatchPlan,
  PatchProblem,
  PlanPatchResult,
  ServedFileBlock,
} from "./types.js";
import { attachEnvelope } from "../error-envelope.js";
import type { DomainErrorCode } from "../domain-errors.js";
import { DomainError } from "../domain-errors.js";
import { decodeNormText } from "../file-content/index.js";
import { defaultHashIdentity } from "../hashline/hash-identity.js";
import { loadHashStore } from "../hash-store.js";
import { reportDiagnostic } from "../diagnostics.js";
import { createSessionHandle } from "../served-session/session.js";
import { snapshotHashFor, snapshotIOFor } from "../snapshot-store/index.js";

/** The registered tool name; `apply_patch` is the only mutation entry point. */
export const APPLY_PATCH_TOOL_NAME = "apply_patch";

/** The use-case seam: one narrow interface over the pipeline. */
export interface ApplyPatchTool {
  /**
   * Execute one apply_patch call.
   * @param input - the raw patch text.
   * @param ctx - live cwd, session identity and cancellation.
   * @returns the model-facing envelope; `isError` marks a rejection (nothing written).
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

/** The injectable seams of the pipeline; production uses the real modules. */
export interface ApplyPatchToolDeps {
  readonly parse?: (
    input: string,
    options?: ParsePatchOptions,
  ) => ReturnType<typeof parseApplyPatch>;
  readonly plan?: (
    document: Parameters<typeof planApplyPatch>[0],
    options: PlanApplyPatchOptions,
  ) => ReturnType<typeof planApplyPatch>;
  readonly commit?: (plan: PatchPlan, options: CommitPlanOptions) => Promise<CommitPlanResult>;
  readonly renderSuccess?: typeof renderSuccess;
  readonly renderFailure?: typeof renderFailure;
}

/** Aggregate a pre-commit rejection into the shared failure shape (no served rows at this seam). */
function failureFromProblems(
  problems: readonly PatchProblem[],
  served: readonly ServedFileBlock[] = [],
): ApplyPatchFailure {
  const first = problems[0];
  return {
    ok: false,
    code: first?.code ?? "E_PATCH_SYNTAX",
    message:
      "nothing changed (" + problems.length + " problem" + (problems.length === 1 ? "" : "s") + ")",
    problems,
    served,
    changedNothing: true,
  };
}

/**
 * Throw the shared rejection envelope: rendered text in the message, code/servedRows/servedBlock
 * on the error object. This is the exact shape `dsh/tools/errors.ts` reads to build DshToolError —
 * the host adapter has one failure path (throw), never an in-band isError branch.
 */
function throwRejection(failure: ApplyPatchFailure, rendered: ApplyPatchToolResult): never {
  const text = rendered.content.map((entry) => entry.text).join("\n");
  const servedRows = failure.served.flatMap((block) => [...block.rows]);
  const servedBlock = failure.served.map((block) => block.text).join("\n");
  // WHY: the two apply_patch codes are registered in the shared domain registry, so the tool can
  // WHY: throw the real DomainError (rendered [MODEL] [E_*] header + envelope fields) exactly like
  // WHY: every other refusal. Other registry codes fall through to the envelope-only throw below
  // WHY: because their payload shapes are owned by their producers.
  if (failure.code === "E_PATCH_SYNTAX") {
    throw new DomainError("E_PATCH_SYNTAX", {
      message: text,
      ...(servedRows.length > 0 ? { servedRows } : {}),
      ...(servedBlock !== "" ? { servedBlock } : {}),
    });
  }
  if (failure.code === "E_UNIQUE_MATCH") {
    throw new DomainError("E_UNIQUE_MATCH", {
      message: text,
      ...(servedRows.length > 0 ? { servedRows } : {}),
      ...(servedBlock !== "" ? { servedBlock } : {}),
    });
  }
  if (failure.code === "E_STALE_ANCHOR") {
    throw new DomainError("E_STALE_ANCHOR", {
      headline: text,
      cause: "anchor staleness",
      ...(servedRows.length > 0 ? { servedRows } : {}),
      ...(servedBlock !== "" ? { servedBlock } : {}),
    });
  }
  const error = new Error(text);
  attachEnvelope(error, {
    code: failure.code as DomainErrorCode,
    ...(servedRows.length > 0 ? { servedRows } : {}),
    ...(servedBlock !== "" ? { servedBlock } : {}),
  });
  throw error;
}

/**
 * Make a rejection's served rows real served rows: materialize the current file snapshot, then
 * record the rows through the session handle so every returned HASH│content anchor carries a
 * session+file lease (and the canon evidence derived from it). A retry can then use those anchors
 * without a read; a failure here never replaces the original rejection.
 */
async function recordRejectionServes(
  blocks: readonly ServedFileBlock[],
  ctx: ApplyPatchContext,
): Promise<void> {
  if (blocks.length === 0) return;
  let store;
  try {
    store = await loadHashStore();
  } catch (error) {
    reportDiagnostic("apply-patch", "Failed to open the store for rejection serves:", error);
    return;
  }
  for (const block of blocks) {
    if (block.rows.length === 0) continue;
    try {
      const normalized = await decodeNormText(
        block.path,
        ctx.cwd,
        ctx.signal === undefined ? undefined : { signal: ctx.signal },
      );
      const hashes = await defaultHashIdentity.hashesFor(normalized.normalized, {
        path: normalized.absolutePath,
        persist: true,
        snapshotIO: snapshotIOFor(store),
      });
      const rows = block.rows.filter((row) => hashes[row.position] === row.hash);
      if (rows.length === 0) continue;
      const handle = createSessionHandle(ctx.sessionKey, normalized.absolutePath, store);
      await handle.recordServeFeedback(
        [...rows],
        "live",
        undefined,
        snapshotHashFor(normalized.normalized),
      );
    } catch (error) {
      reportDiagnostic("apply-patch", "Failed to record rejection served rows:", error);
    }
  }
}

/** Project the committed facts plus plan stats into the success result the renderer formats. */
function successFrom(
  plan: PatchPlan,
  committed: Extract<CommitPlanResult, { ok: true }>,
): ApplyPatchSuccess {
  const files: AppliedFileSummary[] = committed.files.map((file) => ({
    status: file.status,
    path: file.path,
    ...(file.fromPath !== undefined ? { fromPath: file.fromPath } : {}),
    addedLines: file.addedLines,
    removedLines: file.removedLines,
  }));
  const addedLines = files.reduce((total, file) => total + file.addedLines, 0);
  const removedLines = files.reduce((total, file) => total + file.removedLines, 0);
  const hunks = plan.files.reduce((total, file) => total + file.mutations.length, 0);
  return {
    ok: true,
    summary: "Updated " + files.length + " file" + (files.length === 1 ? "" : "s") + ":",
    diff: committed.diff,
    files,
    served: committed.files.flatMap((file) => (file.served !== undefined ? [file.served] : [])),
    warnings: committed.warnings,
    metrics: {
      files: files.length,
      hunks,
      addedLines,
      removedLines,
    },
  };
}

/**
 * Build the apply_patch use case.
 * @param deps - optional seam overrides; production binds the real modules.
 * @returns the tool seam bound to the real hashline engine and store.
 */
export function createApplyPatchTool(deps: ApplyPatchToolDeps = {}): ApplyPatchTool {
  const parse = deps.parse ?? parseApplyPatch;
  const plan = deps.plan ?? planApplyPatch;
  const commit = deps.commit ?? commitPlan;
  const renderOk = deps.renderSuccess ?? renderSuccess;
  const renderBad = deps.renderFailure ?? renderFailure;

  const planOnly: ApplyPatchTool["plan"] = async (input, ctx) => {
    const parsed = parse(normalizePatch(input));
    if (!parsed.ok) return { ok: false, problems: parsed.problems, served: [] };
    return plan(parsed.document, {
      cwd: ctx.cwd,
      sessionKey: ctx.sessionKey,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
  };

  return {
    plan: planOnly,
    async execute(input, ctx) {
      const planned = await planOnly(input, ctx);
      if (!planned.ok) {
        await recordRejectionServes(planned.served ?? [], ctx);
        const failure = failureFromProblems(planned.problems, planned.served ?? []);
        throwRejection(failure, renderBad(failure));
      }
      const committed = await commit(planned.plan, {
        cwd: ctx.cwd,
        sessionKey: ctx.sessionKey,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (!committed.ok) throwRejection(committed.failure, renderBad(committed.failure));
      return renderOk(successFrom(planned.plan, committed));
    },
  };
}
