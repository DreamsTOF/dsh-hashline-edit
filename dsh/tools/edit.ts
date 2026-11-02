/**
 * HOST-LANE PLACEHOLDER — the edit lane replaces this module.
 *
 * The host lane owns the registration seam, not the edit implementation:
 * this file fixes the exported factory name (`buildEditTool`) and the dsh
 * tool name (`edit`) so `dsh/index.ts` and `dsh/host.test.ts` can prove the
 * plugin wiring before the edit lane lands. The replacement must keep both
 * names and accept the same {@link ToolDependencies}.
 * @module dsh-hashline-edit/tools/edit
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ToolDependencies } from "../contracts.js";

/** dsh tool name; the agent-layer registration shadows the preset's built-in `edit`. */
export const EDIT_TOOL_NAME = "edit";

/** Host-lane placeholder; see the module header. */
export function buildEditTool(_deps: ToolDependencies): ToolDefinition {
  return defineTool({
    name: EDIT_TOOL_NAME,
    description:
      "Placeholder hash-anchored edit installed by the dsh host core. The edit lane supplies the implementation.",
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
        "dsh-hashline-edit: dsh/tools/edit.ts is a host-lane placeholder; the edit lane must implement it",
      );
    },
  });
}
