/**
 * Read page metadata + truncation footer acceptance tests.
 *
 * Every case drives the real dsh read tool over an isolated store, asserting both the
 * model-facing text (footer presence and wording) and the structured `page` value the
 * canonical output schema validates: complete pages carry no footer, budget-truncated
 * pages state their shown range, the budget that stopped them and how to continue.
 *
 * @module dsh-hashline-edit/dsh/tools/read-page.test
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
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { FileIO, SandboxController, ToolDependencies } from "../contracts.js";
import { buildReadTool } from "./read.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { shutdownHashStore } from "../../src/hash-store.js";

interface ReadPage {
  readonly offset: number;
  readonly totalLines: number;
  readonly shownRange?: { readonly startLine: number; readonly endLine: number };
  readonly nextOffset?: number;
  readonly truncatedBy?: "bytes" | "lines";
  readonly complete: boolean;
}

interface ReadValue {
  readonly text: string;
  readonly warning?: string;
  readonly page?: ReadPage;
  readonly presentation?: unknown;
}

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
  sandbox: {} as unknown as SandboxController,
};
const tool = buildReadTool(deps);

const HASH_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
);

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-read-page-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

function makeExec(cwd: string): ToolRunContext {
  sessionCounter += 1;
  const sessionKey = `read-page-session-${sessionCounter}`;
  const agent = {
    id: sessionKey,
    session: { header: { cwd } },
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  return {
    callId: "call-read",
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
}

function anchorRowCount(text: string): number {
  return text.split("\n").filter((line) => HASH_ROW.test(line)).length;
}

function validate(value: unknown): unknown[] {
  return validateJsonSchemaValue(tool.output.schema, value as never, "value");
}

/** One line per file line: distinct, 100 characters each, so a 1000-line file exceeds 50KB. */
const BIG_LINE = "0123456789".repeat(10);
const BIG_BYTES_TEXT = `${BIG_LINE}\n`.repeat(1000);
const BIG_LINES_TEXT = "row\n".repeat(2500);
const HUNDRED_TEXT =
  Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const TEN_TEXT = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";

