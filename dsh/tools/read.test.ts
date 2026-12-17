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

import type { FileIO, SandboxController, ToolDependencies } from "../contracts.js";
import { buildReadTool } from "./read.js";
import { buildEditTool } from "./edit.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { lineHashes } from "../../src/hashline/hash-identity.js";
import { apply } from "../../src/mutation-engine/pipeline.js";
import {
  assertReq,
  normReq,
  type NormalizedEditRequest,
} from "../../test/support/payload-contract.js";
import { getServed, loadLeases } from "../../src/served-session/index.js";
import { resolveTarget } from "../../src/fs-write.js";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
const HASH_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
);

/** Twelve addressable lines, matching the core's own window fixtures. */
const TWELVE = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";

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

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};
/** The dsh edit tool over the same store/session, for the follow-up-edit assertions. */
const editTool = buildEditTool({ io: {} as ToolDependencies["io"], sandbox });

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

/**
 * A dsh run context carrying the facts `resolveToolContext` resolves: the
 * session id (the served-anchor key), its header directory, the live
 * `workingDirectory` service, and the call signal.
 */
function makeExec(cwd: string): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `read-lane-session-${sessionCounter}`;
  const session = { header: { cwd } };
  const agent = {
    id: sessionKey,
    session,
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

it("overlaps different files and preserves both leases for concurrent same-file windows", async () => {
  const dir = await tempDir();
  await Promise.all(["a.txt", "b.txt"].map((file) => writeFile(join(dir, file), TWELVE)));
  const { exec, sessionKey } = makeExec(dir);
  const gate = Promise.withResolvers<void>();
  const active = new Set<string>();
  const reader = buildReadTool({
    ...deps,
    io: {
      ...io,
      async read(path, signal) {
        expect(active.has(path)).toBe(false);
        active.add(path);
        if (active.size === 2) gate.resolve();
        await gate.promise;
        try {
          return await io.read(path, signal);
        } finally {
          active.delete(path);
        }
      },
    },
  });
  expect(reader.isConcurrencySafe?.({ path: "a.txt" })).toBe(true);
  expect(reader.isConcurrencySafe?.({})).toBe(false);
  const results = await Promise.all(
    ["a.txt", "./a.txt", "b.txt"].map((path, i) =>
      reader.execute({ path, offset: i + 1, limit: 1 }, exec),
    ),
  );
  const anchors = results.slice(0, 2).map((r) => anchorRows((r as { text: string }).text)[0]!.hash);
  const store = await loadHashStore();
  const file = await resolveTarget(join(dir, "a.txt"));
  expect(
    loadLeases(store, sessionKey, file)
      .map((row) => row.anchor)
      .sort(),
  ).toEqual([...anchors].sort());
  await apply(
    req({
      file: "a.txt",
      edits: anchors.map((hash, i) => ({ anchor_from: hash, anchor_to: hash, text: "new" + i })),
    }),
    dir,
    { store, sessionKey },
  );
  expect(await fsReadFile(file, "utf8")).toMatch(/^new0\r?\nnew1\r?\n/);
});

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

describe("dsh read tool — around_anchor windows", () => {
  it("expands an anchor to its line ± radius and leases every served row", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "anchored.txt"), TWELVE, "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "anchored.txt"));

    // Serve line 5 alone so the widened window's other rows are new leases.
    const seed = (await tool.execute({ path: "anchored.txt", offset: 5, limit: 1 }, exec)) as {
      text: string;
    };
    const seedRows = anchorRows(seed.text);
    expect(seedRows.map((row) => row.content)).toEqual(["line 5"]);
    const anchor = seedRows[0]!.hash;

    const result = (await tool.execute(
      { path: "anchored.txt", windows: [{ around_anchor: anchor, radius: 2 }] },
      exec,
    )) as { text: string };
    const rows = anchorRows(result.text);
    expect(rows.map((row) => row.content)).toEqual([
      "line 3",
      "line 4",
      "line 5",
      "line 6",
      "line 7",
    ]);
    expect(rows.find((row) => row.content === "line 5")?.hash).toBe(anchor);

    expect(
      loadLeases(store, sessionKey, absolutePath)
        .map((lease) => lease.anchor)
        .sort(),
    ).toEqual(rows.map((row) => row.hash).sort());

    await editTool.execute(
      {
        file: "anchored.txt",
        edits: [{ anchor_from: rows[0]!.hash, anchor_to: rows[4]!.hash, text: "X" }],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "anchored.txt"), "utf-8")).toBe(
      "line 1\nline 2\nX\nline 8\nline 9\nline 10\nline 11\nline 12\n",
    );
  });

  it("lets one edit span two around_anchor windows", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "two-anchors.txt"), TWELVE, "utf-8");
    const { exec } = makeExec(dir);

    const seed = (await tool.execute(
      {
        path: "two-anchors.txt",
        windows: [
          { offset: 2, limit: 1 },
          { offset: 5, limit: 1 },
        ],
      },
      exec,
    )) as { text: string };
    const seedRows = anchorRows(seed.text);
    const [anchor2, anchor5] = seedRows.map((row) => row.hash);

    const result = (await tool.execute(
      {
        path: "two-anchors.txt",
        windows: [
          { around_anchor: anchor2!, radius: 1 },
          { around_anchor: anchor5!, radius: 1 },
        ],
      },
      exec,
    )) as { text: string };
    expect(result.text).toContain("[Lines 1-3 of 12 total]");
    expect(result.text).toContain("[Lines 4-6 of 12 total]");
    const rows = anchorRows(result.text);
    expect(rows.map((row) => row.content)).toEqual([
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "line 6",
    ]);

    await editTool.execute(
      {
        file: "two-anchors.txt",
        edits: [{ anchor_from: rows[0]!.hash, anchor_to: rows[5]!.hash, text: "X" }],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "two-anchors.txt"), "utf-8")).toBe(
      "X\nline 7\nline 8\nline 9\nline 10\nline 11\nline 12\n",
    );
  });

  it("serves a mixed anchor + offset request through one page", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "mixed.txt"), TWELVE, "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "mixed.txt"));

    const seed = (await tool.execute({ path: "mixed.txt", offset: 8, limit: 1 }, exec)) as {
      text: string;
    };
    const anchor8 = anchorRows(seed.text)[0]!.hash;

    const result = (await tool.execute(
      {
        path: "mixed.txt",
        windows: [
          { around_anchor: anchor8, radius: 1 },
          { offset: 11, limit: 2 },
        ],
      },
      exec,
    )) as { text: string };
    expect(result.text).toContain("[Lines 7-9 of 12 total]");
    expect(result.text).toContain("[Lines 11-12 of 12 total]");
    const rows = anchorRows(result.text);
    expect(rows.map((row) => row.content)).toEqual([
      "line 7",
      "line 8",
      "line 9",
      "line 11",
      "line 12",
    ]);
    expect(
      loadLeases(store, sessionKey, absolutePath)
        .map((lease) => lease.anchor)
        .sort(),
    ).toEqual(rows.map((row) => row.hash).sort());

    await editTool.execute(
      {
        file: "mixed.txt",
        edits: [{ anchor_from: rows[0]!.hash, anchor_to: rows[3]!.hash, text: "MID" }],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "mixed.txt"), "utf-8")).toBe(
      "line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nMID\nline 12\n",
    );
  });
});

