/**
 * The dsh `read` tool's lane acceptance tests.
 *
 * Every case drives the tool definition the way the dsh registry does:
 * `execute(args, exec)` with a real session id and working directory, so the
 * test crosses the same context resolution and served recording the host uses.
 * Temp dirs keep files and the store isolated; `test/support/isolate-store.ts`
 * (vitest `setupFiles`) keeps the store under the worker's own temp root.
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
import { afterAll, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { FileIO, ToolDependencies } from "../contracts.js";
import { buildReadTool } from "./read.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { apply } from "../../src/mutation-engine/pipeline.js";
import { assertReq, normReq, type NormalizedEditRequest } from "../../src/payload-contract.js";
import { loadLeases } from "../../src/served-session/index.js";
import { resolveTarget } from "../../src/fs-write.js";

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
const deps: ToolDependencies = {
  io,
  sandbox: {} as unknown as ToolDependencies["sandbox"],
};
const tool = buildReadTool(deps);

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A fresh per-test directory (files) on top of the worker-isolated store. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-read-lane-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

/** A dsh run context carrying just the facts the tool resolves (session + signal). */
function makeExec(cwd: string): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `read-lane-session-${sessionCounter}`;
  const exec = {
    agent: { session: { id: sessionKey, header: { cwd } } },
    signal: new AbortController().signal,
  } as unknown as ToolRunContext;
  return { exec, sessionKey };
}

/** The `HASH│content` rows of a result, with chrome (section headers) left out. */
function anchorRows(text: string): Array<{ hash: string; content: string }> {
  const rows: Array<{ hash: string; content: string }> = [];
  for (const line of text.split("\n")) {
    const match = HASH_ROW.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      rows.push({ hash: match[1], content: match[2] });
    }
  }
  return rows;
}

function req(input: unknown): NormalizedEditRequest {
  const normalized = normReq(input);
  assertReq(normalized);
  return normalized;
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

describe("dsh read tool — rows and pages", () => {
  it("renders one HASH│content row per line", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute({ path: "sample.txt" }, exec)) as { text: string };

    const rows = anchorRows(result.text);
    expect(rows.map((row) => row.content)).toEqual(["alpha", "beta", "gamma"]);
    expect(new Set(rows.map((row) => row.hash)).size).toBe(3);
    expect(result.text).not.toContain("│sample.txt");
  });

  it("selects a page from offset and limit", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "one\ntwo\nthree\nfour\nfive\n", "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute({ path: "sample.txt", offset: 2, limit: 2 }, exec)) as {
      text: string;
    };

    expect(anchorRows(result.text).map((row) => row.content)).toEqual(["two", "three"]);
  });

  it("serves several disjoint windows in one call", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "windows.txt"), "aa\nbb\ncc\ndd\nee\n", "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute(
      {
        path: "windows.txt",
        windows: [
          { offset: 1, limit: 1 },
          { offset: 5, limit: 1 },
        ],
      },
      exec,
    )) as { text: string };

    expect(result.text).toContain("[Lines 1-1 of 5 total]");
    expect(result.text).toContain("[Lines 5-5 of 5 total]");
    expect(anchorRows(result.text).map((row) => row.content)).toEqual(["aa", "ee"]);
  });
});

describe("dsh read tool — encoding override", () => {
  it("reopens a UTF-16LE file only when the encoding is named", async () => {
    const dir = await tempDir();
    // WHY utf16le rather than a legacy codec: Node can encode this one without a
    // new dependency, and the loader itself classifies the BOM as binary.
    await writeFile(join(dir, "utf16.txt"), Buffer.from("\uFEFFalpha\nbeta\n", "utf16le"));
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "utf16.txt" }, exec)).rejects.toSatisfy(
      (error: unknown) => codeOf(error) === "E_UNSUPPORTED_FILE",
    );

    const decoded = (await tool.execute({ path: "utf16.txt", encoding: "UTF-16LE" }, exec)) as {
      text: string;
    };
    expect(anchorRows(decoded.text).map((row) => row.content)).toEqual(["alpha", "beta"]);
  });

  it("refuses an unknown encoding with the payload vocabulary", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "plain.txt"), "alpha\n", "utf-8");
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "plain.txt", encoding: "klingon" }, exec)).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_BAD_PAYLOAD" &&
        String((error as Error).message).includes("Unknown encoding: klingon"),
    );
  });
});

describe("dsh read tool — refusals", () => {
  it("refuses a file above the served line budget with E_LARGE_FILE", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "huge.txt"), "line\n".repeat(200_001), "utf-8");
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "huge.txt", limit: 1 }, exec)).rejects.toSatisfy(
      (error: unknown) => codeOf(error) === "E_LARGE_FILE",
    );
  });
});

describe("dsh read tool — served rows", () => {
  it("records every returned row as a lease a follow-up edit resolves", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "served.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "served.txt"));

    const result = (await tool.execute({ path: "served.txt" }, exec)) as { text: string };
    const rows = anchorRows(result.text);
    expect(rows).toHaveLength(3);

    const leases = loadLeases(store, sessionKey, absolutePath);
    expect(leases.map((lease) => lease.anchor).sort()).toEqual(rows.map((row) => row.hash).sort());
    expect(leases.every((lease) => lease.retired_at === null)).toBe(true);

    const applied = await apply(
      req({
        file: "served.txt",
        edits: [
          {
            anchor_from: rows[1]!.hash,
            anchor_to: rows[1]!.hash,
            text: "BETA",
          },
        ],
      }),
      dir,
      { store, sessionKey },
    );
    expect(applied.raw.appliedCount).toBe(1);
    expect(await fsReadFile(join(dir, "served.txt"), "utf-8")).toBe("alpha\nBETA\ngamma\n");
  });

  it("leases rows from every window of a multi-window read", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "multi.txt"), "aa\nbb\ncc\ndd\nee\n", "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "multi.txt"));

    const result = (await tool.execute(
      {
        path: "multi.txt",
        windows: [
          { offset: 1, limit: 1 },
          { offset: 5, limit: 1 },
        ],
      },
      exec,
    )) as { text: string };
    const rows = anchorRows(result.text);
    expect(rows).toHaveLength(2);

    expect(
      loadLeases(store, sessionKey, absolutePath)
        .map((lease) => lease.anchor)
        .sort(),
    ).toEqual(rows.map((row) => row.hash).sort());

    const applied = await apply(
      req({
        file: "multi.txt",
        edits: [{ anchor_from: rows[1]!.hash, anchor_to: rows[1]!.hash, text: "EE" }],
      }),
      dir,
      { store, sessionKey },
    );
    expect(applied.raw.appliedCount).toBe(1);
    expect(await fsReadFile(join(dir, "multi.txt"), "utf-8")).toBe("aa\nbb\ncc\ndd\nEE\n");
  });
});