describe("dsh read tool — page metadata and truncation footer", () => {
  it("reports a complete small whole-file served read with no footer", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const value = (await tool.execute({ path: "small.txt" }, makeExec(dir))) as ReadValue;

    expect(value.page).toEqual({
      offset: 1,
      totalLines: 3,
      shownRange: { startLine: 1, endLine: 3 },
      complete: true,
    });
    expect(value.page?.nextOffset).toBeUndefined();
    expect(value.text).not.toContain("Read page incomplete");
    expect(validate(value)).toEqual([]);
    // The renderer stays a pure text projection: `page` never becomes a second content block.
    const rendered = tool.output.render({ path: "small.txt" }, value as never) as Array<{
      type?: string;
      text?: string;
    }>;
    expect(rendered).toEqual([{ type: "text", text: value.text }]);
  });

  it("reports the same complete page for a small whole-file verbatim read without a footer", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const value = (await tool.execute(
      { path: "small.txt", mode: "verbatim" },
      makeExec(dir),
    )) as ReadValue;

    expect(value.text).toBe("alpha\nbeta\ngamma");
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 3,
      shownRange: { startLine: 1, endLine: 3 },
      complete: true,
    });
    expect(value.text).not.toContain("Read page incomplete");
    expect(validate(value)).toEqual([]);
  });

  it("marks an explicit complete window complete and keeps its continuation offset", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "hundred.txt"), HUNDRED_TEXT, "utf-8");
    const exec = makeExec(dir);

    const middle = (await tool.execute(
      { path: "hundred.txt", offset: 10, limit: 5 },
      exec,
    )) as ReadValue;
    expect(middle.page).toEqual({
      offset: 10,
      totalLines: 100,
      shownRange: { startLine: 10, endLine: 14 },
      nextOffset: 15,
      complete: true,
    });
    expect(middle.text).not.toContain("Read page incomplete");
    expect(anchorRowCount(middle.text)).toBe(5);
    expect(validate(middle)).toEqual([]);

    const tail = (await tool.execute(
      { path: "hundred.txt", offset: 96, limit: 10 },
      exec,
    )) as ReadValue;
    expect(tail.page).toEqual({
      offset: 96,
      totalLines: 100,
      shownRange: { startLine: 96, endLine: 100 },
      complete: true,
    });
    expect(tail.text).not.toContain("Read page incomplete");
  });

  it("appends a footer to an explicit window truncated by the byte budget", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "big.txt"), BIG_BYTES_TEXT, "utf-8");
    const value = (await tool.execute(
      { path: "big.txt", offset: 1, limit: 1000 },
      makeExec(dir),
    )) as ReadValue;

    const shown = value.page?.shownRange;
    expect(shown?.startLine).toBe(1);
    const end = shown?.endLine ?? 0;
    expect(end).toBeGreaterThan(0);
    expect(end).toBeLessThan(1000);
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 1000,
      shownRange: { startLine: 1, endLine: end },
      nextOffset: end + 1,
      truncatedBy: "bytes",
      complete: false,
    });
    expect(value.text).toContain(
      `[Read page incomplete: showed lines 1-${end} of 1000 (stopped at 50.0KB); continue with offset=${end + 1}.]`,
    );
    expect(anchorRowCount(value.text)).toBe(end);
    expect(validate(value)).toEqual([]);
  });

  it("appends a footer to an explicit window truncated by the line budget", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), BIG_LINES_TEXT, "utf-8");
    const value = (await tool.execute(
      { path: "many.txt", offset: 1, limit: 2500 },
      makeExec(dir),
    )) as ReadValue;

    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2500,
      shownRange: { startLine: 1, endLine: 2000 },
      nextOffset: 2001,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.text).toContain(
      "[Read page incomplete: showed lines 1-2000 of 2500 (stopped at 2000 lines); continue with offset=2001.]",
    );
    expect(anchorRowCount(value.text)).toBe(2000);
    expect(validate(value)).toEqual([]);
  });

  it("reports a >50KB whole-file read as incomplete at the byte budget", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "big.txt"), BIG_BYTES_TEXT, "utf-8");
    const value = (await tool.execute({ path: "big.txt" }, makeExec(dir))) as ReadValue;

    const end = value.page?.shownRange?.endLine ?? 0;
    expect(value.page?.offset).toBe(1);
    expect(value.page?.totalLines).toBe(1000);
    expect(value.page?.shownRange?.startLine).toBe(1);
    expect(end).toBeGreaterThan(0);
    expect(end).toBeLessThan(1000);
    expect(value.page?.nextOffset).toBe(end + 1);
    expect(value.page?.truncatedBy).toBe("bytes");
    expect(value.page?.complete).toBe(false);
    expect(value.text).toContain(
      `[Read page incomplete: showed lines 1-${end} of 1000 (stopped at 50.0KB); continue with offset=${end + 1}.]`,
    );
    expect(anchorRowCount(value.text)).toBe(end);
    expect(validate(value)).toEqual([]);
  });

  it("reports a >2000-line whole-file read as incomplete at the line budget", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), BIG_LINES_TEXT, "utf-8");
    const value = (await tool.execute({ path: "many.txt" }, makeExec(dir))) as ReadValue;

    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2500,
      shownRange: { startLine: 1, endLine: 2000 },
      nextOffset: 2001,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.text).toContain(
      "[Read page incomplete: showed lines 1-2000 of 2500 (stopped at 2000 lines); continue with offset=2001.]",
    );
    expect(anchorRowCount(value.text)).toBe(2000);
    expect(validate(value)).toEqual([]);
  });

  it("gives verbatim reads the same page metadata and truncation footer", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), BIG_LINES_TEXT, "utf-8");
    const lines = (await tool.execute(
      { path: "many.txt", mode: "verbatim" },
      makeExec(dir),
    )) as ReadValue;
    expect(lines.page).toEqual({
      offset: 1,
      totalLines: 2500,
      shownRange: { startLine: 1, endLine: 2000 },
      nextOffset: 2001,
      truncatedBy: "lines",
      complete: false,
    });
    expect(lines.text).toContain(
      "[Read page incomplete: showed lines 1-2000 of 2500 (stopped at 2000 lines); continue with offset=2001.]",
    );
    expect(validate(lines)).toEqual([]);

    await writeFile(join(dir, "big.txt"), BIG_BYTES_TEXT, "utf-8");
    const bytes = (await tool.execute(
      { path: "big.txt", mode: "verbatim" },
      makeExec(dir),
    )) as ReadValue;
    const end = bytes.page?.shownRange?.endLine ?? 0;
    expect(end).toBeGreaterThan(0);
    expect(end).toBeLessThan(1000);
    expect(bytes.page).toEqual({
      offset: 1,
      totalLines: 1000,
      shownRange: { startLine: 1, endLine: end },
      nextOffset: end + 1,
      truncatedBy: "bytes",
      complete: false,
    });
    expect(bytes.text).toContain(
      `[Read page incomplete: showed lines 1-${end} of 1000 (stopped at 50.0KB); continue with offset=${end + 1}.]`,
    );
    expect(validate(bytes)).toEqual([]);
  });

  it("marks a complete multi-window page complete without a footer or scalar continuation", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "ten.txt"), TEN_TEXT, "utf-8");
    const value = (await tool.execute(
      {
        path: "ten.txt",
        windows: [
          { offset: 1, limit: 2 },
          { offset: 8, limit: 3 },
        ],
      },
      makeExec(dir),
    )) as ReadValue;

    expect(value.page).toEqual({ offset: 1, totalLines: 10, complete: true });
    expect(value.page?.shownRange).toBeUndefined();
    expect(value.page?.nextOffset).toBeUndefined();
    expect(value.page?.truncatedBy).toBeUndefined();
    expect(value.text).toContain("[Lines 1-2 of 10 total]");
    expect(value.text).toContain("[Lines 8-10 of 10 total]");
    expect(value.text).not.toContain("Read page incomplete");
    expect(anchorRowCount(value.text)).toBe(5);
    expect(validate(value)).toEqual([]);
  });

  it("marks a multi-window page incomplete when the shared budget truncates a window", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), BIG_LINES_TEXT, "utf-8");
    const value = (await tool.execute(
      {
        path: "many.txt",
        windows: [
          { offset: 1, limit: 1500 },
          { offset: 1501, limit: 1000 },
        ],
      },
      makeExec(dir),
    )) as ReadValue;

    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2500,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.page?.shownRange).toBeUndefined();
    expect(value.page?.nextOffset).toBeUndefined();
    expect(value.text).toContain(
      "[Read page incomplete: some requested windows were cut by the read budget (stopped at 2000 lines); re-read the cut windows individually with offset and limit.]",
    );
    expect(value.text).toContain("[Lines 1-1500 of 2500 total]");
    expect(value.text).toContain("[Lines 1501-2000 of 2500 total]");
    expect(anchorRowCount(value.text)).toBe(2000);
    expect(validate(value)).toEqual([]);
  });

  it("marks a multi-window page incomplete when the budget leaves a window unshown", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "many.txt"), BIG_LINES_TEXT, "utf-8");
    const value = (await tool.execute(
      {
        path: "many.txt",
        windows: [
          { offset: 1, limit: 2000 },
          { offset: 2001, limit: 10 },
        ],
      },
      makeExec(dir),
    )) as ReadValue;

    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2500,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.text).toContain(
      "[Read budget exhausted; this window is not shown. Re-read it on its own.]",
    );
    expect(value.text).toContain(
      "[Read page incomplete: some requested windows were cut by the read budget (stopped at 2000 lines); re-read the cut windows individually with offset and limit.]",
    );
    expect(anchorRowCount(value.text)).toBe(2000);
    expect(validate(value)).toEqual([]);
  });

  it("reports an empty file as a complete zero-line page", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "empty.txt"), "", "utf-8");
    const value = (await tool.execute({ path: "empty.txt" }, makeExec(dir))) as ReadValue;

    expect(value.page).toEqual({ offset: 1, totalLines: 0, complete: true });
    expect(value.text).not.toContain("Read page incomplete");
    expect(validate(value)).toEqual([]);
  });

  it("leaves folded reads unchanged: no page metadata and no footer", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const value = (await tool.execute(
      { path: "small.txt", mode: "folded" },
      makeExec(dir),
    )) as ReadValue;

    expect(value.text.startsWith("[Folded view unavailable: ")).toBe(true);
    expect(value.text).toContain("alpha");
    expect("page" in value).toBe(false);
    expect(value.text).not.toContain("Read page incomplete");
    expect(validate(value)).toEqual([]);
  });

  it("rejects malformed page metadata against the canonical output schema", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const value = (await tool.execute({ path: "small.txt" }, makeExec(dir))) as ReadValue;
    expect(value.page).toBeDefined();

    const withExtra = { ...value, page: { ...value.page, extra: 1 } };
    expect(validate(withExtra)).not.toEqual([]);
    const withBadBudget = { ...value, page: { ...value.page, truncatedBy: "tokens" } };
    expect(validate(withBadBudget)).not.toEqual([]);
    const withoutComplete = {
      ...value,
      page: { offset: 1, totalLines: 3 },
    };
    expect(validate(withoutComplete)).not.toEqual([]);
  });
});
