/**
 * The pwsh shell-view seam's acceptance tests.
 *
 * Each case drives the pure pipeline against real temp files: parse the
 * whitelisted command, align its captured stdout to the decoded file, then serve
 * the aligned lines through the read tool's seam. The negative cases pin the
 * pass-through contract: an ambiguous duplicate, an unmodelled pipe or a
 * redirection must never produce guessed anchors.
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store under
 * the worker's own temp root.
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

import type { FileIO, ToolDependencies } from "./contracts.js";
import { align, parse, plan } from "./shell-view.js";
import { loadHashStore, shutdownHashStore } from "../src/hash-store.js";
import { loadLeases } from "../src/served-session/index.js";
import { resolveTarget } from "../src/fs-write.js";

import { HASH_LEN } from "../src/hashline/alphabet.js";
/** Hard-coded GBK bytes for `GBK_TEXT`, so the UTF-8-only passthrough needs no codec. */
const GBK_TEXT = "你好，世界\n第二行\n";
const GBK_BYTES = new Uint8Array([
  0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0,
  0xd0, 0x0a,
]);

const HASH_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
);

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

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A fresh per-test directory on top of the worker-isolated store. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-shell-view-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

function nextSessionKey(): string {
  sessionCounter += 1;
  return `shell-view-session-${sessionCounter}`;
}

function runPlan(
  command: string,
  stdoutLines: readonly string[],
  cwd: string,
  sessionKey = nextSessionKey(),
) {
  return plan(deps, { command, stdoutLines, cwd, sessionKey, signal: undefined });
}

/** The text after the `HASH│` prefix. */
function rowTexts(rows: readonly string[]): string[] {
  return rows.map((row) => row.replace(HASH_ROW, "$2"));
}

/** The anchors of `HASH│content` rows, in order. */
function rowHashes(rows: readonly string[]): string[] {
  return rows.map((row) => row.replace(HASH_ROW, "$1"));
}

describe("dsh shell view — parse", () => {
  it("admits the whitelisted file views", () => {
    expect(parse("Get-Content sample.txt")).toEqual({ kind: "full", path: "sample.txt" });
    expect(parse("Get-Content -Path 'sample.txt'")).toEqual({ kind: "full", path: "sample.txt" });
    expect(parse("type sample.txt")).toEqual({ kind: "full", path: "sample.txt" });
    expect(parse("cat .\\sample.txt")).toEqual({ kind: "full", path: ".\\sample.txt" });
    expect(parse("Get-Content sample.txt | Select-Object -First 3")).toEqual({
      kind: "first",
      path: "sample.txt",
      count: 3,
    });
    expect(parse("Get-Content sample.txt | Select-Object -Skip 2")).toEqual({
      kind: "skip",
      path: "sample.txt",
      count: 2,
    });
    expect(parse("Get-Content sample.txt | Select-Object -Skip 84 -First 16")).toEqual({
      kind: "window",
      path: "sample.txt",
      skip: 84,
      count: 16,
    });
    expect(parse("Get-Content sample.txt | Select-Object -First 16 -Skip 84")).toEqual({
      kind: "window",
      path: "sample.txt",
      skip: 84,
      count: 16,
    });
    expect(parse("Select-String -Pattern beta -Path sample.txt")).toEqual({
      kind: "search",
      path: "sample.txt",
    });
    expect(parse("Select-String beta sample.txt")).toEqual({ kind: "search", path: "sample.txt" });
    expect(parse("rg beta sample.txt")).toEqual({ kind: "search", path: "sample.txt" });
    expect(parse("rg -i -n beta sample.txt")).toEqual({ kind: "search", path: "sample.txt" });
    expect(parse("grep -n beta sample.txt")).toEqual({ kind: "search", path: "sample.txt" });
    expect(parse("grep -inF beta sample.txt")).toEqual({ kind: "search", path: "sample.txt" });
    expect(parse("grep --line-number beta sample.txt")).toEqual({
      kind: "search",
      path: "sample.txt",
    });
    expect(parse("grep -n -- beta sample.txt")).toEqual({ kind: "search", path: "sample.txt" });
    // No line numbers: the rows are aligned by content alone, which is still exact when unique.
    expect(parse("grep beta sample.txt")).toEqual({ kind: "bare", path: "sample.txt" });
    expect(parse("head -n 3 sample.txt")).toEqual({ kind: "first", path: "sample.txt", count: 3 });
    expect(parse("head -3 sample.txt")).toEqual({ kind: "first", path: "sample.txt", count: 3 });
    expect(parse("tail sample.txt")).toEqual({ kind: "last", path: "sample.txt", count: 10 });
    expect(parse("tail --lines=2 sample.txt")).toEqual({
      kind: "last",
      path: "sample.txt",
      count: 2,
    });
  });

  it("refuses anything whose output is not one file's lines", () => {
    expect(parse("Get-Content sample.txt | Where-Object { $_ }")).toBeUndefined();
    expect(
      parse("Get-Content sample.txt | Select-Object -First 3 | Out-File out.txt"),
    ).toBeUndefined();
    expect(parse("Get-Content sample.txt > out.txt")).toBeUndefined();
    expect(parse("Get-Content *.txt")).toBeUndefined();
    expect(parse("Get-Content -Raw sample.txt")).toBeUndefined();
    expect(parse("Get-ChildItem sample.txt")).toBeUndefined();
    expect(parse("Select-String beta")).toBeUndefined();
    expect(parse("rg beta")).toBeUndefined();
    expect(parse("rg beta a.txt b.txt")).toBeUndefined();
    expect(parse("$f='sample.txt'; Get-Content $f")).toBeUndefined();
    expect(parse("Get-Content $f")).toBeUndefined();
    expect(parse("Get-Content sample.txt | Select-Object -Skip 2 -Last 3")).toBeUndefined();
    expect(parse("Get-Content sample.txt | Select-Object -First 2 -First 3")).toBeUndefined();
    // An output-shaping switch makes the capture something other than this file's lines.
    expect(parse("grep -c beta sample.txt")).toBeUndefined();
    expect(parse("grep -o beta sample.txt")).toBeUndefined();
    expect(parse("grep -v beta sample.txt")).toBeUndefined();
    expect(parse("grep -A 2 beta sample.txt")).toBeUndefined();
    expect(parse("grep --color=always beta sample.txt")).toBeUndefined();
    expect(parse("grep beta")).toBeUndefined();
    expect(parse("grep -n beta a.txt b.txt")).toBeUndefined();
    expect(parse("grep -e beta sample.txt")).toBeUndefined();
    expect(parse("rg -N beta sample.txt")).toBeUndefined();
    expect(parse("rg -c beta sample.txt")).toBeUndefined();
    expect(parse("rg -C 2 beta sample.txt")).toBeUndefined();
    expect(parse("rg --json beta sample.txt")).toBeUndefined();
    expect(parse("head -c 10 sample.txt")).toBeUndefined();
    expect(parse("head -q sample.txt")).toBeUndefined();
    expect(parse("head -n sample.txt")).toBeUndefined();
    expect(parse("tail +2 sample.txt")).toBeUndefined();
  });
});

