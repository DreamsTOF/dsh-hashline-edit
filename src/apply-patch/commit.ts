/**
 * apply_patch v4 — commit seam (stub).
 *
 * Commits a `PatchPlan` as ONE correlated transaction through the existing
 * hashline machinery:
 *
 * - pre-mirror every written member (durable pre-images),
 * - one undo row per member carrying the shared transaction id,
 * - the durable intent record,
 * - deterministic member order (primary first), lifecycle actions included,
 * - best-effort rollback of every member on failure,
 * - the per-file store commit and the new-anchor served rows.
 *
 * This module is deliberately thin: it maps `PlannedFile` onto the engine's
 * `ProcessedEditFile`/transaction skeleton and never re-implements hashing,
 * leasing, snapshots or undo storage.
 *
 * @module dsh-hashline-edit/apply-patch/commit
 */
import type { HashStore } from "../hash-store.js";
import type { ApplyPatchFailure, PatchPlan, ServedFileBlock } from "./types.js";

/** Options for {@link commitPlan}. */
export interface CommitPlanOptions {
  readonly cwd: string;
  readonly sessionKey: string;
  readonly signal?: AbortSignal;
  readonly store?: HashStore;
  /** POSIX access-mode bitmask; defaults to read+write. */
  readonly accessMode?: number;
  /** TEST-ONLY: fires before the first rename, while the pre-images/undo rows are durable. */
  readonly onBeforeFirstWrite?: () => void | Promise<void>;
  /** TEST-ONLY: fires between two member renames, after the earlier one is durable. */
  readonly onBetweenWrites?: (committedAbsolutePath: string) => void | Promise<void>;
}

/** One committed file's lifecycle status and line accounting. */
export interface CommittedFile {
  readonly path: string;
  readonly status: "A" | "M" | "R" | "D";
  /** Original path for a rename (`R` only). */
  readonly fromPath?: string;
  readonly addedLines: number;
  readonly removedLines: number;
  /** New anchors for the changed lines; absent when the member wrote no content. */
  readonly served?: ServedFileBlock;
}

/** Commit outcome: the per-file facts on success, the whole failure on rejection. */
export type CommitPlanResult =
  | {
      readonly ok: true;
      readonly files: readonly CommittedFile[];
      readonly diff: string;
      readonly warnings: readonly string[];
    }
  | { readonly ok: false; readonly failure: ApplyPatchFailure };

/**
 * Commit one plan atomically (one correlated transaction, one undo record set).
 *
 * The implementation must reuse `runCorrelatedTransaction`'s skeleton from
 * `src/mutation-engine/pipeline.ts`; lifecycle members extend `ProcessedEditFile`
 * with the plan's `lifecycle` field and the undo schema gains the matching
 * action (see docs/apply-patch-v4-internals.md §5).
 *
 * @param plan - the fully resolved plan.
 * @param options - cwd/session/store, cancellation and the test fault seams.
 * @returns the committed facts, or a failure whose `changedNothing` holds.
 */
export async function commitPlan(
  plan: PatchPlan,
  options: CommitPlanOptions,
): Promise<CommitPlanResult> {
  void plan;
  void options;
  throw new Error("apply_patch: commitPlan is not implemented (A0 contract stub)");
}
