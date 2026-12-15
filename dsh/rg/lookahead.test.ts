/**
 * Negative-lookahead preprocessing for the `rg` tool.
 *
 * Unit coverage for the pure parser/filter (pattern grammar, occurrence semantics, ignoreCase,
 * fixedStrings/wordMatch skip, unsupported lookarounds) plus tool-level cases proving the
 * command receives the prefix pattern, matches are filtered by the original line text, and an
 * empty filtered result is `{ matches: [] }` — never a regex error or a note.
 *
 * @module dsh-hashline-edit/dsh/rg/lookahead.test
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { RgInvocation, RgRunOptions, RgRunResult } from "./cli.js";
import { resolveRgInvocation } from "./cli.js";
import {
  filterLookaheadMatches,
  parseNegativeLookahead,
  planNegativeLookahead,
} from "./lookahead.js";
import { buildRgTool } from "./tools.js";
import type { ToolDependencies } from "../contracts.js";
import { createLocalFileIO } from "../fs.js";
import { createShellHooks, defaultShellHookDeps } from "../shell-hook.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { loadLeases } from "../../src/served-session/index.js";
import { resolveTarget } from "../../src/fs-write.js";

const roots: string[] = [];

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-rg-lookahead-"));
  roots.push(dir);
  return dir;
}

function makeExec(cwd: string): ToolRunContext {
  return {
    signal: new AbortController().signal,
    agent: {
      id: "rg-lookahead-test",
      session: { id: "rg-lookahead-session", header: { cwd } },
      ctx: { get: (key: string) => (key === "workingDirectory" ? { get: () => cwd } : undefined) },
    },
  } as unknown as ToolRunContext;
}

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

interface RecordedCall {
  readonly args: readonly string[];
  readonly options: RgRunOptions;
}

const INVOCATION: RgInvocation = { command: "rg", prefixArgs: [], source: "rg" };

/** One rg tool over a recording fake runner that prints the given lines as matches. */
function harness(
  lines: readonly string[],
  file = "./a.ts",
): {
  calls: RecordedCall[];
  run(args: unknown, cwd: string): Promise<Record<string, unknown>>;
} {
  const calls: RecordedCall[] = [];
  const stdout = lines.map((line, index) => matchRecord(file, index + 1, line)).join("\n");
  const tool = buildRgTool({
    resolveRg: () => ({ ok: true, invocation: INVOCATION }),
    run: async (_invocation, args, options) => {
      calls.push({ args, options });
      return { stdout, stderr: "", code: 0, timedOut: false, overflow: false } as RgRunResult;
    },
  });
  return {
    calls,
    run: async (args, cwd) => (await tool.execute(args, makeExec(cwd))) as Record<string, unknown>,
  };
}

describe("negative-lookahead pattern parsing", () => {
  it("parses a prefix with one or more literal suffixes", () => {
    expect(parseNegativeLookahead("foo(?!bar)")).toEqual({ prefix: "foo", suffixes: ["bar"] });
    expect(parseNegativeLookahead("foo(?!bar|baz|Qux_1)")).toEqual({
      prefix: "foo",
      suffixes: ["bar", "baz", "Qux_1"],
    });
    expect(parseNegativeLookahead("A_1(?!b2)")).toEqual({ prefix: "A_1", suffixes: ["b2"] });
  });

  it("accepts the documented size bounds and rejects one past them", () => {
    const prefixMax = "p".repeat(128);
    const suffixMax = "s".repeat(64);
    expect(parseNegativeLookahead(`${prefixMax}(?!${suffixMax})`)).toBeDefined();
    expect(parseNegativeLookahead(`${prefixMax}p(?!${suffixMax})`)).toBeUndefined();
    expect(parseNegativeLookahead(`${prefixMax}(?!${suffixMax}s)`)).toBeUndefined();
    const sixteen = Array.from({ length: 16 }, (_, index) => `s${index}`).join("|");
    const seventeen = Array.from({ length: 17 }, (_, index) => `s${index}`).join("|");
    expect(parseNegativeLookahead(`foo(?!${sixteen})`)).toBeDefined();
    expect(parseNegativeLookahead(`foo(?!${seventeen})`)).toBeUndefined();
  });

  it("leaves every other lookaround and regex construct alone", () => {
    const unsupported = [
      "foo(?=bar)",
      "foo(?<!bar)",
      "(?<!foo)bar",
      "(?<=foo)bar",
      "(?!foo)bar",
      "foo(?!bar)+",
      "foo(?!bar){2}",
      "foo(?!b.r)",
      "foo(?!bar|)",
      "foo(?!)",
      "foo(?!bar|baz",
      "foo(?!bar).*",
      "(?:foo)(?!bar)",
      "foo(?!bar)\\1",
      "^foo(?!bar)",
      "foo(?!bar)$",
      "foo\\-bar",
      "foo bar(?!baz)",
      "foo(?!bar-baz)",
      "foo(?!bar | baz)",
      "no-lookahead",
    ];
    for (const pattern of unsupported) {
      expect(parseNegativeLookahead(pattern), pattern).toBeUndefined();
      expect(planNegativeLookahead({ pattern }), pattern).toBeUndefined();
    }
  });
});

