/**
 * HOST-LANE PLACEHOLDER — the read lane replaces this module.
 *
 * The host lane owns the registration seam, not the read implementation:
 * this file fixes the exported factory name (`buildReadTool`) and the dsh
 * tool name (`read`) so `dsh/index.ts` and `dsh/host.test.ts` can prove the
 * plugin wiring before the read lane lands. The replacement must keep both
 * names and return a `defineTool` definition whose `execute` returns
 * `{ text, warning? }`.
 * @module dsh-hashline-edit/tools/read
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { ToolDependencies } from "../contracts.js";

/** dsh tool name; the agent-layer registration shadows the preset's built-in `read`. */
export const READ_TOOL_NAME = "read";

/** Host-lane placeholder; see the module header. */
export function buildReadTool(_deps: ToolDependencies): ToolDefinition {
  return defineTool({
    name: READ_TOOL_NAME,
    description:
      "Placeholder hash-anchored read installed by the dsh host core. The read lane supplies the implementation.",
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
        "dsh-hashline-edit: dsh/tools/read.ts is a host-lane placeholder; the read lane must implement it",
      );
    },
  });
}
