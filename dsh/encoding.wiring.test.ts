/**
 * Encoding wiring acceptance tests (M2): the dsh `read` and `edit` tools must
 * share ONE encoding state, so a file is decoded once and re-encoded on save.
 *
 * Every byte-level assertion compares the on-disk bytes (not decoded text) with
 * the expected encoding, because that is the property the wiring exists for:
 * GBK stays GBK, a UTF-16LE BOM is preserved, a UTF-8 BOM round-trips, and a
 * legacy code page that cannot represent an edit degrades to UTF-8 with a
 * visible warning instead of corrupting the file silently.
 *
 * The tests drive the real dsh tool definitions over a real `FileIO` and the
 * worker-isolated served store, so the read -> edit handoff crosses the same
 * session key and path canonicalization the host uses.
 */
import {
  mkdtemp,
  readdir as fsReaddir,
  readFile as fsReadFile,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  PostToolDecision,
  PreToolDecision,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { shutdownHashStore } from "../src/hash-store.js";
import { initHasher } from "../src/hashline/hash-identity.js";
import type { FileIO, SandboxController, ToolDependencies } from "./contracts.js";
import { buildEditTool } from "./tools/edit.js";
import { buildReadTool } from "./tools/read.js";
import { createWriteHooks, defaultWriteHookDeps } from "./write-hook.js";

const HASH_ROW = /^([A-Za-z0-9]{4})│(.*)$/;

const roots: string[] = [];
const io: FileIO = {
  async read(path, signal) {
    signal?.throwIfAborted();
    return new Uint8Array(await fsReadFile(path));
  },
  async write(path, data, signal) {
    signal?.throwIfAborted();
    await writeFile(path, data);
  },
  async stat(path, signal) {
    signal?.throwIfAborted();
    try {
      const info = await fsStat(path);
      return {
        path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async readdir(path, signal) {
    signal?.throwIfAborted();
    return (await fsReaddir(path)).sort();
  },
};

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

const deps: ToolDependencies = { io, sandbox };
const readTool = buildReadTool(deps);
const editTool = buildEditTool(deps);

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-encoding-wiring-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

/** One dsh run context reused across a read and its follow-up edits (same session key). */
function makeExec(cwd: string): ToolRunContext {
  sessionCounter += 1;
  const sessionKey = `encoding-wiring-session-${sessionCounter}`;
  const session = { id: sessionKey, header: { cwd } };
  const agent = {
    id: sessionKey,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  return {
    callId: `call-encoding-wiring-${sessionCounter}`,
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
}

interface AnchorRow {
  hash: string;
  content: string;
}

/** The `HASH│content` rows of a read result, chrome left out. */
function anchorRows(text: string): AnchorRow[] {
  const rows: AnchorRow[] = [];
  for (const line of text.split("\n")) {
    const match = HASH_ROW.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      rows.push({ hash: match[1], content: match[2] });
    }
  }
  return rows;
}

interface Envelope {
  content: Array<{ type: string; text: string }>;
  details: { diff: string; [key: string]: unknown };
}

async function readRows(
  exec: ToolRunContext,
  path: string,
  encoding?: string,
): Promise<AnchorRow[]> {
  const result = (await readTool.execute(
    encoding === undefined ? { path } : { path, encoding },
    exec,
  )) as { text: string };
  return anchorRows(result.text);
}

async function editLine(
  exec: ToolRunContext,
  file: string,
  anchor: string,
  text: string,
): Promise<Envelope> {
  return (await editTool.execute(
    { file, edits: [{ anchor_from: anchor, anchor_to: anchor, text }] },
    exec,
  )) as Envelope;
}

function bytes(values: readonly number[]): Buffer {
  return Buffer.from(values);
}

describe("encoding wiring — byte-inverse saves", () => {
  it("leaves a GBK file GBK after an edit through the dsh tools (byte comparison)", async () => {
    const dir = await tempDir();
    const path = join(dir, "gbk.txt");
    // "alpha\nbeta\n你好\n" encoded as GBK, hard-coded so the assertion does not
    // depend on the codec that produced it.
    await writeFile(
      path,
      bytes([
        0x61, 0x6c, 0x70, 0x68, 0x61, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3,
        0x0a,
      ]),
    );
    const exec = makeExec(dir);

    const rows = await readRows(exec, "gbk.txt", "gbk");
    expect(rows.map((row) => row.content)).toEqual(["alpha", "beta", "你好"]);

    const applied = await editLine(exec, "gbk.txt", rows[0]!.hash, "ALPHA");
    expect(applied.details.diff).toContain("ALPHA");
    expect(
      Buffer.compare(
        await fsReadFile(path),
        bytes([
          0x41, 0x4c, 0x50, 0x48, 0x41, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3,
          0x0a,
        ]),
      ),
    ).toBe(0);

    // A chained edit proves the state was re-recorded after the first save.
    const fresh = /^\+([A-Za-z0-9]{4})│ALPHA$/m.exec(applied.details.diff)?.[1];
    expect(fresh).toBeDefined();
    await editLine(exec, "gbk.txt", fresh!, "ALPHA2");
    expect(
      Buffer.compare(
        await fsReadFile(path),
        bytes([
          0x41, 0x4c, 0x50, 0x48, 0x41, 0x32, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba,
          0xc3, 0x0a,
        ]),
      ),
    ).toBe(0);
  });

  it("keeps a UTF-16LE BOM file in UTF-16LE with its BOM after an edit", async () => {
    const dir = await tempDir();
    const path = join(dir, "utf16.txt");
    await writeFile(path, Buffer.from("\uFEFFalpha\nbeta\n", "utf16le"));
    const exec = makeExec(dir);

    // No encoding hint: the BOM is what governance detects.
    const rows = await readRows(exec, "utf16.txt");
    expect(rows.map((row) => row.content)).toEqual(["alpha", "beta"]);

    await editLine(exec, "utf16.txt", rows[1]!.hash, "BETA");
    expect(
      Buffer.compare(await fsReadFile(path), Buffer.from("\uFEFFalpha\nBETA\n", "utf16le")),
    ).toBe(0);
  });

  it("preserves a UTF-8 BOM byte-for-byte across an edit", async () => {
    const dir = await tempDir();
    const path = join(dir, "utf8bom.txt");
    const original = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("alpha\nbeta\n", "utf8"),
    ]);
    await writeFile(path, original);
    const exec = makeExec(dir);

    const rows = await readRows(exec, "utf8bom.txt");
    expect(rows.map((row) => row.content)).toEqual(["alpha", "beta"]);

    await editLine(exec, "utf8bom.txt", rows[0]!.hash, "ALPHA");
    const expected = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("ALPHA\nbeta\n", "utf8"),
    ]);
    expect(Buffer.compare(await fsReadFile(path), expected)).toBe(0);
  });
});

describe("encoding wiring — degradation and refusals", () => {
  it("degrades a lossy legacy edit to UTF-8 with a model-facing warning", async () => {
    const dir = await tempDir();
    const path = join(dir, "lossy.txt");
    await writeFile(
      path,
      bytes([
        0x61, 0x6c, 0x70, 0x68, 0x61, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3,
        0x0a,
      ]),
    );
    const exec = makeExec(dir);

    const rows = await readRows(exec, "lossy.txt", "gbk");
    // U+1F600 is not representable in GBK, so the save must stay UTF-8 and say so.
    const applied = await editLine(exec, "lossy.txt", rows[1]!.hash, "😀");
    const warning = applied.content.map((block) => block.text).join("\n");
    expect(warning).toContain("written as UTF-8");
    expect(warning).toContain("gbk");

    // No silent corruption: the bytes decode as UTF-8 to the intended text.
    expect((await fsReadFile(path)).toString("utf8")).toBe("alpha\n😀\n你好\n");
    // The next read sees the degraded encoding and serves it without a hint.
    const reread = await readRows(exec, "lossy.txt");
    expect(reread.map((row) => row.content)).toEqual(["alpha", "😀", "你好"]);
  });

  it("still refuses an unknown encoding with E_BAD_PAYLOAD", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "plain.txt"), "alpha\n", "utf-8");
    const exec = makeExec(dir);
    await expect(
      readTool.execute({ path: "plain.txt", encoding: "klingon" }, exec),
    ).rejects.toSatisfy(
      (error: unknown) =>
        (error as { code?: string }).code === "E_BAD_PAYLOAD" &&
        String((error as Error).message).includes("Unknown encoding: klingon"),
    );
  });

  it("leaves plain UTF-8 files byte-identical for a no-op encoding round-trip", async () => {
    const dir = await tempDir();
    const path = join(dir, "plain.txt");
    await writeFile(path, "alpha\nbeta\n", "utf-8");
    const exec = makeExec(dir);
    const rows = await readRows(exec, "plain.txt");
    await editLine(exec, "plain.txt", rows[0]!.hash, "ALPHA");
    expect(await fsReadFile(path, "utf-8")).toBe("ALPHA\nbeta\n");
  });
});

