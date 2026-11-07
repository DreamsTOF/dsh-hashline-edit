/**
 * M5 read-bridge acceptance: local parity, a fake `ctx.fs` backend driven
 * through the read tool, identity-less stat fallback, and the local-only edit
 * refusal.
 */
import {
  FsError,
  FsTargetKey,
  FsVersion,
  type FileSystem,
  type FsTarget,
} from "@deepseek-ai/dsh-fs";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it } from "vitest";

import type { FileIO, SandboxController, ToolDependencies } from "./contracts.js";
import { createCoreReadIo, createCtxFsCoreReadIo, createLocalFileIO } from "./fs.js";
import { DshToolError } from "./tools/errors.js";
import { buildEditTool } from "../test/support/dsh-edit-tool.js";
import { buildUndoTool } from "./tools/undo.js";
import { buildReadTool } from "./tools/read.js";
import { prepareFile } from "../src/file-content/index.js";
import { loadHashStore, shutdownHashStore } from "../src/hash-store.js";
import { withTempFile } from "../test/support/fixtures.js";

import { HASH_LEN } from "../src/hashline/alphabet.js";
const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

const unusedIo = {} as FileIO;

function makeExec(cwd: string, sessionKey: string): ToolRunContext {
  const session = { header: { cwd } };
  const agent = {
    id: sessionKey,
    session,
    ctx: { get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined) },
  };
  return {
    callId: `call-${sessionKey}`,
    rootCallId: `call-${sessionKey}`,
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("io-bridge-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

/** One in-memory `ctx.fs` target with no ino/ctime identity. */
function makeRemoteFs(content: string): { fs: FileSystem; target: FsTarget } {
  const bytes = new TextEncoder().encode(content);
  const target: FsTarget = {
    targetKey: FsTargetKey("remote://sample.txt"),
    displayPath: "sample.txt",
  };
  const fs = {
    async resolve(path: string): Promise<FsTarget> {
      if (path.endsWith("sample.txt")) return target;
      throw new FsError("not found", "FS_NOT_FOUND");
    },
    processPath(): string {
      return "C:\\remote\\sample.txt";
    },
    async stat(candidate: FsTarget) {
      if (candidate.targetKey !== target.targetKey) return undefined;
      return { version: FsVersion("remote-v1"), type: "file" as const, size: bytes.byteLength };
    },
    async readByteRange(_candidate: FsTarget, range: { offset: number; length: number }) {
      return bytes.slice(range.offset, range.offset + range.length);
    },
    async readBytes() {
      return bytes;
    },
  } as unknown as FileSystem;
  return { fs, target };
}

describe("ctx.fs CoreReadIo bridge", () => {
  it("local port produces the same served rows and content as the node:fs path", async () => {
    await withTempFile("parity.txt", "alpha\nbeta\ngamma\n", async ({ cwd }) => {
      const io = createLocalFileIO();
      const plain = buildReadTool({ io, sandbox });
      const bridged = buildReadTool({
        io,
        sandbox,
        coreIo: createCoreReadIo(io),
      });

      const before = (await plain.execute(
        { path: "parity.txt" },
        makeExec(cwd, "parity-plain"),
      )) as { text: string };
      const after = (await bridged.execute(
        { path: "parity.txt" },
        makeExec(cwd, "parity-bridged"),
      )) as { text: string };

      expect(after.text).toBe(before.text);
      expect(after.text).toContain("alpha");
    });
  });

  it("a fake ctx.fs target drives a served read through the tool", async () => {
    await withTempFile("local.txt", "unused\n", async ({ cwd }) => {
      const { fs } = makeRemoteFs("remote alpha\nremote beta\n");
      const tool = buildReadTool({
        io: unusedIo,
        sandbox,
        coreIo: createCtxFsCoreReadIo(fs),
      });

      const result = (await tool.execute({ path: "sample.txt" }, makeExec(cwd, "remote-read"))) as {
        text: string;
      };
      expect(result.text).toContain("remote alpha");
      expect(result.text).toContain("remote beta");
      expect(result.text).toMatch(new RegExp(`^[A-Za-z0-9]{${HASH_LEN}}│remote alpha$`, "m"));
    });
  });

  it("the detection branch streams through readRange instead of a whole-file read", async () => {
    await withTempFile("local.txt", "unused\n", async ({ cwd }) => {
      const { fs } = makeRemoteFs("range alpha\nrange beta\n");
      const base = createCtxFsCoreReadIo(fs);
      let wholeReads = 0;
      const io = {
        ...base,
        async readFile(): Promise<Uint8Array> {
          wholeReads += 1;
          throw new Error("whole-file read must not run for a clean decode");
        },
      };

      const prepared = await prepareFile("sample.txt", cwd, {
        io,
        render: "verbatim",
      });
      expect(prepared.kind).toBe("text");
      expect(wholeReads).toBe(0);
    });
  });

  it("identity-less stat skips ADR-0043 adoption but still hashes content", async () => {
    await withTempFile("local.txt", "local alpha\nlocal beta\n", async ({ cwd }) => {
      const { fs } = makeRemoteFs("remote alpha\nremote beta\n");
      const coreIo = createCtxFsCoreReadIo(fs);
      const localIo = createLocalFileIO();
      const store = await loadHashStore();

      const remote = await prepareFile("sample.txt", cwd, {
        io: coreIo,
        store,
        render: "served",
      });
      expect(remote.kind).toBe("text");
      if (remote.kind !== "text") throw new Error("expected text");
      expect(remote.statKey).toBeUndefined();
      expect(remote.statAdoption).toBeUndefined();
      expect(remote.fileHashes.length).toBeGreaterThan(0);

      const local = await prepareFile("local.txt", cwd, {
        io: createCoreReadIo(localIo),
        store,
        render: "served",
      });
      expect(local.kind).toBe("text");
      if (local.kind !== "text") throw new Error("expected text");
      expect(local.statKey).toBeDefined();
    });
  });

  it("edit refuses a remote-only target with a typed local error", async () => {
    await withTempFile("local.txt", "local\n", async ({ cwd }) => {
      const { fs } = makeRemoteFs("remote alpha\n");
      const deps: ToolDependencies = {
        io: createLocalFileIO(),
        sandbox,
        coreIo: createCtxFsCoreReadIo(fs),
      };
      const tool = buildEditTool(deps);

      await expect(
        tool.execute(
          {
            file: "sample.txt",
            edits: [{ anchor_from: "abcd", anchor_to: "abcd", text: "changed" }],
          },
          makeExec(cwd, "remote-edit"),
        ),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(DshToolError);
        expect((error as DshToolError).code).toBe("E_NOT_FOUND");
        return true;
      });
    });
  });

  it("undo refuses a remote-only target with a typed local error", async () => {
    await withTempFile("local.txt", "local\n", async ({ cwd }) => {
      const { fs } = makeRemoteFs("remote alpha\n");
      const tool = buildUndoTool({
        io: createLocalFileIO(),
        sandbox,
        coreIo: createCtxFsCoreReadIo(fs),
      });

      await expect(
        tool.execute({ path: "sample.txt" }, makeExec(cwd, "remote-undo")),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toBeInstanceOf(DshToolError);
        expect((error as DshToolError).code).toBe("E_NOT_FOUND");
        return true;
      });
    });
  });
});

afterEach(() => {
  shutdownHashStore();
});
