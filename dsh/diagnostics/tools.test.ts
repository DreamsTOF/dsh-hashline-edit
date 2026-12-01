/**
 * The diagnostics tool surface: argument mapping, parsing, anchored snippets, limiting and
 * the guidance every expected failure returns.
 *
 * Each toolchain is replaced by a node fixture that prints the exact bytes the real one
 * prints (cargo's JSON lines, tsc's `--pretty false` text), so every case pins the tool's
 * behaviour without a Rust or a TypeScript toolchain installed.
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

import { shutdownHashStore } from "../../src/hash-store.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import type { FileIO, ToolDependencies } from "../contracts.js";
import type { DiagnosticsResolution, DiagnosticsTool } from "./cli.js";
import { buildDiagnosticsTools, DIAGNOSTICS_TOOL_NAME } from "./tools.js";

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

/** One served row: the anchor, the separator, the line's own text. */
const HASH_ROW = new RegExp(
  "^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{" + HASH_LEN + "})│(.*)$",
);

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-diagnostics-tools-"));
  roots.push(dir);
  return dir;
}

async function writeLines(path: string, lines: readonly string[]): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, lines.join("\n") + "\n");
}

function makeExec(cwd: string, sessionId = "diagnostics-test"): ToolRunContext {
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

/** Write one node fixture and return its path. */
async function fixture(dir: string, name: string, source: string): Promise<string> {
  const script = join(dir, name);
  await writeFile(script, source);
  return script;
}

/** A fixture that prints a fixed payload, optionally failing with a stderr tail. */
async function emittingFixture(
  dir: string,
  name: string,
  payload: string,
  options: { readonly stderr?: string; readonly exitCode?: number } = {},
): Promise<string> {
  const source = [
    `process.stdout.write(${JSON.stringify(payload)});`,
    ...(options.stderr === undefined
      ? []
      : [`process.stderr.write(${JSON.stringify(options.stderr)});`]),
    ...(options.exitCode === undefined ? [] : [`process.exitCode = ${options.exitCode};`]),
    "",
  ].join("\n");
  return fixture(dir, name, source);
}

/** A cargo `compiler-message` record with one primary span. */
function cargoMessage(init: {
  readonly level: string;
  readonly message: string;
  readonly file: string;
  readonly line: number;
  readonly column?: number;
  readonly code?: string;
  readonly label?: string;
}): string {
  return JSON.stringify({
    reason: "compiler-message",
    message: {
      level: init.level,
      message: init.message,
      code: init.code === undefined ? null : { code: init.code },
      spans: [
        {
          file_name: init.file,
          line_start: init.line,
          column_start: init.column ?? 1,
          is_primary: true,
          label: init.label ?? null,
        },
      ],
    },
  });
}

/** One toolchain script, injected so no real toolchain is ever spawned. */
function toolsFor(
  script: string,
  timeoutMs?: number,
  resolve: (tool: DiagnosticsTool, cwd: string) => DiagnosticsResolution = () => ({
    ok: true,
    invocation: { command: process.execPath, prefixArgs: [script], source: script },
  }),
) {
  return buildDiagnosticsTools(deps, {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    resolve,
  });
}

interface RunnableTool {
  execute(args: Record<string, unknown>, exec: ToolRunContext): Promise<{ text: string }>;
}

function toolNamed(
  definitions: ReadonlyArray<{ readonly name: string }>,
  name: string,
): RunnableTool {
  const found = definitions.find((definition) => definition.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found as unknown as RunnableTool;
}

/** The `HASH│content` rows in a result, with their prefixes stripped. */
function rowTexts(text: string): string[] {
  return text
    .split("\n")
    .map((line) => HASH_ROW.exec(line))
    .filter((match) => match !== null)
    .map((match) => match[2] ?? "");
}

/** The blank-line separated sections of a result. */
function sections(text: string): string[] {
  return text.split("\n\n");
}

describe("diagnostics registration", () => {
  it("registers the single diagnostics tool", () => {
    expect(buildDiagnosticsTools(deps).map((definition) => definition.name)).toEqual([
      DIAGNOSTICS_TOOL_NAME,
    ]);
  });

  it("refuses an unknown toolchain in the schema", async () => {
    const dir = await tempDir();
    const tool = toolNamed(buildDiagnosticsTools(deps), DIAGNOSTICS_TOOL_NAME);
    await expect(tool.execute({ tool: "eslint" }, makeExec(dir))).rejects.toThrow(
      /must be one of \["cargo-check","cargo-clippy","tsc"\]/u,
    );
    await expect(tool.execute({}, makeExec(dir))).rejects.toThrow(
      /missing required property "tool"/u,
    );
  });
});

describe("cargo output as anchored rows", () => {
  const LINES = ["one", "two", "three", "four", "five", "six", "seven"];

  it("serves the window around the reported line and marks it in the header", async () => {
    const project = await tempDir();
    await writeLines(join(project, "crates", "x", "src", "queue.rs"), LINES);
    const argvFile = join(project, "argv.json");
    const script = await fixture(
      project,
      "cargo.mjs",
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));`,
        `process.stdout.write(${JSON.stringify(
          cargoMessage({
            level: "error",
            message: "mismatched types",
            file: "crates/x/src/queue.rs",
            line: 4,
            column: 9,
            code: "E0308",
            label: "expected `u32`, found `&str`",
          }) + "\n",
        )});`,
        'process.stderr.write("   Compiling x v0.1.0\\n");',
        "",
      ].join("\n"),
    );
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(project),
    );

    expect(sections(outcome.text)).toHaveLength(2);
    expect(sections(outcome.text)[0]).toMatch(
      /^1 diagnostic \(1 error, 0 warnings\) from cargo-check in /u,
    );

    const block = sections(outcome.text)[1] ?? "";
    const blockLines = block.split("\n");
    expect(blockLines[0]).toBe("error[E0308] mismatched types — crates/x/src/queue.rs:4:9");
    expect(blockLines[1]).toBe("  expected `u32`, found `&str`");
    expect(rowTexts(block)).toEqual(["two", "three", "four", "five", "six"]);
    for (const row of blockLines.filter((line) => HASH_ROW.test(line))) {
      expect(row).not.toContain("—");
    }

    expect(JSON.parse(await fsReadFile(argvFile, "utf8"))).toEqual([
      "check",
      "--message-format=json",
      "--quiet",
    ]);
  });

  it("walks up to the workspace root a cargo path is relative to", async () => {
    const project = await tempDir();
    await writeLines(join(project, "crates", "x", "src", "queue.rs"), LINES);
    const script = await emittingFixture(
      project,
      "cargo.mjs",
      cargoMessage({
        level: "warning",
        message: "unused variable: `y`",
        file: "crates/x/src/queue.rs",
        line: 2,
        column: 7,
        code: "unused_variables",
      }) + "\n",
    );
    const member = join(project, "crates", "x");
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(member),
    );
    expect(outcome.text).toContain("from cargo-check in " + member);
    expect(outcome.text).toContain("— crates/x/src/queue.rs:2:7");
    expect(rowTexts(outcome.text)).toEqual(["one", "two", "three", "four"]);
  });

  it("serves from the cwd argument when one is given", async () => {
    const parent = await tempDir();
    const project = join(parent, "sub");
    await writeLines(join(project, "src", "a.rs"), ["a1", "a2", "a3", "a4", "a5"]);
    const script = await emittingFixture(
      parent,
      "cargo.mjs",
      cargoMessage({
        level: "error",
        message: "cannot find value `q`",
        file: "src/a.rs",
        line: 3,
        column: 5,
        code: "E0425",
      }) + "\n",
    );
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check", cwd: "sub" },
      makeExec(parent),
    );
    expect(outcome.text).toContain("from cargo-check in " + project);
    expect(rowTexts(outcome.text)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  });
});

describe("limiting and clamping", () => {
  const LINES = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

  it("serves only maxDiagnostics and says how many were held back", async () => {
    const project = await tempDir();
    await writeLines(join(project, "src", "a.rs"), LINES);
    const payload =
      [
        cargoMessage({ level: "error", message: "first", file: "src/a.rs", line: 1 }),
        cargoMessage({ level: "error", message: "second", file: "src/a.rs", line: 2 }),
        cargoMessage({ level: "error", message: "third", file: "src/a.rs", line: 3 }),
      ].join("\n") + "\n";
    const script = await emittingFixture(project, "cargo.mjs", payload);
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check", maxDiagnostics: 1 },
      makeExec(project),
    );

    expect(sections(outcome.text)).toHaveLength(3);
    expect(sections(outcome.text)[0]).toMatch(/^3 diagnostics \(3 errors, 0 warnings\)/u);
    expect(sections(outcome.text)[2]).toBe(
      "_Showing the first 1 of 3 diagnostics; raise `maxDiagnostics` for the rest._",
    );
    expect(outcome.text.match(/— src\/a\.rs:/gu)).toHaveLength(1);
  });

  it("clamps contextLines to its 1-10 range instead of refusing", async () => {
    const project = await tempDir();
    await writeLines(join(project, "src", "a.rs"), LINES);
    const script = await emittingFixture(
      project,
      "cargo.mjs",
      cargoMessage({ level: "error", message: "boom", file: "src/a.rs", line: 5 }) + "\n",
    );
    const narrow = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check", contextLines: 0 },
      makeExec(project),
    );
    expect(rowTexts(narrow.text)).toEqual(["four", "five", "six"]);

    const wide = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check", contextLines: 99 },
      makeExec(project),
    );
    expect(rowTexts(wide.text)).toEqual(LINES);
  });
});

describe("skipped diagnostics", () => {
  it("counts an unreadable file and a stale line instead of guessing", async () => {
    const project = await tempDir();
    await writeLines(join(project, "src", "a.rs"), ["one", "two", "three"]);
    const payload =
      [
        cargoMessage({ level: "error", message: "kept", file: "src/a.rs", line: 2 }),
        cargoMessage({ level: "error", message: "absent", file: "src/missing.rs", line: 1 }),
        cargoMessage({ level: "error", message: "stale", file: "src/a.rs", line: 99 }),
      ].join("\n") + "\n";
    const script = await emittingFixture(project, "cargo.mjs", payload);
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(project),
    );

    expect(sections(outcome.text)[0]).toMatch(/^3 diagnostics \(3 errors, 0 warnings\)/u);
    expect(outcome.text).toContain("_2 diagnostics skipped:");
    expect(outcome.text).toContain("— src/a.rs:2:1");
    expect(outcome.text).not.toContain("— src/missing.rs:");
    expect(rowTexts(outcome.text)).toEqual(["one", "two", "three"]);
  });
});

describe("tsc output as anchored rows", () => {
  it("serves each diagnostic with its indented detail", async () => {
    const project = await tempDir();
    await writeFile(join(project, "tsconfig.json"), "{}\n");
    await writeLines(join(project, "src", "a.ts"), [
      "const a = 1;",
      'const b: number = "nope";',
      "export { a, b };",
    ]);
    const payload = [
      "src/a.ts(2,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "  The expected type comes from property 'b' which is declared here.",
      "",
    ].join("\n");
    const script = await emittingFixture(project, "tsc.mjs", payload);
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "tsc" },
      makeExec(project),
    );

    const block = sections(outcome.text)[1] ?? "";
    expect(block.split("\n")[0]).toBe(
      "error[TS2322] Type 'string' is not assignable to type 'number'. — src/a.ts:2:7",
    );
    expect(block).toContain("  The expected type comes from property 'b' which is declared here.");
    expect(rowTexts(block)).toEqual([
      "const a = 1;",
      'const b: number = "nope";',
      "export { a, b };",
    ]);
  });

  it("reports a missing tsconfig as guidance before spawning", async () => {
    const project = await tempDir();
    const script = await emittingFixture(project, "tsc.mjs", "");
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "tsc" },
      makeExec(project),
    );
    expect(outcome.text).toContain("No tsconfig.json or jsconfig.json was found");
    expect(outcome.text).toContain("tsconfig.json");
  });
});

describe("expected failures are guidance", () => {
  it("reports a missing toolchain", async () => {
    const project = await tempDir();
    const tools = buildDiagnosticsTools(deps, {
      resolve: () => ({ ok: false, problem: "no cargo executable was found on PATH" }),
    });
    const outcome = await toolNamed(tools, DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(project),
    );
    expect(outcome.text).toContain("cargo-check is unavailable");
    expect(outcome.text).toContain("no cargo executable was found on PATH");
    expect(outcome.text).toContain("rustup");
  });

  it("falls back to the last lines of unparseable output", async () => {
    const project = await tempDir();
    const noise: string[] = [];
    for (let index = 1; index <= 60; index += 1) {
      noise.push(`garbage-${String(index).padStart(2, "0")}`);
    }
    const script = await emittingFixture(project, "noise.mjs", noise.join("\n") + "\n");
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(project),
    );
    expect(outcome.text).toContain("printed no diagnostics this tool could parse");
    expect(outcome.text).toContain("Last lines of stdout:");
    expect(outcome.text).toContain("garbage-60");
    expect(outcome.text).not.toContain("garbage-20");
  });

  it("reports a non-zero exit with its stderr tail", async () => {
    const project = await tempDir();
    const script = await emittingFixture(project, "broken.mjs", "", {
      stderr: 'error: could not compile `x` (bin "x") due to 1 previous error\n',
      exitCode: 101,
    });
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-clippy" },
      makeExec(project),
    );
    expect(outcome.text).toContain("cargo-clippy exited with code 101");
    expect(outcome.text).toContain("Last lines of stderr:");
    expect(outcome.text).toContain("could not compile");
  });

  it("reports a clean run as clean", async () => {
    const project = await tempDir();
    const script = await emittingFixture(project, "quiet.mjs", "");
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(project),
    );
    expect(outcome.text).toBe(`cargo-check reported no diagnostics in ${project}.`);
  });

  it("reports a project directory that is not a directory", async () => {
    const project = await tempDir();
    const script = await emittingFixture(project, "cargo.mjs", "");
    const outcome = await toolNamed(toolsFor(script), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check", cwd: "missing" },
      makeExec(project),
    );
    expect(outcome.text).toContain("is not a readable directory");
  });

  it("stops a run that passes its deadline", async () => {
    const project = await tempDir();
    const script = await fixture(project, "slow.mjs", "setInterval(() => {}, 1000);\n");
    const outcome = await toolNamed(toolsFor(script, 200), DIAGNOSTICS_TOOL_NAME).execute(
      { tool: "cargo-check" },
      makeExec(project),
    );
    expect(outcome.text).toContain("did not finish within 200 ms");
  });
});
