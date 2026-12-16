/**
 * Acceptance tests for the dsh shell hook (M3).
 *
 * Each case drives the composed `postExecute` listener directly (the dsh
 * registry is out of scope, as in the write-hook tests): a whitelisted
 * `Get-Content` view must become anchored rows whose leases a following dsh
 * `edit` resolves, while every refusal path — truncated output, an ambiguous
 * duplicate, a non-shell tool, a value without a stdout channel, an
 * unmodelled command — returns the `next()` decision object untouched.
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store under
 * the worker's own temp root.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type {
  PostToolDecision,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveTarget } from "../src/fs-write.js";
import { initHasher } from "../src/hashline/hash-identity.js";
import { loadHashStore, shutdownHashStore } from "../src/hash-store.js";
import { loadLeases } from "../src/served-session/index.js";
import type { SandboxController, ToolDependencies } from "./contracts.js";
import type { ToolMetrics } from "./metrics/instrument.js";
import type { OutputFormat } from "./output-format.js";
import { createLocalFileIO } from "./fs.js";
import {
  createShellHooks,
  defaultShellHookDeps,
  registerShellHook,
  type ShellHookDeps,
} from "./shell-hook.js";
import { buildEditTool } from "./tools/edit.js";

import { HASH_LEN } from "../src/hashline/alphabet.js";
const roots: string[] = [];
const TEST_SESSION = "shell-hook-session";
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
  const dir = await mkdtemp(join(tmpdir(), "dsh-shell-hook-"));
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

/**
 * Capture the host observation dialog an edit call opens: the write intents it announces before
 * touching disk and the observations it publishes once the bytes landed, in call order.
 */
function observingDependencies(): { deps: ToolDependencies; events: string[] } {
  const events: string[] = [];
  const observations = {
    announceWrite: async (absolutePath: string): Promise<void> => {
      events.push(`intent ${absolutePath}`);
    },
    publish: async (absolutePath: string): Promise<void> => {
      events.push(`observed ${absolutePath}`);
    },
  } as unknown as NonNullable<ToolDependencies["observations"]>;
  return { deps: { io: createLocalFileIO(), sandbox, observations }, events };
}

/** Every served lease this session holds for one file, sorted. */
async function leaseAnchors(sessionKey: string, file: string): Promise<string[]> {
  const store = await loadHashStore();
  return loadLeases(store, sessionKey, await resolveTarget(file))
    .map((lease) => lease.anchor)
    .sort();
}

/** A dependency set that records observations and metrics, for native pass-through checks. */
function spiedDependencies(): {
  deps: ToolDependencies;
  events: string[];
  metrics: unknown[];
} {
  const events: string[] = [];
  const metrics: unknown[] = [];
  const observations = {
    announceWrite: async (absolutePath: string): Promise<void> => {
      events.push(`intent ${absolutePath}`);
    },
    publish: async (absolutePath: string): Promise<void> => {
      events.push(`observed ${absolutePath}`);
    },
  } as unknown as NonNullable<ToolDependencies["observations"]>;
  const recorder: ToolMetrics = {
    record(event) {
      metrics.push(event);
    },
  };
  return {
    deps: { io: createLocalFileIO(), sandbox, observations, metrics: recorder },
    events,
    metrics,
  };
}

/** Serve one file's rows through the shell hook, returning its bare anchors in file order. */
async function serveThroughHook(
  dir: string,
  file: string,
  deps: ToolDependencies,
): Promise<string[]> {
  const text = (await readFile(join(dir, file), "utf-8")).replace(/\n/gu, "\r\n");
  const { decision } = await runHook(
    makeExec({ cwd: dir, command: `Get-Content ${file}` }),
    { foreground: { stdout: { text, truncated: false }, stderr: { text: "", truncated: false } } },
    hookDeps(deps),
  );
  return rowsOf(decision).map((row) => row.replace(HASH_ROW, "$1"));
}

interface ExecOptions {
  /** The live working directory handed to the tool (`workingDirectory` service). */
  cwd: string;
  name?: string;
  command?: string;
  /** Parent call marker: a nested `run_code` dispatch carries one. */
  parent?: unknown;
}

