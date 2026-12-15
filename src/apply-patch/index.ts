/**
 * apply_patch v4 — public module surface.
 *
 * This barrel is the stable import point for the apply-patch lanes and the dsh
 * adapter. The individual modules keep their own boundaries; re-exporting them
 * here lets downstream code depend on one specifier and keeps the knip entry
 * graph honest while the feature is still being wired.
 *
 * @module dsh-hashline-edit/apply-patch
 */
export * from "./types.js";
export * from "./grammar.js";
export * from "./normalize.js";
export * from "./resolve.js";
export * from "./plan.js";
export * from "./commit.js";
export * from "./render.js";
export * from "./tool.js";
