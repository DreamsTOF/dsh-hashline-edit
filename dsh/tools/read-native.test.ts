/**
 * Native-format read acceptance tests: `outputFormat: "native"`.
 *
 * Every case drives the real `buildReadTool` definition the way the dsh registry does, so it
 * crosses admission, strict UTF-8 decode, the native renderer and the observation publication.
 * `test/support/isolate-store.ts` (vitest setupFiles) keeps the store under the worker's temp root.
 *
 * @module dsh-hashline-edit/dsh/tools/read-native.test
 */
import {
  mkdtemp,
  readFile as fsReadFile,
  readdir as fsReaddir,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

import type {
  FileIO,
  FsObservationChannel,
  SandboxController,
  ToolDependencies,
} from "../contracts.js";
import { buildReadTool } from "./read.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { getServed, loadLeases } from "../../src/served-session/index.js";
import { resolveTarget } from "../../src/fs-write.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";

const roots: string[] = [];
const io: FileIO = {
  async read(path, signal) {
    signal?.throwIfAborted();
    return new Uint8Array(await fsReadFile(path));
  },
  async write(path, data, signal) {
    signal?.throwIfAborted();
    await writeFile(path, data as Uint8Array | string);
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

const published: string[] = [];
const observations: FsObservationChannel = {
  async publish(absolutePath) {
    published.push(absolutePath);
  },
  async announceWrite() {},
};

const deps: ToolDependencies = {
  io,
  sandbox: {} as unknown as SandboxController,
  observations,
};
const nativeTool = buildReadTool(deps, { outputFormat: "native" });
const anchoredTool = buildReadTool(deps);

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-native-read-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

function makeExec(cwd: string): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `native-read-session-${sessionCounter}`;
  const agent = {
    id: sessionKey,
    session: { header: { cwd } },
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  const exec = {
    callId: "call-read",
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
  return { exec, sessionKey };
}

function envelope(path: string, body: string): string {
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n</content>`;
}

function anchorRows(text: string): string[] {
  const row = new RegExp(`^[A-Za-z0-9]{${HASH_LEN}}│`, "u");
  return text.split("\n").filter((line) => row.test(line));
}

describe("dsh read tool — native output format", () => {
  it("returns the native page for a whole-file read and writes no served state", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "sample.txt"));
    const store = await loadHashStore();
    published.length = 0;

    const value = (await nativeTool.execute({ path: "sample.txt" }, exec)) as {
      text: string;
      page?: {
        offset: number;
        totalLines: number;
        shownRange?: { startLine: number; endLine: number };
        nextOffset?: number;
        truncatedBy?: string;
        complete: boolean;
      };
      presentation?: {
        path: string;
        offset: number;
        lines: { number: number; text: string }[];
        totalLines: number;
      };
    };

    expect(value.text).toBe(
      envelope(absolutePath, "1: alpha\n2: beta\n3: gamma\n\n(End of file - total 3 lines)"),
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 3,
      shownRange: { startLine: 1, endLine: 3 },
      complete: true,
    });
    expect(value.presentation).toEqual({
      path: "sample.txt",
      offset: 1,
      lines: [
        { number: 1, text: "alpha" },
        { number: 2, text: "beta" },
        { number: 3, text: "gamma" },
      ],
      totalLines: 3,
    });
    expect(anchorRows(value.text)).toEqual([]);
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual([]);
    expect(getServed(store, sessionKey, absolutePath)).toEqual([]);
    expect(
      store.db.prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?").all(absolutePath),
    ).toEqual([]);
    expect(published).toEqual([absolutePath]);
  });

  it("reads an explicit window with the native continuation footer", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "five.txt"), "one\ntwo\nthree\nfour\nfive\n", "utf-8");
    const { exec } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "five.txt"));

    const value = (await nativeTool.execute({ path: "five.txt", offset: 2, limit: 2 }, exec)) as {
      text: string;
      page?: {
        offset: number;
        totalLines: number;
        shownRange?: { startLine: number; endLine: number };
        nextOffset?: number;
        complete: boolean;
      };
    };

    expect(value.text).toBe(
      envelope(
        absolutePath,
        "2: two\n3: three\n\n(Showing lines 2-3 of 5. Use offset=4 to continue.)",
      ),
    );
    expect(value.page).toEqual({
      offset: 2,
      totalLines: 5,
      shownRange: { startLine: 2, endLine: 3 },
      nextOffset: 4,
      complete: true,
    });
  });

  it("truncates a line at 2000 characters with the host's suffix", async () => {
    const dir = await tempDir();
    const long = "x".repeat(2_500);
    await writeFile(join(dir, "long.txt"), `${long}\n`, "utf-8");
    const { exec } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "long.txt"));

    const value = (await nativeTool.execute({ path: "long.txt" }, exec)) as { text: string };
    expect(value.text).toBe(
      envelope(
        absolutePath,
        `1: ${"x".repeat(2_000)}... (line truncated to 2000 chars)\n\n(End of file - total 1 lines)`,
      ),
    );
  });

  it("caps the numbered lines at 50 KB", async () => {
    const dir = await tempDir();
    const line = "0123456789".repeat(10);
    await writeFile(join(dir, "big.txt"), `${line}\n`.repeat(1_000), "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute({ path: "big.txt" }, exec)) as {
      text: string;
      page?: {
        offset: number;
        totalLines: number;
        shownRange?: { startLine: number; endLine: number };
        nextOffset?: number;
        truncatedBy?: string;
        complete: boolean;
      };
    };

    expect(value.text).toContain(
      "(Output capped. Showing lines 1-506. Use offset=507 to continue.)",
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 1_000,
      shownRange: { startLine: 1, endLine: 506 },
      nextOffset: 507,
      truncatedBy: "bytes",
      complete: false,
    });
  });

  it("caps a whole-file read at 2000 lines", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), "row\n".repeat(2_500), "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute({ path: "many.txt" }, exec)) as {
      text: string;
      page?: {
        offset: number;
        totalLines: number;
        shownRange?: { startLine: number; endLine: number };
        nextOffset?: number;
        truncatedBy?: string;
        complete: boolean;
      };
    };

    expect(value.text).toContain("(Showing lines 1-2000 of 2500. Use offset=2001 to continue.)");
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2_500,
      shownRange: { startLine: 1, endLine: 2_000 },
      nextOffset: 2_001,
      truncatedBy: "lines",
      complete: false,
    });
  });

  it("renders an empty file as a zero-line native page", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "empty.txt"), "", "utf-8");
    const { exec } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "empty.txt"));

    const value = (await nativeTool.execute({ path: "empty.txt" }, exec)) as {
      text: string;
      page?: unknown;
      presentation?: unknown;
    };

    expect(value.text).toBe(envelope(absolutePath, "(End of file - total 0 lines)"));
    expect(value.page).toEqual({ offset: 1, totalLines: 0, complete: true });
    expect(value.presentation).toEqual({ path: "empty.txt", offset: 1, lines: [], totalLines: 0 });
  });

  it("renders each window as its own native page", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "five.txt"), "a\nb\nc\nd\ne\n", "utf-8");
    const { exec } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "five.txt"));

    const value = (await nativeTool.execute(
      {
        path: "five.txt",
        windows: [
          { offset: 1, limit: 2 },
          { offset: 4, limit: 2 },
        ],
      },
      exec,
    )) as { text: string; page?: { offset: number; totalLines: number; complete: boolean } };

    expect(value.text).toBe(
      [
        envelope(absolutePath, "1: a\n2: b\n\n(Showing lines 1-2 of 5. Use offset=3 to continue.)"),
        envelope(absolutePath, "4: d\n5: e\n\n(End of file - total 5 lines)"),
      ].join("\n\n"),
    );
    expect(value.page).toEqual({ offset: 1, totalLines: 5, complete: true });
  });

  it("marks a window the shared budget left unshown", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), "row\n".repeat(2_500), "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute(
      {
        path: "many.txt",
        windows: [
          { offset: 1, limit: 2_000 },
          { offset: 2_001, limit: 10 },
        ],
      },
      exec,
    )) as {
      text: string;
      page?: { offset: number; totalLines: number; truncatedBy?: string; complete: boolean };
    };

    expect(value.text).toContain(
      "[Read budget exhausted; this window is not shown. Re-read it on its own.]",
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2_500,
      truncatedBy: "lines",
      complete: false,
    });
  });

  it("keeps verbatim plain and unanchored in native format", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "plain.txt"), "alpha\nbeta\n", "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "plain.txt"));
    const store = await loadHashStore();

    const value = (await nativeTool.execute({ path: "plain.txt", mode: "verbatim" }, exec)) as {
      text: string;
    };
    expect(value.text).toBe("alpha\nbeta");
    expect(anchorRows(value.text)).toEqual([]);
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual([]);
  });

  it("falls a folded read open to the native page with one note", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\n", "utf-8");
    const { exec } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "small.txt"));

    const value = (await nativeTool.execute({ path: "small.txt", mode: "folded" }, exec)) as {
      text: string;
      page?: unknown;
    };

    expect(
      value.text.startsWith(
        "[Folded view unavailable: the output format is native (no anchors). Showing the native read page instead.]\n\n",
      ),
    ).toBe(true);
    expect(value.text).toContain(`<path>${absolutePath}</path>`);
    expect("page" in value).toBe(false);
  });

  it("resolves an around_anchor window against this session's served lineage", async () => {
    const dir = await tempDir();
    await writeFile(
      join(dir, "twelve.txt"),
      Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
      "utf-8",
    );
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "twelve.txt"));
    const store = await loadHashStore();

    const served = (await anchoredTool.execute({ path: "twelve.txt" }, exec)) as { text: string };
    const anchor = anchorRows(served.text)[2]!.slice(0, HASH_LEN);
    const leasesBefore = loadLeases(store, sessionKey, absolutePath);

    const value = (await nativeTool.execute(
      { path: "twelve.txt", windows: [{ around_anchor: anchor, radius: 1 }] },
      exec,
    )) as { text: string };

    expect(value.text).toContain("2: line 2");
    expect(value.text).toContain("3: line 3");
    expect(value.text).toContain("4: line 4");
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual(leasesBefore);
  });

  it("omits an unknown anchor window with the shared warning", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\n", "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute(
      { path: "small.txt", windows: [{ around_anchor: "z".repeat(HASH_LEN), radius: 1 }] },
      exec,
    )) as { text: string };
    expect(value.text).toBe(
      `[Window warning: Anchor '${"z".repeat(HASH_LEN)}' not found; window omitted]`,
    );
  });

  it("reports an out-of-range window without a read card", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute({ path: "small.txt", offset: 99 }, exec)) as {
      text: string;
      page?: { offset: number; totalLines: number; complete: boolean };
      presentation?: unknown;
    };

    expect(value.text).toBe(
      "Offset 99 is beyond end of file (3 lines total). Use offset=1 to read from the start, or offset=3 to read the last line.",
    );
    expect(value.page).toEqual({ offset: 99, totalLines: 3, complete: true });
    expect(value.presentation).toBeUndefined();
  });

  it("omits the read card for an out-of-range offset on an empty file", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "empty.txt"), "", "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute({ path: "empty.txt", offset: 2 }, exec)) as {
      text: string;
      presentation?: unknown;
    };

    expect(value.text).toBe(
      "Offset 2 is beyond end of file (0 lines total). The file is empty. Use edit to insert content.",
    );
    expect(value.presentation).toBeUndefined();
  });

  it("omits the read card when every window of an empty-file page is out of range", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "empty.txt"), "", "utf-8");
    const { exec } = makeExec(dir);

    const value = (await nativeTool.execute(
      {
        path: "empty.txt",
        windows: [
          { offset: 2, limit: 5 },
          { offset: 3, limit: 5 },
        ],
      },
      exec,
    )) as { presentation?: unknown };

    expect(value.presentation).toBeUndefined();
  });

  it("describes itself and its mode parameter as native", () => {
    expect(nativeTool.description).toContain("native line-numbered page");
    expect(nativeTool.description).not.toContain("hash-anchored served rows");
    const mode = (
      nativeTool.parameters as unknown as { properties: Record<string, { description?: string }> }
    ).properties.mode;
    expect(mode?.description ?? "").toContain("native line-numbered page");
    expect(anchoredTool.description).toContain("hash-anchored served rows");
  });

  it("refuses a non-UTF-8 target with the standard refusal", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "gbk.txt"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const { exec } = makeExec(dir);
    await expect(nativeTool.execute({ path: "gbk.txt" }, exec)).rejects.toThrow(
      /E_UNSUPPORTED_FILE/u,
    );
  });
});