describe("dsh read tool — verbatim mode", () => {
  it("renders plain text and writes no served state a following edit could use", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "plain.txt"), "alpha\nbeta\n", "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "plain.txt"));

    const result = (await tool.execute({ path: "plain.txt", mode: "verbatim" }, exec)) as {
      text: string;
    };
    expect(result.text).toBe("alpha\nbeta");
    expect(anchorRows(result.text)).toEqual([]);
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual([]);
    expect(getServed(store, sessionKey, absolutePath)).toEqual([]);
    const snapshots = store.db
      .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
      .all(absolutePath);
    expect(snapshots).toEqual([]);

    // The file's own content-addressed anchors are valid strings, but this
    // session holds no lease for them: verbatim served nothing.
    const anchors = await lineHashes("alpha\nbeta\n", absolutePath);
    expect(anchors).toHaveLength(2);
    let failure: unknown;
    try {
      await editTool.execute(
        {
          file: "plain.txt",
          edits: [{ anchor_from: anchors[0]!, anchor_to: anchors[0]!, text: "ALPHA" }],
        },
        exec,
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeDefined();
    // WHY: the measured core refusal here is E_UNKNOWN_ANCHOR (its never-served
    // WHY: class); the family assertion tolerates the error-surface vocabulary moving
    // WHY: without weakening the property: an edit over verbatim-only lines rejects.
    expect(["E_UNKNOWN_ANCHOR", "E_UNSERVED_RANGE", "E_STALE_RANGE"]).toContain(codeOf(failure));
    expect(String((failure as Error).message)).toMatch(/^\[MODEL\] \[E_/);
    expect(await fsReadFile(join(dir, "plain.txt"), "utf-8")).toBe("alpha\nbeta\n");
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual([]);
  });

  it("leaves an already-served file's leases and snapshots byte-identical", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "reserved.txt"), TWELVE, "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "reserved.txt"));

    const served = (await tool.execute({ path: "reserved.txt" }, exec)) as { text: string };
    const anchor3 = anchorRows(served.text)[2]!.hash;
    const leasesBefore = loadLeases(store, sessionKey, absolutePath);
    const snapshotsBefore = store.db
      .prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?")
      .all(absolutePath);
    expect(leasesBefore.length).toBeGreaterThan(0);
    expect(snapshotsBefore.length).toBeGreaterThan(0);

    const verbatim = (await tool.execute({ path: "reserved.txt", mode: "verbatim" }, exec)) as {
      text: string;
    };
    expect(verbatim.text).toBe(TWELVE.trimEnd());
    expect(anchorRows(verbatim.text)).toEqual([]);
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual(leasesBefore);
    expect(
      store.db.prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?").all(absolutePath),
    ).toEqual(snapshotsBefore);

    // WHY: an anchor window still RESOLVES against the served lineage under
    // WHY: verbatim (spec §4.3 has no mode gate); only the rendering changes and
    // WHY: no new lease is granted for the plain rows.
    const anchored = (await tool.execute(
      { path: "reserved.txt", mode: "verbatim", windows: [{ around_anchor: anchor3, radius: 1 }] },
      exec,
    )) as { text: string };
    expect(anchored.text).toBe("line 2\nline 3\nline 4");
    expect(loadLeases(store, sessionKey, absolutePath)).toEqual(leasesBefore);
    expect(
      store.db.prepare("SELECT snapshot_id FROM file_snapshots WHERE path = ?").all(absolutePath),
    ).toEqual(snapshotsBefore);
  });
});