describe("negative-lookahead translation and filtering", () => {
  it("keeps a line only when one prefix occurrence is not followed by any suffix", () => {
    const plan = planNegativeLookahead({ pattern: "foo(?!bar|baz)" });
    expect(plan?.searchPattern).toBe("foo");
    expect(plan?.accepts("foo")).toBe(true);
    expect(plan?.accepts("foo bar")).toBe(true);
    expect(plan?.accepts("foobar")).toBe(false);
    expect(plan?.accepts("foobaz")).toBe(false);
    expect(plan?.accepts("xfoobarbaz")).toBe(false);
    expect(plan?.accepts("xfoobar foo")).toBe(true);
    expect(plan?.accepts("foobarfoo")).toBe(true);
    expect(plan?.accepts("")).toBe(false);
  });

  it("checks every occurrence, including overlapping prefixes", () => {
    const plan = planNegativeLookahead({ pattern: "a(?!b)" });
    expect(plan?.accepts("ab")).toBe(false);
    expect(plan?.accepts("aab")).toBe(true);
    expect(plan?.accepts("aba")).toBe(true);
    expect(plan?.accepts("abab")).toBe(false);
  });

  it("folds an all-lowercase pattern under ripgrep's smart-case when ignoreCase is omitted", () => {
    const plan = planNegativeLookahead({ pattern: "foo(?!bar)" });
    expect(plan?.accepts("foo")).toBe(true);
    expect(plan?.accepts("FOO")).toBe(true);
    expect(plan?.accepts("fooBAR")).toBe(false);
    expect(plan?.accepts("FOOBAR")).toBe(false);
    expect(plan?.accepts("xFOObar foo")).toBe(true);
  });

  it("stays case-sensitive under smart-case when the pattern carries an uppercase letter", () => {
    const plan = planNegativeLookahead({ pattern: "foo(?!Bar)" });
    expect(plan?.accepts("foo")).toBe(true);
    expect(plan?.accepts("FOO")).toBe(false);
    expect(plan?.accepts("fooBar")).toBe(false);
    expect(plan?.accepts("fooBAR")).toBe(true);
    expect(plan?.accepts("foobar")).toBe(true);
  });

  it("stays case-sensitive when ignoreCase is explicitly false", () => {
    const plan = planNegativeLookahead({ pattern: "foo(?!bar)", ignoreCase: false });
    expect(plan?.accepts("foo")).toBe(true);
    expect(plan?.accepts("FOO")).toBe(false);
    expect(plan?.accepts("fooBAR")).toBe(true);
    expect(plan?.accepts("FOOBAR")).toBe(false);
  });

  it("folds both prefix and suffixes when ignoreCase is explicitly true", () => {
    const plan = planNegativeLookahead({ pattern: "foo(?!Bar|Baz)", ignoreCase: true });
    expect(plan?.searchPattern).toBe("foo");
    expect(plan?.accepts("FOO")).toBe(true);
    expect(plan?.accepts("foo")).toBe(true);
    expect(plan?.accepts("fooBAR")).toBe(false);
    expect(plan?.accepts("FOObar")).toBe(false);
    expect(plan?.accepts("fooBaz!")).toBe(false);
    expect(plan?.accepts("xFOObar foo")).toBe(true);
  });

  it("skips preprocessing for fixedStrings and wordMatch", () => {
    expect(planNegativeLookahead({ pattern: "foo(?!bar)", fixedStrings: true })).toBeUndefined();
    expect(planNegativeLookahead({ pattern: "foo(?!bar)", wordMatch: true })).toBeUndefined();
    expect(
      planNegativeLookahead({ pattern: "foo(?!bar)", fixedStrings: true, wordMatch: true }),
    ).toBeUndefined();
  });

  it("filters matches without changing any surviving field", () => {
    const plan = planNegativeLookahead({ pattern: "foo(?!bar)" });
    const matches = [
      { path: "a.ts", lineNumber: 1, line: "foobar", hash: "abc" },
      { path: "a.ts", lineNumber: 2, line: "foo", hash: "xyz" },
    ];
    const kept = filterLookaheadMatches(matches, plan);
    expect(kept).toEqual([{ path: "a.ts", lineNumber: 2, line: "foo", hash: "xyz" }]);
    expect(kept[0]).toBe(matches[1]);
    expect(filterLookaheadMatches(matches, undefined)).toEqual(matches);
  });
});

