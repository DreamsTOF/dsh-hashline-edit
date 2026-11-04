/**
 * apply_patch v4 — planner (stub).
 *
 * Turns a parsed `PatchDocument` into a `PatchPlan`: loads one baseline per
 * touched file, resolves every hunk against that baseline, validates paths,
 * lifecycle targets, served anchors and overlap, and materializes Copy/Cut
 * sources. Planning is read-only; the commit seam consumes the plan.
 *
 * Data flow: grammar.parse → **plan** → commit → render.
 *
 * @module dsh-hashline-edit/apply-patch/plan
 */
import type { HashStore } from "../hash-store.js";
import type {
  ApplyPatchEngineOptions,
  FileBaseline,
  PatchDocument,
  PatchPath,
  PlanPatchResult,
} from "./types.js";

/**
 * The baseline/served loader port.
 *
 * Production wires `readBaseline` to `src/file-content` + the raw bytes decode
 * path and `readServed` to `createSessionHandle(...).load()`; tests inject a
 * pure in-memory implementation. Keeping it a port is what makes the planner
 * testable without a real store.
 */
export interface PlanFileLoader {
  /** Load one file's baseline (LF-normalized text + anchors + BOM + ending). */
  readBaseline(path: PatchPath, absolutePath: string, signal?: AbortSignal): Promise<FileBaseline>;
  /** Load this session's served anchors for one file, parallel to its lines. */
  readServed(
    absolutePath: string,
    sessionKey: string,
    store?: HashStore,
  ): Promise<readonly (string | null)[]>;
  /** Session-wide anchor homes, for foreign-anchor diagnosis. */
  anchorHomes?(anchor: string, sessionKey: string, store?: HashStore): readonly PatchPath[];
}

/** Options for {@link planApplyPatch}; `loader` is the test seam. */
export interface PlanApplyPatchOptions extends ApplyPatchEngineOptions {
  readonly loader?: PlanFileLoader;
}

/**
 * Plan one apply_patch call without writing anything.
 *
 * All hunks resolve against the pre-call baseline (never chained application);
 * a later hunk's fragment window begins after the previous hunk's end. Any
 * problem aborts the whole call: the returned list is every independently
 * diagnosable problem, not just the first.
 *
 * @param document - the parsed patch AST.
 * @param options - cwd/session/store plus the optional baseline loader.
 * @returns the plan, or every problem found.
 */
export async function planApplyPatch(
  document: PatchDocument,
  options: PlanApplyPatchOptions,
): Promise<PlanPatchResult> {
  void document;
  void options;
  throw new Error("apply_patch: planApplyPatch is not implemented (A0 contract stub)");
}
