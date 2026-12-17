/**
 * The rg tool surface: argument admission, the rg result to canonical value mapping, the guidance
 * every expected failure returns, the rendered text and the search-card metadata — plus a real
 * `rg` end-to-end case that proves the spawn path against this machine's ripgrep.
 *
 * Every expected state (no rg, a rejected pattern, the deadline, a capture overflow) is asserted as
 * a successful result carrying text, because that is the contract: a search tool whose environment
 * is missing is guidance, not a broken toolset.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ToolResult, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterAll, describe, expect, it } from "vitest";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import { buildRgCommand, parseRgArgs } from "./command.js";
import {
  resolveRgInvocation,
  type RgInvocation,
  type RgRunOptions,
  type RgRunResult,
} from "./cli.js";
import { buildRgTool, RG_TOOL_NAME, type RgToolOptions } from "./tools.js";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-rg-tools-"));
  roots.push(dir);
  return dir;
}

/** The execution context shape the plugin's tools read: the live directory comes from the service. */
function makeExec(cwd: string, signal: AbortSignal = new AbortController().signal): ToolRunContext {
  return {
    signal,
    agent: {
      id: "rg-tool-test",
      session: { id: "rg-tool-session", header: { cwd } },
      ctx: { get: (key: string) => (key === "workingDirectory" ? { get: () => cwd } : undefined) },
    },
  } as unknown as ToolRunContext;
}

/** One `rg --json` match record, framed exactly as ripgrep prints it. */
function matchRecord(file: string, lineNumber: number, line: string): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: file },
      lines: { text: line + "\n" },
      line_number: lineNumber,
      absolute_offset: 0,
      submatches: [],
    },
  });
}

/** A finished run with the flags a case cares about. */
function runResult(init: Partial<RgRunResult> & Pick<RgRunResult, "code">): RgRunResult {
  return { stdout: "", stderr: "", timedOut: false, overflow: false, ...init };
}

const INVOCATION: RgInvocation = { command: "rg", prefixArgs: [], source: "rg" };

interface RecordedCall {
  readonly invocation: RgInvocation;
  readonly args: readonly string[];
  readonly options: RgRunOptions;
}

