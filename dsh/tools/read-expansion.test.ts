/**
 * The dsh `read` tool's read-expansion acceptance tests.
 *
 * The provider is injected the way the host entry wires it
 * (`createReadSpanProvider()` → {@link buildReadTool}'s options). The widening
 * test serves the real pinned TypeScript grammar from the local fixture, so it
 * never touches the network; the disabled / missing-provider / unavailable-
 * grammar cases pin the "degrade to the exact requested window" contract.
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store, the
 * grammar cache and the audit log under the worker's own temp root, and
 * replaces the global `fetch` with a throwing stub.
 */

import { readFileSync } from "node:fs";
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
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

import type { FileIO, ToolDependencies } from "../contracts.js";
import { buildReadTool } from "./read.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider.js";
import {
  readExpansionLogPath,
  resetReadExpansionLogStateForTests,
} from "../../src/read-expansion/audit.js";
import type { SpanProvider } from "../../src/read-expansion/span-expansion.js";
import { READ_EXPANSION_ENV_VAR } from "../../src/read-expansion-config.js";
import { loadLeases } from "../../src/served-session/index.js";
import { resolveTarget } from "../../src/fs-write.js";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
const FIXTURE_DIR = fileURLToPath(new URL("../../test/fixtures/grammars/", import.meta.url));
const HASH_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
);

/** One file whose probe line sits inside a JSDoc-annotated exported function. */
const SOURCE =
  "/**\n * Adds two numbers.\n */\nexport function add(a: number, b: number): number {\n" +
  "  const sum = a + b;\n  return sum;\n}\n\nexport const outside = 1;\n";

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

/** A fresh per-test directory (files and grammar cache) on the isolated store. */
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

let sessionCounter = 0;

/** A dsh run context carrying just the facts `resolveToolContext` resolves. */
function makeExec(cwd: string): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `read-expansion-session-${sessionCounter}`;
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

/** The `HASH│content` rows of a result, with chrome (notes, headers) left out. */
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

function fixtureBytes(language: "typescript" | "tsx"): Uint8Array {
  return gunzipSync(readFileSync(join(FIXTURE_DIR, `tree-sitter-${language}.wasm.gz`)));
}

/** Serve the pinned grammar from the local fixture; the cache still verifies its digest. */
function fixtureFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const bytes = fixtureBytes(url.includes("tsx") ? "tsx" : "typescript");
    // SAFETY: Node's fetch accepts a Uint8Array body at runtime; the DOM BodyInit union narrows it.
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

/** Run one read with the expansion mode the shared config ladder resolves. */
async function withExpansionMode<T>(mode: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env[READ_EXPANSION_ENV_VAR];
  process.env[READ_EXPANSION_ENV_VAR] = mode;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env[READ_EXPANSION_ENV_VAR];
    else process.env[READ_EXPANSION_ENV_VAR] = previous;
  }
}

/** Every audit line written so far, oldest first (an absent log reads as no records). */
function auditRecords(): Array<Record<string, unknown>> {
  try {
    return readFileSync(readExpansionLogPath(), "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe("dsh read tool — read expansion", () => {
  it("widens a function probe to its leading JSDoc and serves the whole block", async () => {
    const dir = await tempDir("dsh-read-expansion-");
    const grammarDir = await tempDir("dsh-read-expansion-grammar-");
    await writeFile(join(dir, "add.ts"), SOURCE, "utf-8");
    const { exec, sessionKey } = makeExec(dir);
    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "add.ts"));
    const tool = buildReadTool(deps, {
      spanProvider: createReadSpanProvider({ cacheRoot: grammarDir, fetchImpl: fixtureFetch() }),
    });

    await withExpansionMode("on", async () => {
      const result = (await tool.execute(
        { path: "add.ts", windows: [{ offset: 5, limit: 1 }] },
        exec,
      )) as { text: string };
      const rows = anchorRows(result.text);

      expect(rows.map((row) => row.content)).toEqual([
        "/**",
        " * Adds two numbers.",
        " */",
        "export function add(a: number, b: number): number {",
        "  const sum = a + b;",
        "  return sum;",
        "}",
      ]);
      expect(result.text).toContain("[widened 5-5 -> 1-7, function add]");
      // Every widened row is a served row: the leases cover exactly what was shown.
      expect(
        loadLeases(store, sessionKey, absolutePath)
          .map((lease) => lease.anchor)
          .sort(),
      ).toEqual(rows.map((row) => row.hash).sort());
    });

    expect(auditRecords()).toContainEqual(
      expect.objectContaining({
        file: "add.ts",
        mode: "served",
        outcome: "applied",
        label: "function add",
        source: "ast",
        rung: "env",
      }),
    );
  });

  it("returns the exact requested window when expansion is off and never calls the provider", async () => {
    const dir = await tempDir("dsh-read-expansion-off-");
    await writeFile(join(dir, "add.ts"), SOURCE, "utf-8");
    const { exec } = makeExec(dir);
    const calls: string[] = [];
    const spy: SpanProvider = {
      enclosingSpan: () => {
        calls.push("called");
        return { start: 1, end: 7, kind: "function", name: "add", source: "ast" };
      },
    };
    const tool = buildReadTool(deps, { spanProvider: spy });

    await withExpansionMode("off", async () => {
      const result = (await tool.execute(
        { path: "add.ts", windows: [{ offset: 5, limit: 1 }] },
        exec,
      )) as { text: string };
      expect(anchorRows(result.text).map((row) => row.content)).toEqual(["  const sum = a + b;"]);
      expect(result.text).not.toContain("[widened ");
    });

    expect(calls).toEqual([]);
    expect(auditRecords()).toContainEqual(
      expect.objectContaining({
        file: "add.ts",
        outcome: "refused",
        reason: "toggle_off",
        rung: "env",
      }),
    );
  });

  it("returns the exact read when no provider is injected", async () => {
    const dir = await tempDir("dsh-read-expansion-none-");
    await writeFile(join(dir, "add.ts"), SOURCE, "utf-8");
    const { exec } = makeExec(dir);
    const tool = buildReadTool(deps);

    const result = (await tool.execute(
      { path: "add.ts", windows: [{ offset: 5, limit: 1 }] },
      exec,
    )) as { text: string };

    expect(anchorRows(result.text).map((row) => row.content)).toEqual(["  const sum = a + b;"]);
    expect(result.text).not.toContain("[widened ");
  });

  it("degrades to the exact read when the grammar is unavailable, without throwing", async () => {
    const dir = await tempDir("dsh-read-expansion-absent-");
    await writeFile(join(dir, "declined.ts"), SOURCE, "utf-8");
    const { exec } = makeExec(dir);
    const declining: SpanProvider = {
      enclosingSpan: async () => ({ refusal: "grammar_unavailable", language: "typescript" }),
    };
    const tool = buildReadTool(deps, { spanProvider: declining });

    const result = (await tool.execute(
      { path: "declined.ts", windows: [{ offset: 5, limit: 1 }] },
      exec,
    )) as { text: string };

    expect(anchorRows(result.text).map((row) => row.content)).toEqual(["  const sum = a + b;"]);
    expect(result.text).not.toContain("[widened ");
    expect(auditRecords()).toContainEqual(
      expect.objectContaining({
        file: "declined.ts",
        outcome: "refused",
        reason: "grammar_unavailable",
        language: "typescript",
      }),
    );
  });
});

// Keep the per-session audit markers from a previous evaluation out of this file.
resetReadExpansionLogStateForTests();
