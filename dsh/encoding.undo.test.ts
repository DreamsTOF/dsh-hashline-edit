/**
 * Undo ↔ encoding acceptance tests (M2 cleanup): `undo_last_edit` must restore
 * the file's original bytes, not merely its text.
 *
 * The core undo path reads the file as UTF-8 and restores its snapshot as
 * UTF-8, so a legacy or UTF-16 file only round-trips when the host stages it as
 * UTF-8 before the core runs and re-encodes the restored text afterwards. These
 * tests drive the real dsh `read`, `edit` and `undo_last_edit` definitions over
 * a real `FileIO`, comparing on-disk BYTES against the pre-edit fixture.
 *
 * Absent state (a fresh session, or an explicit clear) must keep the core's
 * UTF-8 behavior: the host never guesses an encoding it did not record.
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

import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveTarget } from "../src/fs-write.js";
import { shutdownHashStore } from "../src/hash-store.js";
import { initHasher } from "../src/hashline/hash-identity.js";
import type { FileIO, SandboxController, ToolDependencies } from "./contracts.js";
import { clearEncodingState, encodingStateFor, versionOfStat } from "./encoding.js";
import { buildEditTool } from "./tools/edit.js";
import { buildReadTool } from "./tools/read.js";
import { buildUndoTool } from "./tools/undo.js";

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
const undoTool = buildUndoTool(deps);

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-encoding-undo-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

/** One run context shared by the read → edit → undo chain (the ledgers are session-scoped). */
function makeExec(cwd: string): ToolRunContext {
  sessionCounter += 1;
  const sessionKey = `encoding-undo-session-${sessionCounter}`;
  const session = { id: sessionKey, header: { cwd } };
  const agent = {
    id: sessionKey,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  return {
    callId: `call-encoding-undo-${sessionCounter}`,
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
): Promise<void> {
  await editTool.execute({ file, edits: [{ anchor_from: anchor, anchor_to: anchor, text }] }, exec);
}

async function undo(exec: ToolRunContext, path: string): Promise<void> {
  await undoTool.execute({ path }, exec);
}

/** Cut one served span out of `sourceFile` and insert it at `targetAnchor` of `targetFile`. */
async function cutSpan(
  exec: ToolRunContext,
  targetFile: string,
  targetAnchor: string,
  sourceFile: string,
  sourceAnchor: string,
): Promise<void> {
  await editTool.execute(
    {
      file: targetFile,
      edits: [
        {
          anchor_from: targetAnchor,
          anchor_to: targetAnchor,
          text_ref: {
            anchor_from: sourceAnchor,
            anchor_to: sourceAnchor,
            file: sourceFile,
            mode: "cut",
          },
        },
      ],
    },
    exec,
  );
}

function bytes(values: readonly number[]): Buffer {
  return Buffer.from(values);
}

const GBK_BEFORE = bytes([
  0x61, 0x6c, 0x70, 0x68, 0x61, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3, 0x0a,
]);
const GBK_AFTER = bytes([
  0x41, 0x4c, 0x50, 0x48, 0x41, 0x0a, 0x62, 0x65, 0x74, 0x61, 0x0a, 0xc4, 0xe3, 0xba, 0xc3, 0x0a,
]);
const GBK_CUT_SOURCE_BEFORE = bytes([
  0x6f, 0x6e, 0x65, 0x0a, 0xc4, 0xe3, 0xba, 0xc3, 0x0a, 0x74, 0x77, 0x6f, 0x0a,
]);
const GBK_CUT_SOURCE_AFTER = bytes([0x6f, 0x6e, 0x65, 0x0a, 0x74, 0x77, 0x6f, 0x0a]);
const GBK_CUT_TARGET_BEFORE = bytes([0x54, 0x31, 0x0a, 0x54, 0x32, 0x0a]);
const GBK_CUT_TARGET_AFTER = bytes([0xc4, 0xe3, 0xba, 0xc3, 0x0a, 0x54, 0x32, 0x0a]);

describe("undo preserves the recorded encoding", () => {
  it("restores the exact pre-edit GBK bytes after read → edit → undo", async () => {
    const dir = await tempDir();
    const path = join(dir, "gbk.txt");
    await writeFile(path, GBK_BEFORE);
    const exec = makeExec(dir);

    const rows = await readRows(exec, "gbk.txt", "gbk");
    await editLine(exec, "gbk.txt", rows[0]!.hash, "ALPHA");
    expect(Buffer.compare(await fsReadFile(path), GBK_AFTER)).toBe(0);

    await undo(exec, "gbk.txt");
    expect(Buffer.compare(await fsReadFile(path), GBK_BEFORE)).toBe(0);

    // WHY: the restored encoding is re-recorded against the post-undo version, so a
    // WHY: chained mutation can bridge again without a re-read first.
    const resolved = await resolveTarget(path);
    const stat = await fsStat(path);
    expect(
      encodingStateFor(resolved, versionOfStat({ size: stat.size, mtimeMs: stat.mtimeMs })),
    ).toMatchObject({ encoding: "gbk", hasBOM: false });
  });

  it("restores UTF-16LE with its BOM through undo", async () => {
    const dir = await tempDir();
    const path = join(dir, "utf16.txt");
    const before = Buffer.from("\uFEFFalpha\nbeta\n", "utf16le");
    await writeFile(path, before);
    const exec = makeExec(dir);

    const rows = await readRows(exec, "utf16.txt");
    await editLine(exec, "utf16.txt", rows[1]!.hash, "BETA");
    expect(
      Buffer.compare(await fsReadFile(path), Buffer.from("\uFEFFalpha\nBETA\n", "utf16le")),
    ).toBe(0);

    await undo(exec, "utf16.txt");
    expect(Buffer.compare(await fsReadFile(path), before)).toBe(0);
  });

  it("leaves a plain UTF-8 file byte-identical after undo", async () => {
    const dir = await tempDir();
    const path = join(dir, "plain.txt");
    await writeFile(path, "alpha\nbeta\n", "utf-8");
    const exec = makeExec(dir);

    const rows = await readRows(exec, "plain.txt");
    await editLine(exec, "plain.txt", rows[0]!.hash, "ALPHA");
    await undo(exec, "plain.txt");
    expect(await fsReadFile(path, "utf-8")).toBe("alpha\nbeta\n");
  });

  it("keeps the UTF-8 behavior when no state is recorded (no guessing)", async () => {
    const dir = await tempDir();
    const path = join(dir, "forgotten.txt");
    await writeFile(path, "alpha\nbeta\n", "utf-8");
    const exec = makeExec(dir);

    const rows = await readRows(exec, "forgotten.txt");
    await editLine(exec, "forgotten.txt", rows[0]!.hash, "ALPHA");
    clearEncodingState();
    await undo(exec, "forgotten.txt");
    expect(await fsReadFile(path, "utf-8")).toBe("alpha\nbeta\n");
  });

  it("refuses instead of guessing when a legacy file has no recorded state", async () => {
    const dir = await tempDir();
    const path = join(dir, "forgotten-gbk.txt");
    await writeFile(path, GBK_BEFORE);
    const exec = makeExec(dir);

    const rows = await readRows(exec, "forgotten-gbk.txt", "gbk");
    await editLine(exec, "forgotten-gbk.txt", rows[0]!.hash, "ALPHA");
    clearEncodingState();

    let caught: unknown;
    try {
      await undo(exec, "forgotten-gbk.txt");
    } catch (error) {
      caught = error;
    }
    // Without a recorded state the host cannot prove the code page, so the core's
    // own UTF-8 comparison refuses (E_UNDO_STALE) and the bytes stay untouched.
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("E_UNDO_STALE");
    expect(Buffer.compare(await fsReadFile(path), GBK_AFTER)).toBe(0);
  });

  it("restores both GBK members of a correlated cut byte-for-byte", async () => {
    const dir = await tempDir();
    const sourcePath = join(dir, "source.txt");
    const targetPath = join(dir, "target.txt");
    await writeFile(sourcePath, GBK_CUT_SOURCE_BEFORE);
    await writeFile(targetPath, GBK_CUT_TARGET_BEFORE);
    const exec = makeExec(dir);

    const target = await readRows(exec, "target.txt", "gbk");
    const source = await readRows(exec, "source.txt", "gbk");
    await cutSpan(exec, "target.txt", target[0]!.hash, "source.txt", source[1]!.hash);
    expect(Buffer.compare(await fsReadFile(sourcePath), GBK_CUT_SOURCE_AFTER)).toBe(0);
    expect(Buffer.compare(await fsReadFile(targetPath), GBK_CUT_TARGET_AFTER)).toBe(0);

    await undo(exec, "target.txt");
    expect(Buffer.compare(await fsReadFile(sourcePath), GBK_CUT_SOURCE_BEFORE)).toBe(0);
    expect(Buffer.compare(await fsReadFile(targetPath), GBK_CUT_TARGET_BEFORE)).toBe(0);
  });

  it("round-trips a UTF-16LE member reverted by a correlated undo", async () => {
    const dir = await tempDir();
    const sourcePath = join(dir, "source.txt");
    const targetPath = join(dir, "target.txt");
    const sourceBefore = Buffer.from("\uFEFFone\nbeta\ntwo\n", "utf16le");
    await writeFile(sourcePath, sourceBefore);
    await writeFile(targetPath, "T1\nT2\n", "utf-8");
    const exec = makeExec(dir);

    const target = await readRows(exec, "target.txt");
    const source = await readRows(exec, "source.txt");
    await cutSpan(exec, "target.txt", target[0]!.hash, "source.txt", source[1]!.hash);
    expect(await fsReadFile(targetPath, "utf-8")).toBe("beta\nT2\n");
    expect(
      Buffer.compare(await fsReadFile(sourcePath), Buffer.from("\uFEFFone\ntwo\n", "utf16le")),
    ).toBe(0);

    await undo(exec, "target.txt");
    expect(await fsReadFile(targetPath, "utf-8")).toBe("T1\nT2\n");
    expect(Buffer.compare(await fsReadFile(sourcePath), sourceBefore)).toBe(0);
  });

  it("keeps a member with no recorded state in UTF-8 (no guessing)", async () => {
    const dir = await tempDir();
    const sourcePath = join(dir, "source.txt");
    const targetPath = join(dir, "target.txt");
    await writeFile(sourcePath, "a\nb\nc\nd\n", "utf-8");
    await writeFile(targetPath, "1\n2\n3\n", "utf-8");
    const exec = makeExec(dir);

    const target = await readRows(exec, "target.txt");
    const source = await readRows(exec, "source.txt");
    await cutSpan(exec, "target.txt", target[0]!.hash, "source.txt", source[1]!.hash);
    clearEncodingState();

    await undo(exec, "target.txt");
    expect(await fsReadFile(targetPath, "utf-8")).toBe("1\n2\n3\n");
    expect(await fsReadFile(sourcePath, "utf-8")).toBe("a\nb\nc\nd\n");
  });
});
