/**
 * Acceptance tests for the built-in `grep` view (t12): the host search tool's
 * structured matches become the shared anchored search page — `[Bash search
 * (anchors)]`, one `[file (N matches)]` header per file, and `HASH│content` rows —
 * served and leased through the read tool's seam, so the following `edit` needs no
 * re-read.
 *
 * Each case drives the composed `postExecute` listener directly, as the shell-hook
 * tests do. The pass-through contract is the same discipline as the shell view: a
 * failed call, a no-match result, a result over the host's inline match cap, and a
 * result over the host's inline token budget all leave the composed decision
 * untouched and record no lease. A match whose text does not byte-equal the file's
 * governed decode fails the whole serve (no partial grant).
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store under the
 * worker's own temp root.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { PostToolDecision, ToolExecutionResult, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initHasher } from "../src/hashline/hash-identity.js";
import { loadHashStore, shutdownHashStore } from "../src/hash-store.js";
import { loadLeases } from "../src/served-session/index.js";
import { resolveTarget } from "../src/fs-write.js";
import type { SandboxController, ToolDependencies } from "./contracts.js";
import { createLocalFileIO } from "./fs.js";
import type { ToolMetrics } from "./metrics/instrument.js";
import type { OutputFormat } from "./output-format.js";
import {
  GREP_INLINE_MAX_MATCHES,
  GREP_VIEW_MAX_INLINE_TOKENS,
  estimateTextTokens,
  type GrepViewMatch,
} from "./shell-view.js";
import { buildRgTool } from "./rg/tools.js";
import {
  createShellHooks,
  defaultShellHookDeps,
  registerShellHook,
  type ShellHookDeps,
} from "./shell-hook.js";
import { buildEditTool } from "./tools/edit.js";

import { HASH_LEN } from "../src/hashline/alphabet.js";
const roots: string[] = [];
const TEST_SESSION = "grep-view-session";
const HASH_ROW = new RegExp(
  `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│(.*)$`,
);
const SEARCH_BANNER = "[Bash search (anchors)]";

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-grep-view-"));
  roots.push(dir);
  return dir;
}

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

function dependencies(): ToolDependencies {
  return { io: createLocalFileIO(), sandbox };
}

function hookDeps(
  deps: ToolDependencies = dependencies(),
  options?: { outputFormat?: OutputFormat },
): ShellHookDeps {
  return defaultShellHookDeps(deps, () => {}, options);
}

interface ExecOptions {
  cwd: string;
  name?: string;
  args?: unknown;
  parent?: unknown;
}

/** The same execution context shape the shell-hook tests use: agent id is the served key. */
function makeExec(options: ExecOptions): ToolRunContext {
  const session = { id: "session-other", header: { cwd: options.cwd } };
  const agent = {
    id: TEST_SESSION,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => options.cwd } : undefined),
    },
  };
  return {
    callId: "call-grep",
    rootCallId: "call-grep",
    name: options.name ?? "grep",
    arguments: options.args ?? { pattern: "x" },
    signal: new AbortController().signal,
    ...(options.parent === undefined ? {} : { parent: options.parent }),
    agent,
    token: Symbol("grep-view-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

function makeResult(value: unknown, isError = false): Readonly<ToolExecutionResult> {
  if (isError) {
    return {
      isError: true,
      error: { message: "ripgrep failed" },
      content: [{ type: "text", text: "raw" }],
    } as unknown as Readonly<ToolExecutionResult>;
  }
  return {
    isError: false,
    value,
    content: [{ type: "text", text: "raw" }],
  } as unknown as Readonly<ToolExecutionResult>;
}

/** Run the composed listener with a sentinel `next()` decision so pass-through identity is provable. */
async function runHook(
  exec: ToolRunContext,
  value: unknown,
  deps: ShellHookDeps,
  isError = false,
  sentinel?: PostToolDecision,
): Promise<{ decision: PostToolDecision; next: PostToolDecision }> {
  const next: PostToolDecision = sentinel ?? { kind: "accept" };
  const decision = await createShellHooks(deps).postExecute(
    exec,
    makeResult(value, isError),
    async () => next,
  );
  return { decision, next };
}

/** The model-facing text of a content-replacing accept decision. */
function contentText(decision: PostToolDecision): string {
  const content = (decision as { content?: Array<{ type?: string; text?: unknown }> }).content;
  const block = content?.[0];
  if (block === undefined || block.type !== "text" || typeof block.text !== "string") {
    throw new Error("expected an accept decision carrying a text content block");
  }
  return block.text;
}

/** The model-facing text a tool's own renderer produces for one canonical value. */
function renderText(value: unknown): string {
  const tool = buildRgTool();
  const blocks = tool.output.render({ pattern: "x" }, value as never) as Array<{
    type?: string;
    text?: unknown;
  }>;
  return String(blocks[0]?.text ?? "");
}
/** The `HASH│content` rows of a rendered grep page (the banner and headers are chrome). */
function rowsOf(text: string): string[] {
  return text.split("\n").filter((line) => HASH_ROW.test(line));
}

function anchorsOf(rows: readonly string[]): string[] {
  return rows.map((row) => row.replace(HASH_ROW, "$1"));
}

async function leaseAnchors(sessionKey: string, file: string): Promise<string[]> {
  const store = await loadHashStore();
  return loadLeases(store, sessionKey, await resolveTarget(file))
    .map((lease) => lease.anchor)
    .sort();
}

function matchesOf(path: string, lines: string[]): GrepViewMatch[] {
  return lines.map((line, index) => ({ path, lineNumber: index + 1, line }));
}

describe("dsh grep view", () => {
  it("rewrites a grep result into anchored rows a following edit applies", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\ngamma\n", "utf-8");
    const deps = dependencies();

    const { decision } = await runHook(
      makeExec({ cwd: dir, name: "grep" }),
      { matches: matchesOf("sample.ts", ["alpha", "beta", "gamma"]) },
      hookDeps(deps),
    );

    const text = contentText(decision);
    expect(text.split("\n")[0]).toBe(SEARCH_BANNER);
    expect(text).toContain("[sample.ts (3 matches)]");
    const rows = rowsOf(text);
    expect(rows.map((row) => row.replace(HASH_ROW, "$2"))).toEqual(["alpha", "beta", "gamma"]);
    // The canonical match list is untouched (the search card keeps its own view).
    expect((decision as { content?: unknown }).content).toBeDefined();
    expect("value" in decision).toBe(false);

    // Every served row is leased to the same session the next `edit` resolves through.
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual(anchorsOf(rows).sort());

    // No read happened between grep and edit: the served anchor alone applies the edit.
    const anchor = anchorsOf(rows)[1] ?? "";
    await buildEditTool(deps).execute(
      { file: "sample.ts", edits: [{ anchor_from: anchor, anchor_to: anchor, text: "BETA" }] },
      makeExec({ cwd: dir, name: "edit" }),
    );
    expect(await readFile(file, "utf-8")).toBe("alpha\nBETA\ngamma\n");
  });

  it("serves a CRLF file through the same normalized decode as the shell view", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "crlf.txt"), Buffer.from("alpha\r\nbeta\r\n", "utf-8"));

    const { decision } = await runHook(
      makeExec({ cwd: dir }),
      { matches: [{ path: "crlf.txt", lineNumber: 2, line: "beta" }] },
      hookDeps(),
    );

    const rows = rowsOf(contentText(decision));
    expect(rows.map((row) => row.replace(HASH_ROW, "$2"))).toEqual(["beta"]);
  });

  it("keeps first-seen file order, one count header per file, and the singular noun", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "a.ts"), "one\ntwo\n", "utf-8");
    await writeFile(join(dir, "b.ts"), "three\n", "utf-8");

    const { decision } = await runHook(
      makeExec({ cwd: dir }),
      {
        matches: [
          { path: "a.ts", lineNumber: 1, line: "one" },
          { path: "b.ts", lineNumber: 1, line: "three" },
          { path: "a.ts", lineNumber: 2, line: "two" },
        ],
      },
      hookDeps(),
    );

    const text = contentText(decision);
    expect(text).toContain("[a.ts (2 matches)]\n");
    expect(text).toContain("[b.ts (1 match)]\n");
    expect(text.indexOf("[a.ts")).toBeLessThan(text.indexOf("[b.ts"));
  });

  it("passes a no-match result and a failed call through untouched", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), "alpha\n", "utf-8");
    const deps = hookDeps();

    const empty = await runHook(makeExec({ cwd: dir }), { matches: [] }, deps);
    expect(empty.decision).toBe(empty.next);

    const failed = await runHook(makeExec({ cwd: dir }), undefined, deps, true);
    expect(failed.decision).toBe(failed.next);

    // The composed content is not merely equivalent: the same decision object — and so
    // the same text the host's own spill policy still owns — rides back untouched.
    const sentinel: PostToolDecision = {
      kind: "accept",
      content: [{ type: "text", text: "No matches found" }],
    };
    const verbatim = await runHook(makeExec({ cwd: dir }), { matches: [] }, deps, false, sentinel);
    expect(verbatim.decision).toBe(sentinel);
    expect(contentText(verbatim.decision)).toBe("No matches found");
  });

  it("passes a result over the host inline match cap through without leasing", async () => {
    const dir = await tempDir();
    const file = join(dir, "many.txt");
    const lines = Array.from(
      { length: GREP_INLINE_MAX_MATCHES + 1 },
      (_, index) => `line ${index}`,
    );
    await writeFile(file, `${lines.join("\n")}\n`, "utf-8");

    const { decision, next } = await runHook(
      makeExec({ cwd: dir }),
      { matches: matchesOf("many.txt", lines) },
      hookDeps(),
    );

    expect(decision).toBe(next);
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
  });

  it("passes an over-budget result through without leasing (and accepts the exact budget)", async () => {
    const dir = await tempDir();

    // The budget is the host policy's own price for the rendered text: ceil(chars / 4) + 4.
    const limitChars = (GREP_VIEW_MAX_INLINE_TOKENS - 4) * 4;
    const head = (path: string): string => `${SEARCH_BANNER}\n[${path} (1 match)]\n0000│`;
    const atBudget = "a".repeat(limitChars - head("at-budget.txt").length);
    expect(estimateTextTokens(`${head("at-budget.txt")}${atBudget}`)).toBe(
      GREP_VIEW_MAX_INLINE_TOKENS,
    );
    const over = "a".repeat(limitChars - head("over.txt").length + 1);
    expect(estimateTextTokens(`${head("over.txt")}${over}`)).toBe(GREP_VIEW_MAX_INLINE_TOKENS + 1);

    const acceptedFile = join(dir, "at-budget.txt");
    await writeFile(acceptedFile, `${atBudget}\n`, "utf-8");
    const accepted = await runHook(
      makeExec({ cwd: dir }),
      { matches: [{ path: "at-budget.txt", lineNumber: 1, line: atBudget }] },
      hookDeps(),
    );
    expect(contentText(accepted.decision)).toContain(atBudget);

    const overFile = join(dir, "over.txt");
    await writeFile(overFile, `${over}\n`, "utf-8");
    const rejected = await runHook(
      makeExec({ cwd: dir }),
      { matches: [{ path: "over.txt", lineNumber: 1, line: over }] },
      hookDeps(),
    );
    expect(rejected.decision).toBe(rejected.next);
    expect(await leaseAnchors(TEST_SESSION, overFile)).toEqual([]);
  });

  it("passes a forged or stale match line through with no partial lease", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");

    const { decision, next } = await runHook(
      makeExec({ cwd: dir }),
      {
        matches: [
          { path: "sample.ts", lineNumber: 1, line: "alpha" },
          { path: "sample.ts", lineNumber: 2, line: "FORGED" },
        ],
      },
      hookDeps(),
    );

    expect(decision).toBe(next);
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
  });

  it("passes a non-ascending or duplicated coordinate through", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");

    const { decision, next } = await runHook(
      makeExec({ cwd: dir }),
      {
        matches: [
          { path: "sample.ts", lineNumber: 2, line: "beta" },
          { path: "sample.ts", lineNumber: 2, line: "beta" },
        ],
      },
      hookDeps(),
    );

    expect(decision).toBe(next);
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
  });

  it("passes a non-grep tool and a foreign value shape through", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), "alpha\n", "utf-8");
    const deps = hookDeps();

    const other = await runHook(
      makeExec({ cwd: dir, name: "read" }),
      { matches: matchesOf("sample.ts", ["alpha"]) },
      deps,
    );
    expect(other.decision).toBe(other.next);

    const foreign = await runHook(makeExec({ cwd: dir }), { paths: ["sample.ts"] }, deps);
    expect(foreign.decision).toBe(foreign.next);

    // A nested `run_code` dispatch of the host-owned `grep` tool has no anchor field on its
    // value schema, so that lane still passes through; the `rg` lane is served through the
    // value instead (covered by its own case below).
    const nested = await runHook(
      makeExec({ cwd: dir, parent: Symbol("parent") }),
      { matches: matchesOf("sample.ts", ["alpha"]) },
      deps,
    );
    expect(nested.decision).toBe(nested.next);
  });

  it("is installed by registerShellHook on one listener and disposes cleanly", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const deps = dependencies();

    const handlers = new Map<string, unknown>();
    const agentCtx = {
      on(event: string, handler: unknown): () => void {
        handlers.set(event, handler);
        return () => {
          handlers.delete(event);
        };
      },
    } as unknown as Context;
    const rootCtx = { logger: { warn: () => {} } } as unknown as Context;

    const dispose = registerShellHook(rootCtx, agentCtx, deps);
    expect([...handlers.keys()]).toEqual(["tools/post-execute"]);
    const handler = handlers.get("tools/post-execute") as (
      exec: ToolRunContext,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;

    const next: PostToolDecision = { kind: "accept" };
    const decision = await handler(
      makeExec({ cwd: dir }),
      makeResult({ matches: matchesOf("sample.ts", ["alpha", "beta"]) }),
      async () => next,
    );
    // Removing the listener (or its grep branch) breaks this rewrite: the test fails.
    expect(contentText(decision)).toContain("[sample.ts (2 matches)]");
    expect(await leaseAnchors(TEST_SESSION, file)).toHaveLength(2);

    dispose();
    expect(handlers.size).toBe(0);
  });

  it("serves the rg value to a nested run_code dispatch and passes a forged one through", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const deps = hookDeps();

    const nested = await runHook(
      makeExec({ cwd: dir, name: "rg", parent: Symbol("run_code") }),
      { matches: matchesOf("sample.ts", ["alpha", "beta"]) },
      deps,
    );
    const hashes =
      (nested.decision as { value?: { matches?: Array<{ hash?: unknown }> } }).value?.matches?.map(
        (match) => String(match.hash),
      ) ?? [];
    expect(hashes).toHaveLength(2);
    expect("content" in nested.decision).toBe(false);
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([...hashes].sort());

    // The same nested lane fails closed when the value's text no longer matches disk.
    const forged = await runHook(
      makeExec({ cwd: dir, name: "rg", parent: Symbol("run_code") }),
      { matches: [{ path: "sample.ts", lineNumber: 1, line: "FORGED" }] },
      deps,
    );
    expect(forged.decision).toBe(forged.next);
  });
  it("serves the plugin's own rg grep tool value through the same seam", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const deps = dependencies();
    const record = (lineNumber: number, line: string): string =>
      JSON.stringify({
        type: "match",
        data: {
          path: { text: "./sample.ts" },
          lines: { text: line + "\n" },
          line_number: lineNumber,
        },
      });
    const tool = buildRgTool({
      resolveRg: () => ({ ok: true, invocation: { command: "rg", prefixArgs: [], source: "rg" } }),
      run: async () => ({
        stdout: [record(1, "alpha"), record(2, "beta")].join("\n"),
        stderr: "",
        code: 0,
        timedOut: false,
        overflow: false,
      }),
    });
    const exec = makeExec({ cwd: dir, name: "rg" });
    const value = await tool.execute({ pattern: "alpha|beta" }, exec);

    // The rg tool owns its anchors on the canonical value: the hook serves them into that
    // value (never the content), and the tool's own renderer turns them into the page.
    const { decision } = await runHook(exec, value, hookDeps(deps));
    const matches =
      (decision as { value?: { matches?: Array<Record<string, unknown>> } }).value?.matches ?? [];
    expect(matches.map((match) => match.line)).toEqual(["alpha", "beta"]);
    const hashes = matches.map((match) => String(match.hash));
    expect("content" in decision).toBe(false);
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([...hashes].sort());

    const rows = rowsOf(renderText("value" in decision ? decision.value : undefined));
    expect(rows.map((row) => row.replace(HASH_ROW, "$2"))).toEqual(["alpha", "beta"]);
    expect(anchorsOf(rows)).toEqual(hashes);

    // The served anchors apply an edit with no read in between — the point of serving them on
    // the value, which is all a nested `run_code` caller ever receives.
    const anchor = hashes[1] ?? "";
    await buildEditTool(deps).execute(
      { file: "sample.ts", edits: [{ anchor_from: anchor, anchor_to: anchor, text: "BETA" }] },
      makeExec({ cwd: dir, name: "edit" }),
    );
    expect(await readFile(file, "utf-8")).toBe("alpha\nBETA\n");
  });
  it("passes grep and rg results through untouched in native format", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const events: string[] = [];
    const metrics: unknown[] = [];
    const observed: ToolDependencies = {
      io: createLocalFileIO(),
      sandbox,
      observations: {
        announceWrite: async (absolutePath: string) => {
          events.push(`intent ${absolutePath}`);
        },
        publish: async (absolutePath: string) => {
          events.push(`observed ${absolutePath}`);
        },
      } as unknown as NonNullable<ToolDependencies["observations"]>,
      metrics: {
        record(event) {
          metrics.push(event);
        },
      } as ToolMetrics,
    };
    const nativeDeps = hookDeps(observed, { outputFormat: "native" });
    const matches = matchesOf("sample.ts", ["alpha", "beta"]);

    const sentinel: PostToolDecision = {
      kind: "accept",
      content: [
        { type: "text", text: "Found 2 matches\n\nsample.ts\nLine 1: alpha\nLine 2: beta" },
      ],
    };
    const grep = await runHook(
      makeExec({ cwd: dir, name: "grep" }),
      { matches },
      nativeDeps,
      false,
      sentinel,
    );
    expect(grep.decision).toBe(sentinel);

    const rgValue = { matches };
    const rg = await runHook(
      makeExec({ cwd: dir, name: "rg", parent: Symbol("run_code") }),
      rgValue,
      nativeDeps,
    );
    expect(rg.decision).toBe(rg.next);
    expect(rgValue.matches).toEqual(matchesOf("sample.ts", ["alpha", "beta"]));
    expect(rgValue.matches.every((match) => !("hash" in match))).toBe(true);

    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
    expect(events).toEqual([]);
    expect(metrics).toEqual([]);
  });

  it("keeps serving anchored rows when the output format is explicitly anchored", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const { decision } = await runHook(
      makeExec({ cwd: dir, name: "grep" }),
      { matches: matchesOf("sample.ts", ["alpha", "beta"]) },
      hookDeps(dependencies(), { outputFormat: "anchored" }),
    );
    const text = contentText(decision);
    expect(text.split("\n")[0]).toBe(SEARCH_BANNER);
    expect(await leaseAnchors(TEST_SESSION, file)).toHaveLength(2);
  });
});
