/**
 * Acceptance tests for the dsh metric wiring.
 *
 * The tool builders are driven directly with a real JSONL sink in a temp
 * directory: a read → edit → undo sequence must append one parseable event
 * per call with the right tool/ok/duration/session/path and non-zero
 * character counts, while a typed refusal records `ok: false` plus its
 * `E_*` code. A throwing custom sink must never break the measured call, and
 * an absent `DSH_HASHLINE_METRICS` leaves `metricSinkFromEnv` undefined (the
 * tool path then has no sink to write through).
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store under
 * the worker's own temp root.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolDefinition, ToolExecutionResult, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { shutdownHashStore } from "../../src/hash-store.js";
import { TEST_SESSION_ID, withTempDir, withTempFile } from "../../test/support/fixtures.js";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { createLocalFileIO } from "../fs.js";
import { apply } from "../index.js";
import { createShellHooks, defaultShellHookDeps } from "../shell-hook.js";
import { buildEditTool } from "../tools/edit.js";
import { buildReadTool } from "../tools/read.js";

import { createJsonlSink, metricSinkFromEnv, type MetricSink } from "./events.js";
import { createToolMetrics } from "./instrument.js";
import { registerToolObserver } from "./observer.js";
import { summarize } from "./summary.js";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
beforeAll(async () => {
  await initHasher();
});

afterAll(() => {
  shutdownHashStore();
});

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

function dependencies(sink?: MetricSink): ToolDependencies {
  const metrics = createToolMetrics(sink);
  return {
    io: createLocalFileIO(),
    sandbox,
    ...(metrics === undefined ? {} : { metrics }),
  };
}

function makeExec(cwd: string, options: { name?: string; command?: string } = {}): ToolRunContext {
  const session = { id: TEST_SESSION_ID, header: { cwd } };
  const agent = {
    id: TEST_SESSION_ID,
    session,
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  return {
    callId: "call-metrics",
    rootCallId: "call-metrics",
    name: options.name ?? "tool",
    arguments: options.command === undefined ? {} : { command: options.command },
    signal: new AbortController().signal,
    agent,
    token: Symbol("metrics-test"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

interface FakeAgent {
  readonly agent: Agent;
  tool(name: string): ToolDefinition | undefined;
  dispose(): void;
}

function createFakeAgent(): FakeAgent {
  const tools = new Map<string, ToolDefinition>();
  const cleanups: Array<() => void> = [];
  const ctx = {
    tools: {
      register(definition: ToolDefinition): () => void {
        tools.set(definition.name, definition);
        return () => {
          tools.delete(definition.name);
        };
      },
    },
    systemPrompt: {
      section(_section: unknown): () => void {
        return () => {};
      },
      getSectionOrder(_name: string): number {
        return 1100;
      },
    },
    effect(execute: () => () => void): () => Promise<void> {
      cleanups.push(execute());
      return async () => {};
    },
    on(_event: string, _handler: unknown): () => void {
      return () => {};
    },
  };
  return {
    agent: { id: TEST_SESSION_ID, ctx } as unknown as Agent,
    tool: (name) => tools.get(name),
    dispose: () => {
      while (cleanups.length > 0) cleanups.pop()?.();
    },
  };
}

interface FakeRoot {
  readonly context: Context;
  readonly warnings: string[];
  fire(agent: Agent): void;
}

function createFakeRoot(): FakeRoot {
  const handlers: Array<(payload: { agent: Agent }) => void> = [];
  const warnings: string[] = [];
  const context = {
    on(event: string, handler: (payload: { agent: Agent }) => void): () => void {
      if (event === "agent/created") handlers.push(handler);
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    effect(execute: () => () => void): () => void {
      const dispose = execute();
      return () => dispose();
    },
    logger: {
      warn(message: string): void {
        warnings.push(message);
      },
    },
  } as unknown as Context;
  return {
    context,
    warnings,
    fire(agent: Agent): void {
      for (const handler of handlers) handler({ agent });
    },
  };
}

interface ParsedEvent {
  ts?: unknown;
  tool?: unknown;
  ok?: unknown;
  durationMs?: unknown;
  session?: unknown;
  path?: unknown;
  code?: unknown;
  fileLines?: unknown;
  servedLines?: unknown;
  changedLines?: unknown;
  charsIn?: unknown;
  charsOut?: unknown;
  attempt?: unknown;
}

function readEvents(file: string): ParsedEvent[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as ParsedEvent);
}

const HASH_ROW = new RegExp(`^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?[A-Za-z0-9]{${HASH_LEN}}│`, "u");

describe("dsh metric wiring", () => {
  it("records read and edit events with parseable facts", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd: dir }) => {
      const sinkFile = join(dir, "events.jsonl");
      const sink = createJsonlSink(sinkFile);
      const deps = dependencies(sink);

      const readValue = (await buildReadTool(deps).execute(
        { path: "sample.ts" },
        makeExec(dir),
      )) as { text: string };
      const rows = readValue.text.split("\n").filter((line) => HASH_ROW.test(line));
      expect(rows).toHaveLength(3);
      const anchor = (rows[1]?.split("│")[0] ?? "").replace(
        /^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))/,
        "",
      );

      await buildEditTool(deps).execute(
        { file: "sample.ts", edits: [{ anchor_from: anchor, anchor_to: anchor, text: "BBB" }] },
        makeExec(dir),
      );

      const events = readEvents(sinkFile);
      expect(events.map((event) => event.tool)).toEqual(["read", "edit"]);

      for (const event of events) {
        expect(event.ok).toBe(true);
        expect(typeof event.durationMs).toBe("number");
        expect(event.durationMs as number).toBeGreaterThanOrEqual(0);
        expect(event.session).toBe(TEST_SESSION_ID);
        expect(typeof event.path).toBe("string");
        expect(event.charsIn as number).toBeGreaterThan(0);
        expect(event.charsOut as number).toBeGreaterThan(0);
        expect(typeof event.ts).toBe("string");
        expect(Number.isNaN(Date.parse(event.ts as string))).toBe(false);
      }
      expect(events[0]?.servedLines).toBe(3);
      expect(events[1]?.changedLines as number).toBeGreaterThan(0);
    });
  });

  it("records a typed refusal with ok=false and its E_* code", async () => {
    await withTempDir("dsh-metrics-refusal-", async (dir) => {
      const sinkFile = join(dir, "events.jsonl");
      const deps = dependencies(createJsonlSink(sinkFile));

      await expect(
        buildEditTool(deps).execute(
          {
            file: "sample.ts",
            edits: [{ anchor_from: "zzzz", anchor_to: "zzzz", text: "x" }],
          },
          makeExec(dir),
        ),
      ).rejects.toBeDefined();

      const events = readEvents(sinkFile);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ tool: "edit", ok: false });
      expect(events[0]?.code).toMatch(/^E_[A-Z0-9_]+$/u);
      expect(events[0]?.charsIn as number).toBeGreaterThan(0);
      expect(events[0]?.charsOut).toBe(0);
    });
  });

  it("does not create a sink without DSH_HASHLINE_METRICS", async () => {
    await withTempFile("plain.ts", "one\ntwo\n", async ({ cwd }) => {
      const previous = process.env.DSH_HASHLINE_METRICS;
      delete process.env.DSH_HASHLINE_METRICS;
      try {
        expect(metricSinkFromEnv()).toBeUndefined();
        // With no sink in the deps the read call still works and no metric file exists.
        const value = (await buildReadTool(dependencies()).execute(
          { path: "plain.ts" },
          makeExec(cwd),
        )) as { text: string };
        expect(value.text).toContain("│");
        expect(existsSync(join(cwd, "events.jsonl"))).toBe(false);
      } finally {
        if (previous === undefined) delete process.env.DSH_HASHLINE_METRICS;
        else process.env.DSH_HASHLINE_METRICS = previous;
      }
    });
  });

  it("a throwing sink never breaks the tool call", async () => {
    const throwing: MetricSink = {
      file: "throwing-sink",
      disabled: false,
      record() {
        throw new Error("sink exploded");
      },
    };
    await withTempFile("safe.ts", "alpha\nbeta\n", async ({ cwd }) => {
      const value = (await buildReadTool(dependencies(throwing)).execute(
        { path: "safe.ts" },
        makeExec(cwd),
      )) as { text: string };
      expect(value.text).toContain("alpha");
    });
  });
  it("records a shell_view event only when the pwsh hook rewrites", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd }) => {
      const sinkFile = join(cwd, "shell-events.jsonl");
      const hooks = createShellHooks(
        defaultShellHookDeps(dependencies(createJsonlSink(sinkFile)), () => {}),
      );
      const result = {
        isError: false,
        value: {
          foreground: {
            stdout: { text: "aaa\nbbb\n", truncated: false },
            stderr: { text: "", truncated: false },
          },
        },
        content: [],
      } as unknown as Readonly<ToolExecutionResult>;

      const decision = await hooks.postExecute(
        makeExec(cwd, { name: "pwsh", command: "Get-Content sample.ts" }),
        result,
        async () => ({
          kind: "accept",
        }),
      );
      expect(decision.kind).toBe("accept");

      const events = readEvents(sinkFile);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        tool: "shell_view",
        ok: true,
        path: "sample.ts",
        servedLines: 2,
      });
      expect(events[0]?.charsIn as number).toBeGreaterThan(0);
      expect(events[0]?.charsOut as number).toBeGreaterThan(0);
    });
  });

  it("apply reads DSH_HASHLINE_METRICS and forwards the sink to registered tools", async () => {
    await withTempFile("sample.ts", "one\ntwo\n", async ({ cwd }) => {
      const sinkFile = join(cwd, "apply-events.jsonl");
      const previous = process.env.DSH_HASHLINE_METRICS;
      process.env.DSH_HASHLINE_METRICS = sinkFile;
      try {
        const root = createFakeRoot();
        apply(root.context);
        const fake = createFakeAgent();
        root.fire(fake.agent);
        expect(root.warnings).toEqual([]);

        const read = fake.tool("read");
        expect(read).toBeDefined();
        await read?.execute({ path: "sample.ts" }, makeExec(cwd));
        fake.dispose();

        const events = readEvents(sinkFile);
        expect(events.map((event) => event.tool)).toEqual(["read"]);
      } finally {
        if (previous === undefined) delete process.env.DSH_HASHLINE_METRICS;
        else process.env.DSH_HASHLINE_METRICS = previous;
      }
    });
  });
  it("records the built-in tools the hashline tools do not measure", async () => {
    await withTempDir("dsh-observer-", async (dir) => {
      const sinkFile = join(dir, "observer.jsonl");
      const ctx = new Context();
      const dispose = registerToolObserver(ctx, createToolMetrics(createJsonlSink(sinkFile)));
      const accept = async (): Promise<ToolExecutionResult> =>
        ({
          isError: false,
          value: {},
          content: [{ type: "text", text: "ok" }],
        }) as unknown as ToolExecutionResult;

      for (const name of ["write", "pwsh", "grep"]) {
        await ctx.waterfall(
          "tools/execute",
          makeExec(dir, { name, command: "Get-Content sample.ts" }),
          accept,
        );
      }
      dispose();

      const events = readEvents(sinkFile);
      expect(events.map((event) => event.tool)).toEqual(["write", "pwsh", "grep"]);
      for (const event of events) {
        expect(event.ok).toBe(true);
        expect(event.session).toBe(TEST_SESSION_ID);
        expect(typeof event.durationMs).toBe("number");
        expect(event.charsOut as number).toBeGreaterThan(0);
      }
    });
  });

  it("chains retries for a shell tool by its command", async () => {
    await withTempDir("dsh-observer-retry-", async (dir) => {
      const sinkFile = join(dir, "observer-retry.jsonl");
      const ctx = new Context();
      const dispose = registerToolObserver(ctx, createToolMetrics(createJsonlSink(sinkFile)));
      const outcome = async (isError: boolean): Promise<ToolExecutionResult> =>
        ({
          isError,
          ...(isError
            ? {
                error: { message: "boom" },
                content: [{ type: "text", text: "[MODEL] [E_SHELL_FAILED] command failed" }],
              }
            : { value: {}, content: [{ type: "text", text: "ok" }] }),
        }) as unknown as ToolExecutionResult;
      const shellExec = (): ToolRunContext =>
        makeExec(dir, { name: "pwsh", command: "Get-ChildItem" });

      await ctx.waterfall("tools/execute", shellExec(), () => outcome(true));
      await ctx.waterfall("tools/execute", shellExec(), () => outcome(false));
      dispose();

      const events = readEvents(sinkFile);
      expect(events.map((event) => event.tool)).toEqual(["pwsh", "pwsh"]);
      expect(events[0]?.attempt).toBeUndefined();
      expect(events[1]?.attempt).toBe(2);
      expect(events[0]?.code).toBe("E_SHELL_FAILED");
    });
  });

  it("fills attempt on a retry chain and the summary counts the same events", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd }) => {
      const sinkFile = join(cwd, "retry.jsonl");
      const deps = dependencies(createJsonlSink(sinkFile));
      const readValue = (await buildReadTool(deps).execute(
        { path: "sample.ts" },
        makeExec(cwd, { name: "read" }),
      )) as { text: string };
      const rows = readValue.text.split("\n").filter((line) => HASH_ROW.test(line));
      const anchor = (rows[1]?.split("│")[0] ?? "").replace(
        /^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))/,
        "",
      );
      const refused = {
        file: "sample.ts",
        edits: [{ anchor_from: "zzzz", anchor_to: "zzzz", text: "x" }],
      };

      await expect(
        buildEditTool(deps).execute(refused, makeExec(cwd, { name: "edit" })),
      ).rejects.toBeDefined();
      await expect(
        buildEditTool(deps).execute(refused, makeExec(cwd, { name: "edit" })),
      ).rejects.toBeDefined();
      await buildEditTool(deps).execute(
        { file: "sample.ts", edits: [{ anchor_from: anchor, anchor_to: anchor, text: "BBB" }] },
        makeExec(cwd, { name: "edit" }),
      );

      const events = readEvents(sinkFile);
      expect(events.map((event) => event.tool)).toEqual(["read", "edit", "edit", "edit"]);
      expect(events[0]?.attempt).toBeUndefined();
      expect(events[1]?.attempt).toBeUndefined();
      expect(events[2]?.attempt).toBe(2);
      expect(events[3]?.attempt).toBe(3);

      const summary = summarize(events as unknown as Parameters<typeof summarize>[0], 4);
      expect(summary.events).toBe(4);
      expect(summary.retries).toBe(2);
      expect(summary.retries).toBe(
        events.filter((event) => (Number(event.attempt) || 1) > 1).length,
      );
    });
  });

  it("installs no listener when no sink is configured", () => {
    const registered: string[] = [];
    const ctx = {
      on(name: string): () => void {
        registered.push(name);
        return () => {};
      },
    } as unknown as Context;
    const dispose = registerToolObserver(ctx, createToolMetrics(undefined));
    expect(registered).toEqual([]);
    dispose();
    // The env gate keeps the whole path off before any listener could exist.
    expect(metricSinkFromEnv({})).toBeUndefined();
    expect(createToolMetrics(undefined)).toBeUndefined();
  });

  it("a throwing sink never breaks an observed host call", async () => {
    const throwing: MetricSink = {
      file: "throwing-observer-sink",
      disabled: false,
      record() {
        throw new Error("sink exploded");
      },
    };
    const ctx = new Context();
    const dispose = registerToolObserver(ctx, createToolMetrics(throwing));
    const result = await ctx.waterfall(
      "tools/execute",
      makeExec(process.cwd(), { name: "write", command: "Get-ChildItem" }),
      async (): Promise<ToolExecutionResult> =>
        ({
          isError: false,
          value: {},
          content: [{ type: "text", text: "ok" }],
        }) as unknown as ToolExecutionResult,
    );
    dispose();
    expect(result.isError).toBe(false);
  });
});