interface Harness {
  readonly calls: RecordedCall[];
  run(args: unknown, cwd: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
}

/** A tool over a recording fake runner; `result` may throw to simulate a launch failure. */
function harness(
  resolution: ReturnType<typeof resolveRgInvocation>,
  result: RgRunResult | Error,
): Harness {
  const calls: RecordedCall[] = [];
  const tool = buildRgTool({
    resolveRg: () => resolution,
    run: async (invocation, args, options) => {
      calls.push({ invocation, args, options });
      if (result instanceof Error) throw result;
      return result;
    },
  });
  return {
    calls,
    run: async (args, cwd, signal) =>
      (await tool.execute(args, makeExec(cwd, signal))) as Record<string, unknown>,
  };
}

/** Render one canonical value through the tool's own renderer. */
function renderOf(value: unknown, options: RgToolOptions = {}): string {
  const tool = buildRgTool(options);
  const blocks = tool.output.render({ pattern: "x" }, value as never) as Array<{
    type?: string;
    text?: unknown;
  }>;
  return String(blocks[0]?.text ?? "");
}

/** The metadata projection of one canonical value. */
function metaOf(value: unknown): unknown {
  const tool = buildRgTool();
  const project = tool.output.presentationMeta;
  if (project === undefined) throw new Error("rg must declare presentationMeta");
  return project({ pattern: "x" }, value as never);
}

const OK: ReturnType<typeof resolveRgInvocation> = { ok: true, invocation: INVOCATION };

describe("rg tool definition", () => {
  it("overlaps independent searches and isolates their outputs", async () => {
    const gate = Promise.withResolvers<void>();
    let started = 0;
    const search = buildRgTool({
      resolveRg: () => OK,
      run: async () => {
        const id = ++started;
        if (started === 2) gate.resolve();
        await gate.promise;
        return runResult({ code: 0, stdout: matchRecord("a.ts", id, String(id)) + "\n" });
      },
    });
    expect(search.isConcurrencySafe?.({ pattern: "x" })).toBe(true);
    expect(search.isConcurrencySafe?.({})).toBe(false);
    const results = await Promise.all(
      ["1", "2"].map((pattern) => search.execute({ pattern }, makeExec(process.cwd()))),
    );
    expect(results[0]).toMatchObject({ matches: [{ line: "1" }] });
    expect(results[1]).toMatchObject({ matches: [{ line: "2" }] });
  });

  it("registers under the rg name with a cooperative budget above the spawn budget", () => {
    const tool = buildRgTool();
    expect(tool.name).toBe(RG_TOOL_NAME);
    expect(tool.name).toBe("rg");
    expect(tool.timeoutMs).toBe(35_000);
  });

  it("presents the pending call as the shared search card", () => {
    const view = buildRgTool().presentCall?.({
      pattern: "alpha",
      path: "src",
      include: "*.ts",
    }) as {
      card?: string;
      title?: string;
      kind?: string;
    };
    expect(view.card).toBe("generic");
    expect(view.kind).toBe("search");
    expect(view.title).toBe("Rg alpha in src (*.ts)");
  });
});

describe("rg execution", () => {
  it("maps rg's JSON into the host grep's value and asks the documented argv", async () => {
    const dir = await tempDir();
    const stdout = [matchRecord("./a.ts", 3, "alpha"), matchRecord("b.ts", 7, "beta")].join("\n");
    const fake = harness(OK, runResult({ code: 0, stdout }));

    const value = await fake.run({ pattern: "alpha", include: "*.ts", ignoreCase: true }, dir);

    expect(value).toEqual({
      matches: [
        { path: "a.ts", lineNumber: 3, line: "alpha" },
        { path: "b.ts", lineNumber: 7, line: "beta" },
      ],
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.args).toEqual(
      buildRgCommand(parseRgArgs({ pattern: "alpha", include: "*.ts", ignoreCase: true })),
    );
    expect(fake.calls[0]?.options.cwd).toBe(dir);
    expect(renderOf(value)).toBe("Found 2 matches\n\na.ts\nLine 3: alpha\n\nb.ts\nLine 7: beta");
    expect(metaOf(value)).toEqual({
      shape: "matches",
      files: [
        { path: "a.ts", matches: [{ lineNumber: 3, line: "alpha" }] },
        { path: "b.ts", matches: [{ lineNumber: 7, line: "beta" }] },
      ],
      truncated: false,
      total: 2,
    });
  });

  it("returns the host's no-match state for ripgrep's exit 1", async () => {
    const dir = await tempDir();
    const value = await harness(OK, runResult({ code: 1 })).run({ pattern: "absent" }, dir);
    expect(value).toEqual({ matches: [] });
    expect(renderOf(value)).toBe("No matches found");
  });

  it("reports a missing rg as install guidance without running anything", async () => {
    const dir = await tempDir();
    const fake = harness(
      { ok: false, problem: "no rg executable was found on PATH" },
      runResult({ code: 0 }),
    );
    const value = await fake.run({ pattern: "alpha" }, dir);
    expect(fake.calls).toHaveLength(0);
    expect(String(value.note)).toContain("rg could not run: no rg executable was found on PATH");
    expect(String(value.note)).toContain("rgPath");
    expect(renderOf(value)).toBe(String(value.note));
    expect(metaOf(value)).toMatchObject({ shape: "matches", total: 0, failed: true });
  });

  it("reports a rejected pattern from stderr as text guidance", async () => {
    const dir = await tempDir();
    const value = await harness(
      OK,
      runResult({ code: 2, stderr: "regex parse error:\n    (\n    ^\nerror: unclosed group\n" }),
    ).run({ pattern: "(" }, dir);
    expect(String(value.note)).toContain("rg exited with code 2:");
    expect(String(value.note)).toContain("regex parse error");
    expect(metaOf(value)).toMatchObject({ failed: true });
  });

  it("reports the deadline and the capture budget as text", async () => {
    const dir = await tempDir();
    const timedOut = await harness(OK, runResult({ code: null, timedOut: true })).run(
      { pattern: "x" },
      dir,
    );
    expect(String(timedOut.note)).toContain("stopped after 30000 ms");
    const overflow = await harness(OK, runResult({ code: 0, overflow: true })).run(
      { pattern: "x" },
      dir,
    );
    expect(String(overflow.note)).toContain("8 MB capture budget");
  });

  it("reports a launch failure as text guidance", async () => {
    const dir = await tempDir();
    const value = await harness(OK, new Error("spawn rg ENOENT")).run({ pattern: "x" }, dir);
    expect(String(value.note)).toContain("could not start");
    expect(String(value.note)).toContain("spawn rg ENOENT");
  });

  it("surfaces caller cancellation as an abort", async () => {
    const dir = await tempDir();
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    const fake = harness(OK, new Error("killed by signal"));
    await expect(fake.run({ pattern: "x" }, dir, controller.signal)).rejects.toThrow(
      /caller cancelled/u,
    );
  });

  it("refuses an empty pattern before running rg", async () => {
    const dir = await tempDir();
    const fake = harness(OK, runResult({ code: 0 }));
    await expect(fake.run({ pattern: "" }, dir)).rejects.toThrow(
      /pattern must be a non-empty string/u,
    );
    expect(fake.calls).toHaveLength(0);
  });

  it("narrows a replayed card back to the search view and drops guidance metadata", async () => {
    const value = {
      matches: [{ path: "a.ts", lineNumber: 1, line: "alpha" }],
    };
    const tool = buildRgTool();
    const view = tool.presentResult?.({ pattern: "x" }, {
      isError: false,
      meta: metaOf(value),
    } as unknown as ToolResult);
    expect(view).toEqual({
      card: "search",
      shape: "matches",
      files: [{ path: "a.ts", matches: [{ lineNumber: 1, line: "alpha" }] }],
      truncated: false,
      total: 1,
    });
    const failed = await harness({ ok: false, problem: "none" }, runResult({ code: 0 })).run(
      { pattern: "x" },
      ".",
    );
    expect(
      tool.presentResult?.({ pattern: "x" }, {
        isError: false,
        meta: metaOf(failed),
      } as unknown as ToolResult),
    ).toBeUndefined();
  });
});

describe("rg end to end over the real rg", () => {
  it("finds matches in the working directory with the include filter", async () => {
    const resolution = resolveRgInvocation();
    if (!resolution.ok) {
      // WHY skip rather than fail: the seam's test suite is the injected runner above; this case
      // exists to prove the real spawn, which only a machine with ripgrep can prove.
      expect(resolution.problem).toContain("no rg executable");
      return;
    }
    const dir = await tempDir();
    await writeFile(join(dir, "a.ts"), "alpha\nbeta\n", "utf-8");
    await writeFile(join(dir, "b.md"), "alpha\n", "utf-8");
    const tool = buildRgTool();

    const value = (await tool.execute({ pattern: "alpha", include: "*.ts" }, makeExec(dir))) as {
      matches: { path: string; lineNumber: number; line: string }[];
    };
    expect(value.matches).toEqual([{ path: "a.ts", lineNumber: 1, line: "alpha" }]);
    expect(renderOf(value)).toBe("Found 1 match\n\na.ts\nLine 1: alpha");

    const none = (await tool.execute({ pattern: "gamma" }, makeExec(dir))) as {
      matches: unknown[];
    };
    expect(none.matches).toEqual([]);
  });
});

describe("anchored rg values", () => {
  it("declares the served anchor as an optional match field", () => {
    const schema = buildRgTool().output.schema as {
      properties: { matches: { items: { properties: Record<string, unknown> } } };
    };
    expect(schema.properties.matches.items.properties.hash).toEqual({ type: "string" });
    expect(schema.properties.matches.items.properties.line).toMatchObject({ type: "string" });
  });

  it("validates the projected value against its own schema, as the host pipeline does", () => {
    const tool = buildRgTool();
    const projected = {
      matches: [{ path: "a.ts", lineNumber: 3, line: "alpha", hash: "abc" }],
      note: "guidance",
    };
    expect(validateJsonSchemaValue(tool.output.schema, projected as never, "value")).toEqual([]);
    const badHash = {
      matches: [{ path: "a.ts", lineNumber: 3, line: "alpha", hash: 7 }],
    };
    expect(validateJsonSchemaValue(tool.output.schema, badHash as never, "value")).not.toEqual([]);
    const extraField = {
      matches: [{ path: "a.ts", lineNumber: 3, line: "alpha", anchor: "abc" }],
    };
    expect(validateJsonSchemaValue(tool.output.schema, extraField as never, "value")).not.toEqual(
      [],
    );
  });

  it("renders the shared search page when every match carries its anchor", () => {
    const value = {
      matches: [
        { path: "a.ts", lineNumber: 3, line: "alpha", hash: "abc" },
        { path: "a.ts", lineNumber: 9, line: "gamma", hash: "xyz" },
        { path: "b.ts", lineNumber: 1, line: "beta", hash: "Q1z" },
      ],
    };
    expect(renderOf(value)).toBe(
      "[Bash search (anchors)]\n[a.ts (2 matches)]\nabc│alpha\nxyz│gamma\n[b.ts (1 match)]\nQ1z│beta",
    );
    // The card keeps its own line-numbered view; the anchor never leaks into it.
    expect(metaOf(value)).toEqual({
      shape: "matches",
      files: [
        {
          path: "a.ts",
          matches: [
            { lineNumber: 3, line: "alpha" },
            { lineNumber: 9, line: "gamma" },
          ],
        },
        { path: "b.ts", matches: [{ lineNumber: 1, line: "beta" }] },
      ],
      truncated: false,
      total: 3,
    });
  });

  it("falls back to the line-numbered page when an anchor is missing anywhere", () => {
    const partial = {
      matches: [
        { path: "a.ts", lineNumber: 3, line: "alpha", hash: "abc" },
        { path: "a.ts", lineNumber: 9, line: "gamma" },
      ],
    };
    expect(renderOf(partial)).toBe("Found 2 matches\n\na.ts\nLine 3: alpha\nLine 9: gamma");

    const anchored = {
      matches: [{ path: "a.ts", lineNumber: 1, line: "only", hash: "Q1z" }],
    };
    expect(renderOf(anchored)).toBe("[Bash search (anchors)]\n[a.ts (1 match)]\nQ1z│only");
  });
});

describe("native output format", () => {
  it("uses a native description that promises no anchors and keeps the anchored one", () => {
    const anchored = buildRgTool().description;
    const native = buildRgTool({ outputFormat: "native" }).description;
    expect(native).not.toBe(anchored);
    expect(anchored).toContain("HASH│content");
    expect(anchored).toContain("served and leased");
    expect(native).toContain("grouped by file");
    expect(native).toContain("serves no hash anchors");
    expect(native).toContain("old_string");
    expect(native).toContain("apply_patch");
    expect(native).toContain("`read`");
    expect(native).not.toContain("HASH│content");
    expect(native).not.toContain("served and leased");
  });

  it("ignores served anchors and always renders the line-numbered text", () => {
    const value = {
      matches: [
        { path: "a.ts", lineNumber: 3, line: "alpha", hash: "abc" },
        { path: "a.ts", lineNumber: 9, line: "gamma", hash: "xyz" },
        { path: "b.ts", lineNumber: 1, line: "beta", hash: "Q1z" },
      ],
    };
    expect(renderOf(value, { outputFormat: "native" })).toBe(
      "Found 3 matches\n\na.ts\nLine 3: alpha\nLine 9: gamma\n\nb.ts\nLine 1: beta",
    );
    expect(renderOf(value)).toBe(
      "[Bash search (anchors)]\n[a.ts (2 matches)]\nabc│alpha\nxyz│gamma\n[b.ts (1 match)]\nQ1z│beta",
    );
    const partial = {
      matches: [
        { path: "a.ts", lineNumber: 3, line: "alpha", hash: "abc" },
        { path: "a.ts", lineNumber: 9, line: "gamma" },
      ],
    };
    expect(renderOf(partial, { outputFormat: "native" })).toBe(
      "Found 2 matches\n\na.ts\nLine 3: alpha\nLine 9: gamma",
    );
    expect(renderOf({ matches: [], note: "rg stopped" }, { outputFormat: "native" })).toBe(
      "rg stopped",
    );
  });
});