describe("dsh read tool — UTF-8 only", () => {
  it("reads a UTF-8 file with and without a BOM, never serving the BOM as text", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "plain.txt"), "alpha\nbeta\n", "utf-8");
    await writeFile(join(dir, "bom.txt"), Buffer.from("\uFEFFalpha\nbeta\n", "utf-8"));
    const { exec } = makeExec(dir);

    const plain = (await tool.execute({ path: "plain.txt" }, exec)) as { text: string };
    const bom = (await tool.execute({ path: "bom.txt" }, exec)) as { text: string };
    expect(anchorRows(plain.text).map((row) => row.content)).toEqual(["alpha", "beta"]);
    // WHY: the BOM is stripped at admission, so it is never part of a line's anchor text.
    expect(anchorRows(bom.text).map((row) => row.content)).toEqual(["alpha", "beta"]);
    for (const row of anchorRows(bom.text)) expect(row.content.startsWith("\uFEFF")).toBe(false);
  });

  it("refuses GBK bytes with the path and the ask-the-user instruction", async () => {
    const dir = await tempDir();
    // GBK bytes for "你好\n": not valid UTF-8, so this host must refuse rather than guess.
    await writeFile(join(dir, "gbk.txt"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "gbk.txt" }, exec)).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_UNSUPPORTED_FILE" &&
        String((error as Error).message).includes("gbk.txt") &&
        String((error as Error).message).includes("ask the user how to handle this file"),
    );
  });

  it("refuses a UTF-16LE file whose bytes are not valid UTF-8", async () => {
    const dir = await tempDir();
    // "é\n" as BOM-less UTF-16LE: E9 00 0A 00 — 0xE9 starts a three-byte UTF-8
    // sequence, so a strict UTF-8 decode of the file must fail.
    const utf16 = Buffer.from("é\n", "utf16le");
    expect(utf16.equals(Buffer.from([0xe9, 0x00, 0x0a, 0x00]))).toBe(true);
    await writeFile(join(dir, "utf16.txt"), utf16);
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "utf16.txt" }, exec)).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_UNSUPPORTED_FILE" &&
        String((error as Error).message).includes("utf16.txt") &&
        String((error as Error).message).includes("ask the user how to handle this file"),
    );
  });

  it("refuses latin-1 bytes that are not valid UTF-8", async () => {
    const dir = await tempDir();
    // "café\n" as latin-1: the 0xE9 byte alone is an incomplete UTF-8 sequence.
    await writeFile(join(dir, "latin1.txt"), Buffer.from("café\n", "latin1"));
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "latin1.txt" }, exec)).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_UNSUPPORTED_FILE" &&
        String((error as Error).message).includes("latin1.txt"),
    );
  });

  it("names a BOM-carrying UTF-16LE file by its encoding, not as an unknown binary", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "bom16.txt"), Buffer.from("\uFEFFalpha\nbeta\n", "utf16le"));
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "bom16.txt" }, exec)).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_UNSUPPORTED_FILE" &&
        String((error as Error).message).includes("UTF-16LE encoded text"),
    );
  });

  it("keeps a UTF-8 BOM byte-for-byte through read -> edit", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "bom.txt"), Buffer.from("\uFEFFalpha\nbeta\n", "utf-8"));
    const { exec } = makeExec(dir);

    const served = (await tool.execute({ path: "bom.txt" }, exec)) as { text: string };
    const rows = anchorRows(served.text);
    expect(rows.map((row) => row.content)).toEqual(["alpha", "beta"]);
    await editTool.execute(
      {
        file: "bom.txt",
        edits: [{ anchor_from: rows[1]!.hash, anchor_to: rows[1]!.hash, text: "BETA" }],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "bom.txt"))).toEqual(
      Buffer.from("\uFEFFalpha\nBETA\n", "utf-8"),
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
