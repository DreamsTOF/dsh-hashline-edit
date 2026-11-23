/**
 * The codegraph tool surface: argument mapping, project resolution and the guidance
 * each expected failure returns.
 *
 * The CLI is replaced by a node fixture that echoes its own argv, so every case pins
 * the exact subcommand and flags one call produces without spawning codegraph itself.
 */
import {
  mkdir,
  mkdtemp,
  readFile as fsReadFile,
  readdir as fsReaddir,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterAll, describe, expect, it } from "vitest";

import type { FileIO, ToolDependencies } from "../contracts.js";
import { buildCodegraphTools, CODEGRAPH_TOOL_NAMES } from "./tools.js";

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

/** The fixture CLI: print the arguments it was handed. */
const ARGV_ECHO = "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n";

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-codegraph-tools-"));
  roots.push(dir);
  return dir;
}

async function fixtureCli(): Promise<string> {
  const dir = await tempDir();
  const script = join(dir, "argv-echo.mjs");
  await writeFile(script, ARGV_ECHO);
  return script;
}

/** One fake workspace: a project directory that holds a `.codegraph` index. */
async function project(): Promise<string> {
  const dir = await tempDir();
  await mkdir(join(dir, ".codegraph"));
  await mkdir(join(dir, ".git"));
  return dir;
}

function makeExec(cwd: string, sessionId = "codegraph-test"): ToolRunContext {
  const session = { id: sessionId, header: { cwd } };
  return {
    signal: new AbortController().signal,
    agent: {
      id: sessionId,
      session,
      ctx: {
        get: (key: string) => (key === "workingDirectory" ? { get: () => cwd } : undefined),
      },
    },
  } as unknown as ToolRunContext;
}

interface RunnableTool {
  execute(
    args: Record<string, unknown>,
    exec: ToolRunContext,
  ): Promise<{ text: string; projectPath?: string }>;
}

function toolsFor(script: string, timeoutMs?: number) {
  return buildCodegraphTools(deps, {
    resolution: {
      ok: true,
      invocation: { command: process.execPath, prefixArgs: [script], source: script },
    },
    timeoutMs,
  });
}

function toolNamed(tools: ReturnType<typeof toolsFor>, name: string): RunnableTool {
  const found = tools.find((definition) => definition.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found as unknown as RunnableTool;
}

async function argvOf(
  tools: ReturnType<typeof toolsFor>,
  name: string,
  args: Record<string, unknown>,
  exec: ToolRunContext,
): Promise<string[]> {
  const outcome = await toolNamed(tools, name).execute(args, exec);
  return JSON.parse(outcome.text) as string[];
}

describe("codegraph tools", () => {
  it("registers the eight names in order", async () => {
    const script = await fixtureCli();
    expect(toolsFor(script).map((definition) => definition.name)).toEqual([
      ...CODEGRAPH_TOOL_NAMES,
    ]);
  });

  it("maps explore onto the CLI and forwards the project path", async () => {
    const script = await fixtureCli();
    const dir = await project();
    const tools = toolsFor(script);
    await expect(
      argvOf(tools, "codegraph_explore", { query: "alpha beta", maxFiles: 2 }, makeExec(dir)),
    ).resolves.toEqual(["explore", "alpha beta", "--max-files", "2", "-p", dir]);
  });

  it("maps node symbol and file mode", async () => {
    const script = await fixtureCli();
    const dir = await project();
    const tools = toolsFor(script);
    await expect(
      argvOf(
        tools,
        "codegraph_node",
        { symbol: "alpha", file: "sample.ts", offset: 3, limit: 5, symbolsOnly: true },
        makeExec(dir),
      ),
    ).resolves.toEqual([
      "node",
      "alpha",
      "-f",
      "sample.ts",
      "--offset",
      "3",
      "--limit",
      "5",
      "--symbols-only",
      "-p",
      dir,
    ]);
  });

  it("refuses node without a symbol or a file", async () => {
    const script = await fixtureCli();
    const dir = await project();
    const outcome = await toolNamed(toolsFor(script), "codegraph_node").execute({}, makeExec(dir));
    expect(outcome.text).toContain("needs `symbol` or `file`");
  });

  it("maps the remaining subcommands", async () => {
    const script = await fixtureCli();
    const dir = await project();
    const tools = toolsFor(script);
    const exec = makeExec(dir);
    await expect(
      argvOf(tools, "codegraph_context", { task: "add retry", maxNodes: 7, noCode: true }, exec),
    ).resolves.toEqual(["context", "add retry", "-n", "7", "--no-code", "-p", dir]);
    await expect(
      argvOf(tools, "codegraph_search", { query: "alpha", kind: "function", limit: 5 }, exec),
    ).resolves.toEqual(["query", "alpha", "-k", "function", "-l", "5", "-p", dir]);
    await expect(
      argvOf(tools, "codegraph_callers", { symbol: "alpha", file: "a.ts", limit: 4 }, exec),
    ).resolves.toEqual(["callers", "alpha", "-f", "a.ts", "-l", "4", "-p", dir]);
    await expect(argvOf(tools, "codegraph_callees", { symbol: "alpha" }, exec)).resolves.toEqual([
      "callees",
      "alpha",
      "-p",
      dir,
    ]);
    await expect(
      argvOf(tools, "codegraph_impact", { symbol: "alpha", depth: 3 }, exec),
    ).resolves.toEqual(["impact", "alpha", "-d", "3", "-p", dir]);
    await expect(
      argvOf(tools, "codegraph_implementations", { symbol: "Port", depth: 2 }, exec),
    ).resolves.toEqual(["implementations", "Port", "-d", "2", "-p", dir]);
  });

  it("walks up to the index above a nested session directory", async () => {
    const script = await fixtureCli();
    const dir = await project();
    const nested = join(dir, "src", "app");
    await mkdir(nested, { recursive: true });
    const outcome = await toolNamed(toolsFor(script), "codegraph_search").execute(
      { query: "alpha" },
      makeExec(nested),
    );
    const argv = JSON.parse(outcome.text.slice(0, outcome.text.indexOf("\n\n"))) as string[];
    expect(argv.at(-1)).toBe(dir);
    expect(outcome.text).toContain("(codegraph index:");
  });

  it("reports a missing CLI as guidance, not an error", async () => {
    const dir = await project();
    const tools = buildCodegraphTools(deps, {
      resolution: { ok: false, problem: "no codegraph executable was found on PATH" },
    });
    const outcome = await toolNamed(tools, "codegraph_explore").execute(
      { query: "alpha" },
      makeExec(dir),
    );
    expect(outcome.text).toContain("codegraph is unavailable");
    expect(outcome.text).toContain("no codegraph executable was found on PATH");
  });

  it("reports an unindexed workspace as guidance", async () => {
    const script = await fixtureCli();
    const dir = await tempDir();
    const outcome = await toolNamed(toolsFor(script), "codegraph_explore").execute(
      { query: "alpha" },
      makeExec(dir),
    );
    expect(outcome.text).toContain("No `.codegraph` index");
    expect(outcome.text).toContain("codegraph init");
  });
});