function makeExec(options: ExecOptions): ToolRunContext {
  // WHY: deliberately different from the agent id — the served key must be agent.id, or the
  // WHY: following edit cannot resolve a hook-served anchor (regression guard).
  const session = { id: "session-other", header: { cwd: options.cwd } };
  const agent = {
    id: TEST_SESSION,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => options.cwd } : undefined),
    },
  };
  return {
    callId: "call-shell",
    rootCallId: "call-shell",
    name: options.name ?? "pwsh",
    arguments:
      options.command === undefined
        ? {}
        : { command: options.command, description: "shell hook test" },
    ...(options.parent === undefined ? {} : { parent: options.parent }),
    signal: new AbortController().signal,
    agent,
    token: Symbol("shell-hook-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

function makeResult(value: unknown, isError = false): Readonly<ToolExecutionResult> {
  if (isError) {
    return {
      isError: true,
      error: { message: "command failed" },
      content: [{ type: "text", text: "raw" }],
    } as unknown as Readonly<ToolExecutionResult>;
  }
  return {
    isError: false,
    value,
    content: [{ type: "text", text: "raw" }],
  } as unknown as Readonly<ToolExecutionResult>;
}

/** Run the hook with a sentinel `next()` decision so pass-through identity is provable. */
async function runHook(
  exec: ToolExecution,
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

/** The stdout text of a value-replacing accept decision. */
function stdoutText(decision: PostToolDecision): string {
  if (decision.kind !== "accept" || !("value" in decision)) {
    throw new Error("expected an accept decision carrying a value");
  }
  const value = decision.value as {
    foreground?: { stdout?: { text?: unknown } };
    stdout?: { text?: unknown };
  };
  const text = value.foreground?.stdout?.text ?? value.stdout?.text;
  if (typeof text !== "string") throw new Error("no stdout text in the decision value");
  return text;
}

/** The `HASH│content` rows of a decision value, without the trailing newline. */
function rowsOf(decision: PostToolDecision): string[] {
  // WHY: the `[Bash view: …]` header is page chrome, asserted on its own; these helpers name rows.
  return stdoutText(decision)
    .replace(/\n$/u, "")
    .split("\n")
    .filter((line) => !line.startsWith("[Bash view: "));
}

describe("dsh shell hook", () => {
  it("rewrites a Get-Content view into anchored rows a following edit applies", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "aaa\nbbb\nccc\n", "utf-8");
    const deps = dependencies();

    const { decision } = await runHook(
      makeExec({ cwd: dir, command: "Get-Content sample.ts" }),
      {
        foreground: {
          stdout: { text: "aaa\r\nbbb\r\nccc\r\n", truncated: false },
          stderr: { text: "", truncated: false },
          exitCode: 0,
        },
      },
      hookDeps(deps),
    );

    const rows = rowsOf(decision);
    expect(stdoutText(decision).split("\n")[0]).toBe("[Bash view: sample.ts (3 lines total)]");
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.replace(HASH_ROW, "$2"))).toEqual(["aaa", "bbb", "ccc"]);

    // The rest of the value is copied untouched.
    const replaced = decision as unknown as {
      value: {
        foreground: {
          stderr: { text: string; truncated: boolean };
          exitCode: number;
        };
      };
    };
    expect(replaced.value.foreground.stderr).toEqual({ text: "", truncated: false });
    expect(replaced.value.foreground.exitCode).toBe(0);

    // A following dsh edit resolves the anchor the hook served.
    const anchor = rows[1]?.replace(HASH_ROW, "$1") ?? "";
    expect(anchor).toMatch(new RegExp(`^[A-Za-z0-9]{${HASH_LEN}}$`, "u"));
    await buildEditTool(deps).execute(
      { file: "sample.ts", edits: [{ anchor_from: anchor, anchor_to: anchor, text: "BBB" }] },
      makeExec({ cwd: dir, name: "edit" }),
    );
    expect(await readFile(file, "utf-8")).toBe("aaa\nBBB\nccc\n");
  });

  it("passes a truncated capture through byte-identical", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "sample.ts"), "aaa\nbbb\n", "utf-8");

    const { decision, next } = await runHook(
      makeExec({ cwd: dir, command: "Get-Content sample.ts" }),
      {
        foreground: {
          stdout: { text: "aaa\n", truncated: true, spillPath: join(dir, "spill.txt") },
          stderr: { text: "", truncated: false },
        },
      },
      hookDeps(),
    );

    expect(decision).toBe(next);
  });

  it("passes an ambiguous duplicate-line view through untouched", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "dup.txt"), "dup\ndup\n", "utf-8");

    const { decision, next } = await runHook(
      makeExec({ cwd: dir, command: "Get-Content dup.txt | Select-Object -First 1" }),
      {
        foreground: {
          stdout: { text: "dup\n", truncated: false },
          stderr: { text: "", truncated: false },
        },
      },
      hookDeps(),
    );

    expect(decision).toBe(next);
  });

  it("keeps stderr and exit facts while rewriting the flat canonical bash value", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "numbers.txt"), "one\ntwo\n", "utf-8");

    const value = {
      kind: "foreground",
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      timeoutMs: 120000,
      stdout: { text: "one\ntwo\n", truncated: false },
      stderr: { text: "warn\n", truncated: false },
    };

    const { decision } = await runHook(
      makeExec({ cwd: dir, name: "bash", command: "cat numbers.txt" }),
      value,
      hookDeps(),
    );

    const replaced = decision as unknown as { value: typeof value };
    const lines = replaced.value.stdout.text.replace(/\n$/u, "").split("\n");
    expect(lines[0]).toBe("[Bash view: numbers.txt (2 lines total)]");
    expect(lines.slice(1)).toHaveLength(2);
    expect(replaced.value.stderr).toEqual(value.stderr);
    expect(replaced.value.exitCode).toBe(0);
    expect(replaced.value.timeoutMs).toBe(120000);
  });

  it("passes a non-shell tool through untouched", async () => {
    const { decision, next } = await runHook(
      makeExec({ cwd: process.cwd(), name: "read", command: "Get-Content sample.ts" }),
      {
        foreground: {
          stdout: { text: "aaa\n", truncated: false },
          stderr: { text: "", truncated: false },
        },
      },
      hookDeps(),
    );

    expect(decision).toBe(next);
  });

  it("passes a value without a foreground stdout channel through", async () => {
    const { decision, next } = await runHook(
      makeExec({ cwd: process.cwd(), command: "Start-Sleep 1" }),
      { kind: "background", jobId: "job-1" },
      hookDeps(),
    );

    expect(decision).toBe(next);
  });

  it("passes a failed result through without planning", async () => {
    const { decision, next } = await runHook(
      makeExec({ cwd: process.cwd(), command: "Get-Content sample.ts" }),
      undefined,
      hookDeps(),
      true,
    );

    expect(decision).toBe(next);
  });

  it("registers one post-execute listener and disposes it", () => {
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

    const dispose = registerShellHook(rootCtx, agentCtx, dependencies());
    expect([...handlers.keys()]).toEqual(["tools/post-execute"]);

    dispose();
    expect(handlers.size).toBe(0);
  });

  it("announces and publishes the single file a range edit writes", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "a.ts"), "aaa\nbbb\n", "utf-8");
    await writeFile(join(dir, "b.ts"), "ccc\nddd\n", "utf-8");
    const { deps, events } = observingDependencies();
    // WHY: serving publishes an observation of its own, so the serve uses a plain dependency set —
    // WHY: only the edit call's dialog belongs in `events`.
    const a = await serveThroughHook(dir, "a.ts", dependencies());
    await serveThroughHook(dir, "b.ts", dependencies());

    await buildEditTool(deps).execute(
      { file: "a.ts", edits: [{ anchor_from: a[0], anchor_to: a[0], text: "AAA" }] },
      makeExec({ cwd: dir, name: "edit" }),
    );

    expect(await readFile(join(dir, "a.ts"), "utf-8")).toBe("AAA\nbbb\n");
    expect(await readFile(join(dir, "b.ts"), "utf-8")).toBe("ccc\nddd\n");
    expect(events).toEqual([`intent ${join(dir, "a.ts")}`, `observed ${join(dir, "a.ts")}`]);
  });

  it("announces and publishes a cut reference's foreign source too", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "a.ts"), "aaa\nbbb\n", "utf-8");
    await writeFile(join(dir, "b.ts"), "ccc\nddd\n", "utf-8");
    const { deps, events } = observingDependencies();
    const a = await serveThroughHook(dir, "a.ts", dependencies());
    const b = await serveThroughHook(dir, "b.ts", dependencies());

    await buildEditTool(deps).execute(
      {
        file: "a.ts",
        edits: [
          {
            anchor_from: a[0],
            anchor_to: a[0],
            text_ref: { file: "b.ts", anchor_from: b[0], anchor_to: b[0], mode: "cut" },
          },
        ],
      },
      makeExec({ cwd: dir, name: "edit" }),
    );

    expect(await readFile(join(dir, "a.ts"), "utf-8")).toBe("ccc\nbbb\n");
    expect(await readFile(join(dir, "b.ts"), "utf-8")).toBe("ddd\n");
    expect(events).toEqual([
      `intent ${join(dir, "a.ts")}`,
      `intent ${join(dir, "b.ts")}`,
      `observed ${join(dir, "a.ts")}`,
      `observed ${join(dir, "b.ts")}`,
    ]);
  });
  it("passes pwsh and bash file views through untouched in native format", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "aaa\nbbb\nccc\n", "utf-8");
    const { deps, events, metrics } = spiedDependencies();
    const nativeDeps = hookDeps(deps, { outputFormat: "native" });

    const pwshValue = {
      foreground: {
        stdout: { text: "aaa\r\nbbb\r\nccc\r\n", truncated: false },
        stderr: { text: "", truncated: false },
        exitCode: 0,
      },
    };
    const pwsh = await runHook(
      makeExec({ cwd: dir, command: "Get-Content sample.ts" }),
      pwshValue,
      nativeDeps,
    );
    expect(pwsh.decision).toBe(pwsh.next);
    expect(pwshValue.foreground.stdout.text).toBe("aaa\r\nbbb\r\nccc\r\n");

    const bashValue = {
      kind: "foreground",
      exitCode: 0,
      stdout: { text: "aaa\nbbb\nccc\n", truncated: false },
      stderr: { text: "", truncated: false },
    };
    const bash = await runHook(
      makeExec({ cwd: dir, name: "bash", command: "cat sample.ts" }),
      bashValue,
      nativeDeps,
    );
    expect(bash.decision).toBe(bash.next);
    expect(bashValue.stdout.text).toBe("aaa\nbbb\nccc\n");

    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
    expect(events).toEqual([]);
    expect(metrics).toEqual([]);
  });

  it("passes grep and rg match results through untouched in native format", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const { deps, events, metrics } = spiedDependencies();
    const nativeDeps = hookDeps(deps, { outputFormat: "native" });
    const matches = [
      { path: "sample.ts", lineNumber: 1, line: "alpha" },
      { path: "sample.ts", lineNumber: 2, line: "beta" },
    ];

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
    expect(rgValue.matches).toEqual([
      { path: "sample.ts", lineNumber: 1, line: "alpha" },
      { path: "sample.ts", lineNumber: 2, line: "beta" },
    ]);
    expect(rgValue.matches.every((match) => !("hash" in match))).toBe(true);

    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
    expect(events).toEqual([]);
    expect(metrics).toEqual([]);
  });

  it("forwards the native option through defaultShellHookDeps and registerShellHook", async () => {
    const dir = await tempDir();
    const file = join(dir, "sample.ts");
    await writeFile(file, "alpha\nbeta\n", "utf-8");
    const { deps, events, metrics } = spiedDependencies();

    expect(defaultShellHookDeps(deps, () => {}).outputFormat).toBeUndefined();
    expect(defaultShellHookDeps(deps, () => {}, { outputFormat: "native" }).outputFormat).toBe(
      "native",
    );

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
    const dispose = registerShellHook(rootCtx, agentCtx, deps, { outputFormat: "native" });
    const handler = handlers.get("tools/post-execute") as (
      exec: ToolRunContext,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;
    const next: PostToolDecision = { kind: "accept" };
    const decision = await handler(
      makeExec({ cwd: dir, name: "grep" }),
      makeResult({ matches: [{ path: "sample.ts", lineNumber: 1, line: "alpha" }] }),
      async () => next,
    );
    expect(decision).toBe(next);
    expect(await leaseAnchors(TEST_SESSION, file)).toEqual([]);
    expect(events).toEqual([]);
    expect(metrics).toEqual([]);
    dispose();
    expect(handlers.size).toBe(0);
  });
});
