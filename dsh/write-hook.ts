/**
 * HOST-LANE PLACEHOLDER — the platform lane replaces this module.
 *
 * `dsh/index.ts` calls {@link registerWriteHook} once per agent inside the
 * agent's effect so the platform lane can install the built-in `write`
 * pre/post hooks (copied-echo refusal and anchored-row echo) without touching
 * the host wiring.
 * @module dsh-hashline-edit/write-hook
 */
import type { Context } from "@deepseek-ai/cordis";
import type { FileIO } from "./contracts.js";

/**
 * Register the write integration for one agent.
 * @returns the exact disposer that unregisters every listener.
 */
export function registerWriteHook(_rootCtx: Context, _agentCtx: Context, _io: FileIO): () => void {
  // WHY: the platform lane supplies the real hook; the host lane only owns the seam.
  return () => {};
}
