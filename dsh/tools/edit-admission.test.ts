/**
 * Admission pins for the dsh range-edit tool.
 *
 * The tool is single-file by design: one call carries one `file` and N anchored
 * range items. The retired per-item `file` slot must keep failing, not silently
 * degrade, because a model that sends the old shape would otherwise write only
 * the call's target and lose the other file's edit.
 *
 * @module dsh-hashline-edit/tools/edit-admission
 */
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
import type { FileIO, SandboxController } from "../contracts.js";
import { buildEditTool } from "./edit.js";

const ANCHOR = "A".repeat(HASH_LEN);

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

function makeExec(cwd: string): ToolRunContext {
  const agent = {
    id: "edit-admission-session",
    session: { header: { cwd } },
    ctx: { get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined) },
  };
  return {
    callId: "call-edit-admission",
    rootCallId: "call-edit-admission",
    name: "edit",
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("edit-admission"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

describe("edit admission — one file per call", () => {
  it("refuses an item-level file, the retired single-call multi-file shape", async () => {
    const tool = buildEditTool({ io: {} as FileIO, sandbox });
    await expect(
      tool.execute(
        {
          file: "a.ts",
          edits: [{ file: "b.ts", anchor_from: ANCHOR, anchor_to: ANCHOR, text: "x" }],
        },
        makeExec(process.cwd()),
      ),
    ).rejects.toMatchObject({ code: "E_BAD_PAYLOAD" });
  });
});
