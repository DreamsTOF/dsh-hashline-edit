/**
 * Sandbox controller checks without a real Cordis composition: an absent `fs`
 * service means an unconfined deployment (no advertised escalation), invalid
 * escalation pairs fail before any approval, and only a confined
 * `FS_SANDBOX_DENIED` is rewritten to the shared marker vocabulary.
 */
import type { Context } from "@deepseek-ai/cordis";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { FsError } from "@deepseek-ai/dsh-fs";
import { describe, expect, it } from "vitest";
import { FsSandboxController } from "./sandbox.js";

const rootCtx = {
  get: () => undefined,
} as unknown as Context;

const exec = {
  callId: "call-1",
  signal: new AbortController().signal,
} as unknown as ToolExecution;

describe("FsSandboxController", () => {
  it("reports an unconfined composition without throwing", async () => {
    const controller = new FsSandboxController(rootCtx);
    expect(controller.escalationModes).toEqual([]);
    await expect(controller.resolve("edit", {}, exec)).resolves.toEqual({ kind: "unconfined" });
  });

  it("rejects half an escalation pair", async () => {
    const controller = new FsSandboxController(rootCtx);
    await expect(
      controller.resolve("edit", { sandbox_permissions: "workspace-write" }, exec),
    ).rejects.toThrow(/justification/);
    await expect(
      controller.resolve("edit", { justification: "need to fix the file" }, exec),
    ).rejects.toThrow(/sandbox_permissions/);
  });

  it("rejects escalation when no confining backend is mounted", async () => {
    const controller = new FsSandboxController(rootCtx);
    await expect(
      controller.resolve(
        "edit",
        { sandbox_permissions: "workspace-write", justification: "need to fix the file" },
        exec,
      ),
    ).rejects.toThrow(/no sandboxing filesystem/);
  });

  it("maps FS_SANDBOX_DENIED only under a confined decision", () => {
    const controller = new FsSandboxController(rootCtx);
    const denied = new FsError("denied by backend", "FS_SANDBOX_DENIED");
    const mapped = controller.mapError(denied, {
      kind: "confined",
      policy: { mode: "read-only", workspaceRoot: process.cwd() },
    });
    expect(mapped).toBeInstanceOf(FsError);
    expect((mapped as FsError).code).toBe("FS_SANDBOX_DENIED");
    expect((mapped as FsError).message).toContain("sandbox");

    const other = new Error("not a sandbox denial");
    expect(controller.mapError(other, { kind: "unconfined" })).toBe(other);
    expect(controller.mapError(denied, { kind: "unconfined" })).toBe(denied);
  });
});