describe("rg tool negative-lookahead integration", () => {
  it("searches the prefix and filters matches by the original line text", async () => {
    const dir = await tempDir();
    const fake = harness(["foobar", "foo", "xfoobaz", "foo-bar", "foofoobar"]);
    const value = await fake.run({ pattern: "foo(?!bar|baz)" }, dir);

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.args).toContain("--regexp=foo");
    expect(fake.calls[0]?.args).not.toContain("--regexp=foo(?!bar|baz)");
    expect(value).toEqual({
      matches: [
        { path: "a.ts", lineNumber: 2, line: "foo" },
        { path: "a.ts", lineNumber: 4, line: "foo-bar" },
        { path: "a.ts", lineNumber: 5, line: "foofoobar" },
      ],
    });
    const tool = buildRgTool();
    expect(validateJsonSchemaValue(tool.output.schema, value as never, "value")).toEqual([]);
  });

  it("uses the translated search under ignoreCase and filters case-insensitively", async () => {
    const dir = await tempDir();
    const fake = harness(["FOOBAR", "foo", "fooBAR", "FOO"]);
    const value = await fake.run({ pattern: "foo(?!bar)", ignoreCase: true }, dir);

    const args = fake.calls[0]?.args ?? [];
    expect(args).toContain("--regexp=foo");
    expect(args).toContain("--ignore-case");
    expect(value).toEqual({
      matches: [
        { path: "a.ts", lineNumber: 2, line: "foo" },
        { path: "a.ts", lineNumber: 4, line: "FOO" },
      ],
    });
  });

  it("matches ripgrep smart-case in the tool filter when ignoreCase is omitted", async () => {
    const dir = await tempDir();
    const fake = harness(["FOO", "FOOBAR", "xFOObar foo", "foo"]);
    const value = await fake.run({ pattern: "foo(?!bar)" }, dir);
    expect(fake.calls[0]?.args).not.toContain("--ignore-case");
    expect(value).toEqual({
      matches: [
        { path: "a.ts", lineNumber: 1, line: "FOO" },
        { path: "a.ts", lineNumber: 3, line: "xFOObar foo" },
        { path: "a.ts", lineNumber: 4, line: "foo" },
      ],
    });
  });

  it("leaves the pattern untouched under fixedStrings or wordMatch", async () => {
    const dir = await tempDir();
    const literal = harness(["foobar", "xfoo"]);
    const fixed = await literal.run({ pattern: "foo(?!bar)", fixedStrings: true }, dir);
    expect(literal.calls[0]?.args).toContain("--regexp=foo(?!bar)");
    expect(literal.calls[0]?.args).toContain("--fixed-strings");
    expect(fixed).toEqual({
      matches: [
        { path: "a.ts", lineNumber: 1, line: "foobar" },
        { path: "a.ts", lineNumber: 2, line: "xfoo" },
      ],
    });

    const words = harness(["foobar", "foo"]);
    const word = await words.run({ pattern: "foo(?!bar)", wordMatch: true }, dir);
    expect(words.calls[0]?.args).toContain("--regexp=foo(?!bar)");
    expect(words.calls[0]?.args).toContain("--word-regexp");
    expect(word).toEqual({
      matches: [
        { path: "a.ts", lineNumber: 1, line: "foobar" },
        { path: "a.ts", lineNumber: 2, line: "foo" },
      ],
    });
  });

  it("passes other lookarounds through to rg unchanged", async () => {
    const dir = await tempDir();
    const fake = harness(["anything"]);
    const value = await fake.run({ pattern: "foo(?=bar)" }, dir);
    expect(fake.calls[0]?.args).toContain("--regexp=foo(?=bar)");
    expect(value).toEqual({ matches: [{ path: "a.ts", lineNumber: 1, line: "anything" }] });
  });

  it("returns an empty match list — not a note — when the filter drops everything", async () => {
    const dir = await tempDir();
    const fake = harness(["foobar", "xfoobar"]);
    const value = await fake.run({ pattern: "foo(?!bar)" }, dir);
    expect(value).toEqual({ matches: [] });
    expect("note" in value).toBe(false);
    const tool = buildRgTool();
    const blocks = tool.output.render({ pattern: "foo(?!bar)" }, value as never) as Array<{
      text?: string;
    }>;
    expect(blocks[0]?.text).toBe("No matches found");
    expect(validateJsonSchemaValue(tool.output.schema, value as never, "value")).toEqual([]);
  });

  it("runs the translated lookahead through the real rg executable", async () => {
    const resolution = resolveRgInvocation();
    if (!resolution.ok) {
      expect(resolution.problem).toContain("no rg executable");
      return;
    }
    const dir = await tempDir();
    await writeFile(join(dir, "a.txt"), "foobar\nfoo\nfoobaz\nxfoobar foo\nfoo-bar\n", "utf-8");
    const value = (await buildRgTool().execute(
      { pattern: "foo(?!bar|baz)", include: "*.txt" },
      makeExec(dir),
    )) as { matches: Array<{ line: string }> };
    expect(value.matches.map((match) => match.line)).toEqual(["foo", "xfoobar foo", "foo-bar"]);
  });

  it("leaves filtered matches for the grep view to anchor and lease", async () => {
    const dir = await tempDir();
    const file = join(dir, "a.txt");
    await writeFile(file, "foobar\nfoo\nfoobaz\n", "utf-8");
    const fake = harness(["foobar", "foo", "foobaz"], "./a.txt");
    const value = await fake.run({ pattern: "foo(?!bar|baz)" }, dir);
    expect(value).toEqual({ matches: [{ path: "a.txt", lineNumber: 2, line: "foo" }] });

    const deps: ToolDependencies = {
      io: createLocalFileIO(),
      sandbox: {} as unknown as ToolDependencies["sandbox"],
    };
    const baseExec = makeExec(dir);
    const exec = {
      ...(baseExec as unknown as Record<string, unknown>),
      callId: "call-rg",
      name: "rg",
      arguments: { pattern: "foo(?!bar|baz)" },
    } as unknown as ToolRunContext;
    const result = {
      isError: false,
      value,
      content: [{ type: "text", text: "raw" }],
    } as never;
    const hooks = createShellHooks(defaultShellHookDeps(deps, () => {}));
    const decision = await hooks.postExecute(exec, result, async () => ({ kind: "accept" }));
    expect(decision.kind).toBe("accept");
    const anchored = (decision as { value?: { matches: Array<{ line: string; hash?: string }> } })
      .value;
    expect(anchored?.matches).toHaveLength(1);
    expect(anchored?.matches[0]?.line).toBe("foo");
    const hash = anchored?.matches[0]?.hash;
    expect(hash).toHaveLength(HASH_LEN);

    const store = await loadHashStore();
    const leases = loadLeases(store, "rg-lookahead-test", await resolveTarget(file));
    expect(leases.map((lease) => lease.anchor)).toEqual([hash]);
  });
});
