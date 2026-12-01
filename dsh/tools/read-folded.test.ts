/**
 * The folded read mode's acceptance tests.
 *
 * Every case drives the tool definitions the way the dsh registry does — `execute(args, exec)` with a
 * real session id and working directory — over a real TypeScript grammar served from the pinned
 * fixture, so a folded row's two anchors are the anchors the following `edit` call resolves against
 * this session's leases.
 *
 * The fixture's 25 lines are laid out so each behaviour has its own region: a 4-line header run, a
 * documented top-level function (its leading documentation belongs to the item), a 3-line inter-item
 * comment run, a class with one method (the depth-2 member), a single-line type alias, and an arrow
 * constant reached through its declaration wrapper.
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store under the worker's own
 * temp root.
 */

import { readFileSync } from "node:fs";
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
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { FileIO, SandboxController, ToolDependencies } from "../contracts.js";
import { buildEditTool } from "./edit.js";
import { buildReadTool } from "./read.js";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { loadLeases } from "../../src/served-session/index.js";
import { resolveTarget } from "../../src/fs-write.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";

/** The pinned TypeScript grammar the served fixture ships, so no network call is needed. */
const FIXTURE_DIR = fileURLToPath(new URL("../../test/fixtures/grammars/", import.meta.url));

/** The folded row shapes: `HASH│line` and `HASH1..HASH2│line`. */
const FOLDED_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})(?:\\.\\.([A-Za-z0-9]{${HASH_LEN}}))?│([\\s\\S]*)$`,
);

/** The 25-line TypeScript fixture; indices are 0-based and every expectation below names its lines. */
const LINES = [
  'import { join } from "node:path";',
  "",
  "const LIMIT = 3;",
  "",
  "/** Adds two numbers. */",
  "export function add(left: number, right: number): number {",
  "  return left + right;",
  "}",
  "",
  "// A plain comment between items, after a blank line.",
  "",
  "export class Counter {",
  "  private value = 0;",
  "",
  "  bump(): number {",
  "    this.value += 1;",
  "    return this.value;",
  "  }",
  "}",
  "",
  "type Label = string;",
  "",
  "export const twice = (value: number): number => {",
  "  return value * 2;",
  "};",
];
const FIXTURE = `${LINES.join("\n")}\n`;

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
const deps: ToolDependencies = {
  io,
  sandbox: {} as unknown as ToolDependencies["sandbox"],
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
/** The dsh edit tool over the same store/session, for the range-edit assertions. */
type EditTool = ReturnType<typeof buildEditTool>;
let editToolCache: EditTool | undefined;

function editTool(): EditTool {
  editToolCache ??= buildEditTool({ io: {} as ToolDependencies["io"], sandbox });
  return editToolCache;
}

type ReadTool = ReturnType<typeof buildReadTool>;
/** The cached read tool definition, with the one shared grammar cache root behind it. */
let readToolCache: ReadTool | undefined;

function fixtureFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const language = url.includes("tsx") ? "tsx" : "typescript";
    const bytes = gunzipSync(readFileSync(join(FIXTURE_DIR, `tree-sitter-${language}.wasm.gz`)));
    // SAFETY: Node's fetch accepts a Uint8Array body at runtime; the DOM BodyInit union narrows it.
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

async function readTool(): Promise<ReadTool> {
  if (readToolCache !== undefined) return readToolCache;
  const cacheRoot = await tempDir();
  const spanProvider = createReadSpanProvider({ cacheRoot, fetchImpl: fixtureFetch() });
  readToolCache = buildReadTool(deps, { spanProvider });
  return readToolCache;
}

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

/** A fresh per-test directory (files) on top of the worker-isolated store. */
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-read-folded-"));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

/**
 * A dsh run context carrying the facts `resolveToolContext` resolves: the session id (the
 * served-anchor key), its header directory, the live `workingDirectory` service, and the signal.
 */
function makeExec(cwd: string): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `read-folded-session-${sessionCounter}`;
  const session = { header: { cwd } };
  const agent = {
    id: sessionKey,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  const exec = {
    callId: "call-read-folded",
    name: "read",
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
  return { exec, sessionKey };
}

/** One parsed folded row: both anchors when the row is a range, one when it is a single line. */
interface FoldedRow {
  readonly from: string;
  readonly to: string | undefined;
  readonly content: string;
}

/** The folded rows of a page, with its header and any chrome left out. */
function foldedRows(text: string): FoldedRow[] {
  return text.split("\n").flatMap((line) => {
    const match = FOLDED_ROW.exec(line);
    const from = match?.[1];
    const content = match?.[3];
    if (from === undefined || content === undefined) return [];
    return [{ from, to: match?.[2], content }];
  });
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

/** The first line of a page: its page header. */
function headerOf(text: string): string {
  return text.split("\n")[0] ?? "";
}

describe("dsh read tool — folded mode", () => {
  it("renders one row per top-level item and its range anchors replace the whole item", async () => {
    const tool = await readTool();
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), FIXTURE, "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute({ path: "sample.ts", mode: "folded" }, exec)) as {
      text: string;
    };

    expect(headerOf(result.text)).toBe(
      "[Folded view, 4 items, 21 lines elided: sample.ts (25 lines total)]",
    );
    const rows = foldedRows(result.text);
    expect(rows.map((row) => row.content)).toEqual([
      "… (4 lines) …",
      "/** Adds two numbers. */",
      "… (3 lines) …",
      "export class Counter {",
      "… (1 line) …",
      "type Label = string;",
      "… (1 line) …",
      "export const twice = (value: number): number => {",
    ]);
    // WHY: an elided run and a multi-line item both name a first..last range; a single-line item
    // WHY: names one anchor, so a range row is never mistaken for a one-line target.
    expect(rows[0]?.to).toBeDefined();
    expect(rows[1]?.to).toBeDefined();
    expect(rows[3]?.to).toBeDefined();
    expect(rows[5]?.to).toBeUndefined();

    const counter = rows[3]!;
    await editTool().execute(
      {
        file: "sample.ts",
        edits: [{ anchor_from: counter.from, anchor_to: counter.to!, text: "class Counter {}" }],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "sample.ts"), "utf-8")).toBe(
      `${[...LINES.slice(0, 11), "class Counter {}", ...LINES.slice(19)].join("\n")}\n`,
    );
  });

  it("reveals nested members at foldDepth 2, keeping their own indentation", async () => {
    const tool = await readTool();
    const dir = await tempDir();
    await writeFile(join(dir, "depth.ts"), FIXTURE, "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute(
      { path: "depth.ts", mode: "folded", foldDepth: 2 },
      exec,
    )) as { text: string };

    expect(headerOf(result.text)).toBe(
      "[Folded view, 5 items, 20 lines elided: depth.ts (25 lines total)]",
    );
    const rows = foldedRows(result.text);
    expect(rows.map((row) => row.content)).toEqual([
      "… (4 lines) …",
      "/** Adds two numbers. */",
      "… (3 lines) …",
      "export class Counter {",
      "  bump(): number {",
      "… (1 line) …",
      "type Label = string;",
      "… (1 line) …",
      "export const twice = (value: number): number => {",
    ]);
    expect(rows[4]?.to).toBeDefined();

    // WHY: the nested member's own range is editable without touching the class around it.
    const bump = rows[4]!;
    await editTool().execute(
      {
        file: "depth.ts",
        edits: [
          {
            anchor_from: bump.from,
            anchor_to: bump.to!,
            text: "  bump(): number {\n    return 1;\n  }",
          },
        ],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "depth.ts"), "utf-8")).toBe(
      `${[
        ...LINES.slice(0, 14),
        "  bump(): number {",
        "    return 1;",
        "  }",
        ...LINES.slice(18),
      ].join("\n")}\n`,
    );
  });

  it("summarizes an inter-item comment run as one gap row whose range deletes exactly that run", async () => {
    const tool = await readTool();
    const dir = await tempDir();
    await writeFile(join(dir, "gap.ts"), FIXTURE, "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute({ path: "gap.ts", mode: "folded" }, exec)) as {
      text: string;
    };
    const rows = foldedRows(result.text);
    // WHY: lines 9-11 are the blank line, the comment and the blank line after it — one run, one row.
    const gap = rows.find((row) => row.content === "… (3 lines) …");
    expect(gap).toBeDefined();
    expect(rows.some((row) => row.content.includes("// A plain comment"))).toBe(false);
    expect(result.text).not.toContain("// A plain comment");

    await editTool().execute(
      {
        file: "gap.ts",
        edits: [{ anchor_from: gap!.from, anchor_to: gap!.to!, text: "" }],
      },
      exec,
    );
    expect(await fsReadFile(join(dir, "gap.ts"), "utf-8")).toBe(
      `${[...LINES.slice(0, 8), ...LINES.slice(11)].join("\n")}\n`,
    );
  });

  it("leases exactly the two anchors of every row", async () => {
    const tool = await readTool();
    const dir = await tempDir();
    await writeFile(join(dir, "leased.ts"), FIXTURE, "utf-8");
    const { exec, sessionKey } = makeExec(dir);

    const result = (await tool.execute({ path: "leased.ts", mode: "folded" }, exec)) as {
      text: string;
    };
    const rows = foldedRows(result.text);
    const anchors = new Set<string>();
    for (const row of rows) {
      anchors.add(row.from);
      if (row.to !== undefined) anchors.add(row.to);
    }

    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "leased.ts"));
    expect(
      loadLeases(store, sessionKey, absolutePath)
        .map((lease) => lease.anchor)
        .sort(),
    ).toEqual([...anchors].sort());
  });

  it("falls open to the served page, behind one note row, when the file has no grammar", async () => {
    const tool = await readTool();
    const dir = await tempDir();
    await writeFile(join(dir, "notes.unknown"), "alpha\nbeta\ngamma\n", "utf-8");
    const { exec } = makeExec(dir);

    const result = (await tool.execute({ path: "notes.unknown", mode: "folded" }, exec)) as {
      text: string;
    };

    const note =
      "[Folded view unavailable: this file has no supported grammar. Showing the served page instead.]";
    expect(result.text.split("\n")[0]).toBe(note);
    // WHY: the page under the note is the ordinary served read, byte for byte.
    const plain = (await tool.execute({ path: "notes.unknown" }, exec)) as { text: string };
    expect(result.text.slice(note.length + 2)).toBe(plain.text);
    const served = plain.text.split("\n").flatMap((line) => {
      const match = new RegExp(
        `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│([\\s\\S]*)$`,
      ).exec(line);
      return match?.[2] === undefined ? [] : [match[2]];
    });
    expect(served).toEqual(["alpha", "beta", "gamma"]);
  });

  it("refuses a folded read that names a window, and a depth without the mode", async () => {
    const tool = await readTool();
    const dir = await tempDir();
    await writeFile(join(dir, "refused.ts"), FIXTURE, "utf-8");
    const { exec } = makeExec(dir);

    await expect(
      tool.execute({ path: "refused.ts", mode: "folded", offset: 2, limit: 2 }, exec),
    ).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_BAD_PAYLOAD" && String((error as Error).message).includes("folded"),
    );
    await expect(
      tool.execute(
        { path: "refused.ts", mode: "folded", windows: [{ offset: 1, limit: 2 }] },
        exec,
      ),
    ).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_BAD_PAYLOAD" && String((error as Error).message).includes("folded"),
    );
    await expect(tool.execute({ path: "refused.ts", foldDepth: 2 }, exec)).rejects.toSatisfy(
      (error: unknown) =>
        codeOf(error) === "E_BAD_PAYLOAD" &&
        String((error as Error).message).includes('"foldDepth"'),
    );
    await expect(
      tool.execute({ path: "refused.ts", mode: "folded", foldDepth: 4 }, exec),
    ).rejects.toSatisfy((error: unknown) => codeOf(error) === "E_BAD_PAYLOAD");
  });
});
