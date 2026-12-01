/**
 * The codegraph view seam: printed source blocks become served anchors.
 *
 * Each case drives the rewrite against real temp files. The positive cases pin the
 * three printed shapes — explore numbered runs with gap markers, node file mode, node
 * symbol mode and context unnumbered bodies — and the negative cases pin the
 * pass-through contract: a block that does not verify byte for byte keeps the printed
 * text, because a guessed anchor is worse than none.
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

import type { FileIO, ToolDependencies } from "../contracts.js";
import { shutdownHashStore } from "../../src/hash-store.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { anchorCodegraphView } from "./view.js";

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

const HASH_ROW = new RegExp(
  "^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{" + HASH_LEN + "})│(.*)$",
);

const SAMPLE =
  ["export const alpha = 1;", "", "export function beta() {", "  return 4;", "}"].join("\n") + "\n";

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-codegraph-view-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

function nextSessionKey(): string {
  sessionCounter += 1;
  return `codegraph-view-${sessionCounter}`;
}

function anchor(text: string, projectPath: string, sessionKey = nextSessionKey()) {
  return anchorCodegraphView(deps, { text, projectPath, sessionKey, signal: undefined, exec: {} });
}

/** The text of one served row, or the row itself when it is not anchored. */
function rowText(row: string): string {
  const match = HASH_ROW.exec(row);
  return match === null ? row : (match[2] ?? "");
}

describe("anchorCodegraphView — explore", () => {
  it("serves each numbered run and keeps the gap markers", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), SAMPLE);
    const text = [
      "**Exploration: sample**",
      "",
      "**Source Code**",
      "",
      "**`sample.ts`** — alpha(function)",
      "",
      "```typescript",
      "1\texport const alpha = 1;",
      "2\t",
      "... (gap) ...",
      "4\t  return 4;",
      "5\t}",
      "```",
    ].join("\n");
    const result = await anchor(text, dir);
    const lines = result.text.split("\n");
    expect(result.servedFiles).toEqual([join(dir, "sample.ts")]);
    expect(lines[7]).toMatch(HASH_ROW);
    expect(rowText(lines[7] ?? "")).toBe("export const alpha = 1;");
    expect(rowText(lines[8] ?? "")).toBe("");
    expect(lines[9]).toBe("... (gap) ...");
    expect(rowText(lines[10] ?? "")).toBe("  return 4;");
    expect(rowText(lines[11] ?? "")).toBe("}");
    expect(lines[4]).toBe("**`sample.ts`** — alpha(function)");
  });

  it("leaves a block that does not verify exactly as printed", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), SAMPLE);
    const text = [
      "**`sample.ts`** — alpha(function)",
      "```typescript",
      "1\texport const gamma = 1;",
      "```",
    ].join("\n");
    const result = await anchor(text, dir);
    expect(result.servedFiles).toEqual([]);
    expect(result.text).toContain("1\texport const gamma = 1;");
    expect(result.text).not.toMatch(HASH_ROW);
  });

  it("leaves an unreadable file alone", async () => {
    const dir = await tempDir();
    const text = [
      "**`absent.ts`** — alpha(function)",
      "```typescript",
      "1\texport const alpha = 1;",
      "```",
    ].join("\n");
    const result = await anchor(text, dir);
    expect(result.servedFiles).toEqual([]);
    expect(result.text).toBe(text);
  });
});

describe("anchorCodegraphView — drifted files", () => {
  it("follows node's full-current-source fallback notice", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), SAMPLE);
    const text = [
      "**beta** (function)",
      "",
      "**Location:** sample.ts:3 — ⚠ as of the last index sync; the file has changed on disk since, so this line may be shifted",
      "",
      "> ⚠ `sample.ts` changed on disk after it was last indexed, so the indexed line range for this symbol may no longer match.",
      "",
      "```typescript",
      "1\texport const alpha = 1;",
      "2\t",
      "3\texport function beta() {",
      "```",
    ].join("\n");
    const result = await anchor(text, dir);
    expect(result.servedFiles).toEqual([join(dir, "sample.ts")]);
    const lines = result.text.split("\n");
    expect(rowText(lines[7] ?? "")).toBe("export const alpha = 1;");
    expect(rowText(lines[9] ?? "")).toBe("export function beta() {");
  });
});

describe("anchorCodegraphView — node", () => {
  it("serves bare numbered rows in file mode", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), SAMPLE);
    const text = [
      "**sample.ts** — 5 lines, 2 symbols · used by 1 file: app.ts",
      "",
      "1\texport const alpha = 1;",
      "2\t",
      "3\texport function beta() {",
    ].join("\n");
    const result = await anchor(text, dir);
    const lines = result.text.split("\n");
    expect(result.servedFiles).toEqual([join(dir, "sample.ts")]);
    expect(rowText(lines[2] ?? "")).toBe("export const alpha = 1;");
    expect(rowText(lines[4] ?? "")).toBe("export function beta() {");
  });

  it("serves the symbol-mode fenced block through its Location header", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), SAMPLE);
    const text = [
      "**beta** (function)",
      "",
      "**Location:** sample.ts:3",
      "",
      "```typescript",
      "3\texport function beta() {",
      "4\t  return 4;",
      "5\t}",
      "```",
    ].join("\n");
    const result = await anchor(text, dir);
    const lines = result.text.split("\n");
    expect(result.servedFiles).toEqual([join(dir, "sample.ts")]);
    expect(rowText(lines[5] ?? "")).toBe("export function beta() {");
    expect(rowText(lines[7] ?? "")).toBe("}");
  });
});

describe("anchorCodegraphView — context", () => {
  it("maps an unnumbered block onto the section start line", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), SAMPLE);
    const text = [
      "### Code",
      "",
      "#### beta (sample.ts:3)",
      "",
      "```typescript",
      "export function beta() {",
      "  return 4;",
      "}",
      "```",
    ].join("\n");
    const result = await anchor(text, dir);
    const lines = result.text.split("\n");
    expect(result.servedFiles).toEqual([join(dir, "sample.ts")]);
    expect(rowText(lines[5] ?? "")).toBe("export function beta() {");
    expect(rowText(lines[7] ?? "")).toBe("}");
  });
});
