/**
 * HOST-LANE PLACEHOLDER — the platform lane replaces this module.
 *
 * `dsh/index.ts` calls {@link registerGuidanceSections} once per agent inside
 * the agent's effect, so the platform lane can register the `tool:read`,
 * `tool:edit` and `tool:undo_last_edit` prompt sections on the agent layer
 * without touching the host wiring.
 * @module dsh-hashline-edit/guidance
 */
import type { Context } from "@deepseek-ai/cordis";

/**
 * Register the hashline guidance sections on one agent's own scope layer.
 * @returns the exact disposer that unregisters every section.
 */
export function registerGuidanceSections(_rootCtx: Context, _agentCtx: Context): () => void {
  // WHY: the platform lane supplies the real sections; the host lane only owns the seam.
  return () => {};
}