describe("encoding wiring — built-in write", () => {
  function writeExec(cwd: string, file: string, content: string): ToolExecution {
    return {
      ...makeExec(cwd),
      name: "write",
      arguments: { file_path: file, content },
    } as unknown as ToolExecution;
  }

  function okResult(): ToolExecutionResult {
    return {
      isError: false,
      value: null,
      content: [{ type: "text", text: "written" }],
    } as unknown as ToolExecutionResult;
  }

  function allow(): Promise<PreToolDecision> {
    return Promise.resolve({ kind: "allow" });
  }

  function accept(): Promise<PostToolDecision> {
    return Promise.resolve({ kind: "accept" });
  }

  it("re-encodes a built-in write back to the GBK the file was read in", async () => {
    const dir = await tempDir();
    const path = join(dir, "gbk.txt");
    await writeFile(
      path,
      bytes([
        0x61, 0x6c, 0x70, 0x68, 0x61, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3,
        0x0a,
      ]),
    );
    await readRows(makeExec(dir), "gbk.txt", "gbk");

    const hooks = createWriteHooks(defaultWriteHookDeps(() => {}, io));
    const exec = writeExec(dir, "gbk.txt", "gamma\n你好\n");
    // Capture runs BEFORE the built-in tool writes, so the recorded version still matches.
    expect((await hooks.preExecute(exec, allow)).kind).toBe("allow");
    await writeFile(path, "gamma\n你好\n", "utf-8");

    const decision = await hooks.postExecute(exec, okResult(), accept);
    expect(decision.kind).toBe("accept");
    // "gamma\n你好\n" as GBK, byte for byte.
    expect(
      Buffer.compare(
        await fsReadFile(path),
        bytes([0x67, 0x61, 0x6d, 0x6d, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3, 0x0a]),
      ),
    ).toBe(0);
    if (decision.kind !== "accept") throw new Error("expected accept");
    const appended = decision.content?.at(-1);
    expect(appended !== undefined && "text" in appended ? appended.text : "").toContain("gamma");
  });

  it("keeps a lossy built-in write in UTF-8 and warns instead of corrupting", async () => {
    const dir = await tempDir();
    const path = join(dir, "lossy-write.txt");
    await writeFile(
      path,
      bytes([0x61, 0x6c, 0x70, 0x68, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3, 0x0a]),
    );
    await readRows(makeExec(dir), "lossy-write.txt", "gbk");

    const hooks = createWriteHooks(defaultWriteHookDeps(() => {}, io));
    const exec = writeExec(dir, "lossy-write.txt", "😀\n");
    expect((await hooks.preExecute(exec, allow)).kind).toBe("allow");
    await writeFile(path, "😀\n", "utf-8");

    const decision = await hooks.postExecute(exec, okResult(), accept);
    if (decision.kind !== "accept") throw new Error("expected accept");
    const warning = (decision.content ?? [])
      .map((block) => ("text" in block ? block.text : ""))
      .join("\n");
    expect(warning).toContain("UTF-8");
    expect((await fsReadFile(path)).toString("utf8")).toBe("😀\n");
  });
});
