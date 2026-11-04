/**
 * apply_patch v4 — resolution layer (stub).
 *
 * Two addressing families meet here:
 *
 * - **fragment mode** is content matching against the pre-call baseline. The
 *   `oldLines` sequence (' ' and '-' lines) must match exactly one place in the
 *   hunk's window; `@@ <context>` must itself match exactly one line and moves
 *   the window start after it. Zero or multiple hits reject with candidates.
 * - **identity mode** is served-lease addressing. Both anchors must belong to
 *   the `(session, file, anchor)` served set; a missing, retired or foreign
 *   anchor rejects with the file's current rows served back.
 *
 * The layer is pure over `FileBaseline` + served anchors: no I/O, no store
 * access. `plan.ts` supplies the baselines.
 *
 * @module dsh-hashline-edit/apply-patch/resolve
 */
import type {
  Anchor,
  FileBaseline,
  FragmentHunk,
  IdentityHunk,
  LineRange,
  PatchCandidate,
  PatchPath,
  PatchProblem,
  PlannedMutation,
  PlannedReferenceUse,
  ReferenceHunk,
} from "./types.js";

/** A file's served anchors, parallel to its baseline lines; `null` = never served. */
export type ServedAnchors = readonly (string | null)[];

/** The inputs one hunk resolution reads. */
export interface ResolveContext {
  readonly baseline: FileBaseline;
  readonly served: ServedAnchors;
  /**
   * Session-wide anchor homes — other files that served this anchor. Used only
   * to distinguish `E_FOREIGN_ANCHOR` from `E_UNKNOWN_ANCHOR`; a cross-file
   * anchor is refused either way. Optional: without it the refusal is unknown.
   */
  readonly homesOf?: (anchor: Anchor) => readonly PatchPath[];
}

/** A successful fragment match in baseline coordinates. */
export interface FragmentMatch {
  /** Inclusive range covering the hunk's oldLines (' ' + '-'); zero-width when oldLines is empty. */
  readonly range: LineRange;
  /** 1-based line where the search window began (after `@@ <context>`, else 1). */
  readonly windowStart: number;
}

/** Fragment match failure: no occurrence or more than one, with candidate rows. */
export type FragmentMatchResult =
  | { readonly ok: true; readonly match: FragmentMatch }
  | {
      readonly ok: false;
      readonly reason: "no-match" | "ambiguous";
      readonly candidates: readonly PatchCandidate[];
    };

/**
 * Match one fragment hunk against its baseline.
 *
 * Byte-exact: no whitespace, Unicode or newline normalization. The window is
 * `[windowStart, end]` and every subsequent hunk's window begins after the
 * previous hunk's end (the planner enforces the monotonic cursor).
 *
 * @param hunk - the parsed fragment hunk.
 * @param context - baseline plus served anchors (served is unused here; kept for one call shape).
 * @param windowStart - 1-based line the search starts at; defaults to 1.
 * @returns the unique match or the rejection with candidates.
 */
export function matchFragmentHunk(
  hunk: FragmentHunk,
  context: ResolveContext,
  windowStart?: number,
): FragmentMatchResult {
  void hunk;
  void context;
  void windowStart;
  throw new Error("apply_patch: matchFragmentHunk is not implemented (A0 contract stub)");
}

/** Identity resolution outcome. */
export type IdentityResolveResult =
  | { readonly ok: true; readonly range: LineRange }
  | { readonly ok: false; readonly problems: readonly PatchProblem[] };

/**
 * Resolve one identity hunk (`@@<a>` / `@@<a>-<b>`) against the served set.
 *
 * The anchors must be present in `context.served` at exactly one position each,
 * `from` not after `to`. Failure codes: `E_STALE_ANCHOR` (retired / not
 * served), `E_UNKNOWN_ANCHOR` (never served) and `E_FOREIGN_ANCHOR` (served for
 * another file) — each with the current rows of `context.baseline` as evidence.
 *
 * @param hunk - the parsed identity hunk.
 * @param context - baseline plus served anchors.
 * @returns the resolved inclusive range, or all problems for this hunk.
 */
export function resolveIdentityHunk(
  hunk: IdentityHunk,
  context: ResolveContext,
): IdentityResolveResult {
  void hunk;
  void context;
  throw new Error("apply_patch: resolveIdentityHunk is not implemented (A0 contract stub)");
}

/** Reference resolution outcome. */
export type ReferenceResolveResult =
  | { readonly ok: true; readonly reference: PlannedReferenceUse }
  | { readonly ok: false; readonly problems: readonly PatchProblem[] };

/**
 * Resolve one `*** Copy From:` / `*** Cut From:` hunk.
 *
 * The source span must be served for the declared source file; the destination
 * position comes from `hunk.address` (resolved by the planner against the
 * destination baseline). A `cut` also plans the source retirement, in the same
 * transaction, as a deletion over the same anchors.
 *
 * @param hunk - the parsed reference hunk.
 * @param destination - the target file's baseline + served anchors (for the address).
 * @param sourceBaseline - the source file's baseline.
 * @param sourceServed - the source file's served anchors.
 * @returns the materialized reference, or all problems for this hunk.
 */
export function resolveReferenceHunk(
  hunk: ReferenceHunk,
  destination: ResolveContext,
  sourceBaseline: FileBaseline,
  sourceServed: ServedAnchors,
): ReferenceResolveResult {
  void hunk;
  void destination;
  void sourceBaseline;
  void sourceServed;
  throw new Error("apply_patch: resolveReferenceHunk is not implemented (A0 contract stub)");
}

/**
 * Check one file's resolved mutations for overlap.
 *
 * Two mutations whose target ranges intersect reject the whole call with
 * `E_BATCH_ABORT`-shaped evidence (both patch lines named). Zero-width
 * insertions at the same point are ordered by submission, not treated as
 * overlap; every other intersection is a rejection.
 *
 * @param mutations - one file's mutations, in submission order.
 * @returns every overlap problem found (empty when disjoint).
 */
export function checkMutationOverlaps(
  mutations: readonly PlannedMutation[],
): readonly PatchProblem[] {
  void mutations;
  throw new Error("apply_patch: checkMutationOverlaps is not implemented (A0 contract stub)");
}
