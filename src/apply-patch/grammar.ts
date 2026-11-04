/**
 * apply_patch v4 — grammar layer (stub).
 *
 * Owns the Codex patch syntax plus the two extensions:
 *
 * - fragment mode: `@@` / `@@ <context>` + ' '/'+'/'-' body lines (+ optional
 *   `*** End of File`),
 * - identity mode: `@@<a>` / `@@<a>-<b>` + '+' lines only (empty body = delete),
 * - reference hunks: `*** Copy From: <path> <a>-<b>` / `*** Cut From: ...`,
 * - file lifecycle: `*** Add File:`, `*** Delete File:`, `*** Move to:`.
 *
 * The layer is pure: it never touches the filesystem and never resolves anchors.
 * Every problem it reports carries the 1-based patch line, so the renderer can
 * print one rejection listing every syntax problem in the submission.
 *
 * @module dsh-hashline-edit/apply-patch/grammar
 */
import type { AnchorSpan, ParsePatchResult } from "./types.js";

/** Hard cap on one patch input (bytes), mirroring the host request budget. */
export const PATCH_MAX_BYTES = 512 * 1024;

/** Options for {@link parseApplyPatch}. */
export interface ParsePatchOptions {
  /** Maximum accepted input size in bytes; defaults to {@link PATCH_MAX_BYTES}. */
  readonly maxBytes?: number;
}

/**
 * Parse one patch document.
 *
 * Success returns the AST defined in `types.ts`; failure returns every syntax
 * problem the parser could diagnose in one pass (never a throw for malformed
 * user input). Rejections use `E_PATCH_SYNTAX` with the offending patch line.
 *
 * @param input - the raw `*** Begin Patch` … `*** End Patch` text.
 * @param options - size guard knobs.
 * @returns the parsed document or the collected problems.
 */
export function parseApplyPatch(input: string, options?: ParsePatchOptions): ParsePatchResult {
  void input;
  void options;
  throw new Error("apply_patch: parseApplyPatch is not implemented (A0 contract stub)");
}

/**
 * Parse an anchor token: `<a>` (single line) or `<a>-<b>` (closed span).
 * Returns `undefined` when the token is not a valid 4-char anchor pair; the
 * grammar layer turns that into an `E_PATCH_SYNTAX` problem at the patch line.
 *
 * @param token - the text after `@@` (no leading space).
 * @returns the closed span, or undefined for a malformed token.
 */
export function parseAnchorSpan(token: string): AnchorSpan | undefined {
  void token;
  throw new Error("apply_patch: parseAnchorSpan is not implemented (A0 contract stub)");
}