describe("dsh shell view — align", () => {
  it("maps a monotonic sequence and refuses ambiguous duplicates", () => {
    expect(align(["alpha", "beta"], ["zero", "alpha", "beta", "gamma"])).toEqual([2, 3]);
    expect(align(["dup"], ["dup", "other", "dup"])).toBeUndefined();
    expect(align(["other", "dup"], ["dup", "other", "dup"])).toEqual([2, 3]);
    expect(align(["missing"], ["alpha"])).toBeUndefined();
    expect(align([], ["alpha"])).toBeUndefined();
  });
});

describe("dsh shell view — plan", () => {
  it("serves a full Get-Content view and leases every row", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.txt");
    await writeFile(file, "alpha\nbeta\ngamma\n", "utf-8");
    const sessionKey = nextSessionKey();
    const store = await loadHashStore();

    const result = await runPlan(
      "Get-Content sample.txt",
      ["alpha", "beta", "gamma"],
      dir,
      sessionKey,
    );

    expect(result).toBeDefined();
    expect(result?.lineNumbers).toEqual([1, 2, 3]);
    expect(rowTexts(result?.rows ?? [])).toEqual(["alpha", "beta", "gamma"]);
    expect(
      rowHashes(result?.rows ?? []).every((hash) =>
        new RegExp(`^[A-Za-z0-9]{${HASH_LEN}}$`, "u").test(hash),
      ),
    ).toBe(true);
    const absolutePath = await resolveTarget(file);
    expect(
      loadLeases(store, sessionKey, absolutePath)
        .map((lease) => lease.anchor)
        .sort(),
    ).toEqual(rowHashes(result?.rows ?? []).sort());
  });

  it("serves a Select-String hit as one aligned row", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\ngamma\n", "utf-8");

    const relative = await runPlan(
      "Select-String -Pattern beta -Path sample.txt",
      ["sample.txt:2:beta"],
      dir,
    );
    expect(relative?.lineNumbers).toEqual([2]);
    expect(rowTexts(relative?.rows ?? [])).toEqual(["beta"]);

    const absolutePath = join(dir, "sample.txt");
    const absolute = await runPlan(
      `Select-String -Pattern beta -Path ${absolutePath}`,
      [`${absolutePath}:2:beta`],
      dir,
    );
    expect(absolute?.lineNumbers).toEqual([2]);
    expect(rowTexts(absolute?.rows ?? [])).toEqual(["beta"]);

    const padded = await runPlan(
      "Select-String -Pattern beta -Path sample.txt",
      ["", "sample.txt:2:beta", ""],
      dir,
    );
    expect(padded?.lineNumbers).toEqual([2]);
    expect(rowTexts(padded?.rows ?? [])).toEqual(["beta"]);
  });

  it("honours Select-Object -First/-Last/-Skip bounds", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "numbers.txt"), "one\ntwo\nthree\nfour\nfive\n", "utf-8");

    const first = await runPlan(
      "Get-Content numbers.txt | Select-Object -First 3",
      ["one", "two", "three"],
      dir,
    );
    expect(first?.lineNumbers).toEqual([1, 2, 3]);

    const last = await runPlan(
      "Get-Content numbers.txt | Select-Object -Last 2",
      ["four", "five"],
      dir,
    );
    expect(last?.lineNumbers).toEqual([4, 5]);

    const skip = await runPlan(
      "Get-Content numbers.txt | Select-Object -Skip 2",
      ["three", "four", "five"],
      dir,
    );
    expect(skip?.lineNumbers).toEqual([3, 4, 5]);
    expect(skip?.header).toBe("[Bash view: numbers.txt (lines 3-5 of 5 total)]");
  });

  it("serves a terminal grep and a head/tail view through the same alignment", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\ngamma\ndelta\n", "utf-8");

    const numbered = await runPlan("grep -n beta sample.txt", ["2:beta"], dir);
    expect(numbered?.lineNumbers).toEqual([2]);
    expect(rowTexts(numbered?.rows ?? [])).toEqual(["beta"]);

    const bare = await runPlan("grep beta sample.txt", ["beta"], dir);
    expect(bare?.lineNumbers).toEqual([2]);
    expect(rowTexts(bare?.rows ?? [])).toEqual(["beta"]);

    const head = await runPlan("head -2 sample.txt", ["alpha", "beta"], dir);
    expect(head?.lineNumbers).toEqual([1, 2]);

    const tail = await runPlan("tail -n 1 sample.txt", ["delta"], dir);
    expect(tail?.lineNumbers).toEqual([4]);
    expect(tail?.header).toBe("[Bash view: sample.txt (lines 4-4 of 4 total)]");

    // A bare grep whose matched text repeats cannot prove which occurrence it saw.
    await writeFile(join(dir, "dup.txt"), "dup\ndup\n", "utf-8");
    expect(await runPlan("grep dup dup.txt", ["dup"], dir)).toBeUndefined();
  });

  it("passes through duplicate lines without a unique monotonic position", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "dup.txt"), "dup\ndup\n", "utf-8");

    const result = await runPlan("Get-Content dup.txt | Select-Object -First 1", ["dup"], dir);
    expect(result).toBeUndefined();
    expect(align(["dup"], ["dup", "dup"])).toBeUndefined();
  });

  it("decodes a CRLF file before aligning", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "crlf.txt"), Buffer.from("alpha\r\nbeta\r\n", "utf-8"));

    const result = await runPlan("Get-Content crlf.txt", ["alpha", "beta"], dir);
    expect(result?.lineNumbers).toEqual([1, 2]);
    expect(rowTexts(result?.rows ?? [])).toEqual(["alpha", "beta"]);
  });

  it("passes a GBK file through: the disk read is UTF-8 only", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "gbk.txt"), GBK_BYTES);

    // WHY: the shell view decodes the file on disk to align line numbers; a
    // WHY: non-UTF-8 file fails that read, so the raw shell output stands.
    expect(
      await runPlan("Get-Content gbk.txt", GBK_TEXT.trimEnd().split("\n"), dir),
    ).toBeUndefined();
  });

  it("passes an unknown pipe or redirection through", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\n", "utf-8");

    expect(
      await runPlan("Get-Content sample.txt | Sort-Object", ["alpha", "beta"], dir),
    ).toBeUndefined();
    expect(
      await runPlan("Get-Content sample.txt > out.txt", ["alpha", "beta"], dir),
    ).toBeUndefined();
    expect(
      await runPlan("Get-Content sample.txt | Select-Object -First 1", ["alpha", "beta"], dir),
    ).toBeUndefined();
  });

  it("serves a -Skip N -First M window and names the range", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "paged.txt"), "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n", "utf-8");

    const result = await runPlan(
      "Get-Content paged.txt | Select-Object -Skip 2 -First 3",
      ["l3", "l4", "l5"],
      dir,
    );

    expect(result?.lineNumbers).toEqual([3, 4, 5]);
    expect(result?.header).toBe("[Bash view: paged.txt (lines 3-5 of 8 total)]");
    expect(rowTexts(result?.rows ?? [])).toEqual(["l3", "l4", "l5"]);
  });

  it("clamps a window that runs past EOF instead of guessing a shorter one", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "short.txt"), "l1\nl2\nl3\n", "utf-8");

    const result = await runPlan(
      "Get-Content short.txt | Select-Object -Skip 1 -First 10",
      ["l2", "l3"],
      dir,
    );

    expect(result?.lineNumbers).toEqual([2, 3]);
    expect(result?.header).toBe("[Bash view: short.txt (lines 2-3 of 3 total)]");

    const wrongLength = await runPlan(
      "Get-Content short.txt | Select-Object -Skip 1 -First 10",
      ["l2", "l3", "l4"],
      dir,
    );
    expect(wrongLength).toBeUndefined();
  });

  it("passes a variable path through without touching the store", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\n", "utf-8");

    expect(await runPlan("Get-Content $f", ["alpha", "beta"], dir)).toBeUndefined();
  });
});
