/**
 * HOST-LANE PLACEHOLDER — the edit lane replaces this module.
 *
 * The host lane owns the registration seam, not the undo implementation:
 * this file fixes the exported factory name (`buildUndoTool`) and the dsh
 * tool name (`undo_last_edit`) so `dsh/index.ts` and `dsh/host.test.ts` can
 * prove the plugin wiring before the edit lane lands. The replacement must
 * keep both names and accept the same {@link ToolDependencies}.
 * @module dsh-hashline-edit/tools/undo
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ToolDependencies } from "../contracts.js";

/** dsh tool name; `undo_last_edit` is plugin-owned (no preset shadow). */
export const UNDO_TOOL_NAME = "undo_last_edit";

/** Host-lane placeholder; see the module header. */
export function buildUndoTool(_deps: ToolDependencies): ToolDefinition {
  return defineTool({
    name: UNDO_TOOL_NAME,
    description:
      "Placeholder undo_last_edit installed by the dsh host core. The edit lane supplies the implementation.",
    parameters: {},
    output: {
      schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      render: () => [],
    },
    async execute() {
      throw new Error(
        "dsh-hashline-edit: dsh/tools/undo.ts is a host-lane placeholder; the edit lane must implement it",
      );
    },
  });
}
