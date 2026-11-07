/**
 * Acceptance tests for the host observation channel.
 *
 * WHY this harness: the host's read-before-write guard is a policy plugin whose
 * per-session state is filled ONLY by `fs/observed`. It answers
 * `fs/write-intent` with `createIfAbsent` for a target it has not seen — so the
 * provider refuses an existing file as "file has not been read" — and with
 * `replaceIfVersion` for one it has. Before this channel the shadowed `read`
 * published nothing, so that refusal survived every retry.
 *
 * The policy, the provider's intent check and the built-in `write` are replayed
 * here over a real cordis `Context` (real `on`/`emit`/`waterfall`) and a
 * `ctx.fs` double over a real temp directory, so one test exercises the whole
 * chain: shadowed read → publish → policy state → write intent → provider
 * decision.
 *
 * `test/support/isolate-store.ts` (vitest `setupFiles`) keeps the store under
 * the worker's own temp root.
 */
import { readFile, stat as statPath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Context } from "@deepseek-ai/cordis";
import {
  FsError,
  FsTargetKey,
  FsVersion,
  type FileSystem,
  type FsInfo,
  type FsTarget,
  type FsWriteIntent,
} from "@deepseek-ai/dsh-fs";
import type {
  PostToolDecision,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { initHasher } from "../src/hashline/hash-identity.js";
import { shutdownHashStore } from "../src/hash-store.js";
import { withTempDir, withTempFile } from "../test/support/fixtures.js";
import type { FsObservationChannel, SandboxController, ToolDependencies } from "./contracts.js";
import { createCtxFsBridge, createLocalFileIO } from "./fs.js";
import { createShellHooks, defaultShellHookDeps } from "./shell-hook.js";
import { buildEditTool } from "../test/support/dsh-edit-tool.js";
import { buildReadTool } from "./tools/read.js";
import { buildUndoTool } from "./tools/undo.js";
import { createWriteHooks, defaultWriteHookDeps } from "./write-hook.js";

import { HASH_LEN } from "../src/hashline/alphabet.js";
beforeAll(async () => {
  await initHasher();
});

afterAll(() => {
  shutdownHashStore();
});

const SESSION = "fs-observed-session";
const HASH_ROW = new RegExp(`^([A-Za-z0-9]{${HASH_LEN}})│`, "u");

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

/** Anchor of one served row, so a following edit has a resolvable lease. */
function anchorAt(text: string, index: number): string {
  const rows = text.split("\n").filter((line) => HASH_ROW.test(line));
  return rows[index]?.slice(0, HASH_LEN) ?? "";
}

/**
 * A `ctx.fs` double over real temp paths: the target key IS the absolute path,
 * the version is the file's size+mtime, and the bytes come from `node:fs`.
 */
function localFileSystem(): FileSystem {
  return {
    async resolve(path: string): Promise<FsTarget> {
      return { targetKey: FsTargetKey(path), displayPath: path };
    },
    processPath(target: FsTarget): string {
      return String(target.targetKey);
    },
    async stat(target: FsTarget): Promise<FsInfo | undefined> {
      try {
        const info = await statPath(String(target.targetKey));
        return {
          version: FsVersion(`${info.size}:${info.mtimeMs}`),
          type: info.isDirectory() ? "directory" : "file",
          size: info.size,
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async readBytes(target: FsTarget): Promise<Uint8Array> {
      const bytes = await readFile(String(target.targetKey));
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    },
    async readByteRange(
      target: FsTarget,
      range: { offset: number; length: number },
    ): Promise<Uint8Array> {
      const bytes = await readFile(String(target.targetKey));
      return bytes.subarray(range.offset, range.offset + range.length);
    },
  } as unknown as FileSystem;
}

interface ObservedEvent {
  readonly session: string;
  readonly path: string;
  readonly kind: "present" | "absent";
  readonly version?: string;
}

/** What the replayed policy saw and what it would answer. */
interface HostPolicy {
  readonly events: ObservedEvent[];
  readonly intents: Array<{ session: string; path: string }>;
  observes(session: string, absolutePath: string): boolean;
  observedFor(absolutePath: string): number;
  intentsFor(absolutePath: string): number;
}

/** The session the host policy keys by, read off the event's actor. */
function sessionOf(actor: object | undefined): string {
  const agent = (actor as { agent?: { session?: { id?: unknown } } } | undefined)?.agent;
  return agent?.session?.id === undefined ? "" : String(agent.session.id);
}

/** The policy plugin replayed: `fs/observed` in, `fs/write-intent` out. */
function installPolicy(ctx: Context): HostPolicy {
  const versions = new Map<string, string>();
  const events: ObservedEvent[] = [];
  const intents: Array<{ session: string; path: string }> = [];
  const key = (session: string, path: string): string => `${session}\u0000${path}`;
  ctx.on("fs/observed", (target, observation, actor) => {
    const session = sessionOf(actor);
    const path = String(target.targetKey);
    events.push({
      session,
      path,
      kind: observation.kind,
      ...(observation.kind === "present" ? { version: String(observation.version) } : {}),
    });
    if (observation.kind === "present")
      versions.set(key(session, path), String(observation.version));
    else versions.delete(key(session, path));
  });
  ctx.on("fs/write-intent", async (target, actor): Promise<FsWriteIntent | undefined> => {
    const session = sessionOf(actor);
    intents.push({ session, path: String(target.targetKey) });
    const version = versions.get(key(session, String(target.targetKey)));
    return version === undefined
      ? { kind: "createIfAbsent" }
      : { kind: "replaceIfVersion", version: FsVersion(version) };
  });
  return {
    events,
    intents,
    observes: (session, path) => versions.has(key(session, path)),
    observedFor: (path) => events.filter((event) => event.path === path).length,
    intentsFor: (path) => intents.filter((intent) => intent.path === path).length,
  };
}

/** Whether the provider would apply this intent to the target's current state. */
function admits(intent: FsWriteIntent, info: FsInfo | undefined): boolean {
  if (intent.kind === "createIfAbsent") return info === undefined;
  return info !== undefined && String(info.version) === String(intent.version);
}

/**
 * The host's built-in `write` end to end, including the guard: dispatch
 * `fs/write-intent`, let the provider apply the returned intent, write, then
 * record the observation the host's own write path records.
 */
async function builtinWrite(
  ctx: Context,
  fs: FileSystem,
  absolutePath: string,
  content: string,
  exec: ToolExecution,
): Promise<void> {
  const target = await fs.resolve(absolutePath);
  const intent = await ctx.waterfall("fs/write-intent", target, exec, () => undefined);
  const before = await fs.stat(target);
  if (intent !== undefined && !admits(intent, before)) {
    throw new FsError(
      `cannot modify ${target.displayPath}: file has not been read — read the file, then retry`,
      intent.kind === "createIfAbsent" ? "FS_NOT_OBSERVED" : "FS_STALE_VERSION",
    );
  }
  await writeFile(absolutePath, content, "utf-8");
  const after = await fs.stat(target);
  if (after !== undefined) {
    ctx.emit("fs/observed", target, { kind: "present", version: after.version }, exec);
  }
}

function makeExec(cwd: string, name: string, sessionId = SESSION): ToolRunContext {
  const session = { id: sessionId, header: { cwd } };
  const agent = {
    id: sessionId,
    session,
    ctx: { get: (key: string) => (key === "workingDirectory" ? { get: () => cwd } : undefined) },
  };
  return {
    callId: `call-${name}`,
    rootCallId: `call-${name}`,
    name,
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol(name),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

interface Harness {
  readonly ctx: Context;
  readonly fs: FileSystem;
  readonly policy: HostPolicy;
  readonly observations: FsObservationChannel;
  readonly deps: ToolDependencies;
  readonly warnings: string[];
}

/** A bridged composition; `throwOnObserved` reproduces a faulting policy listener. */
function harness(options: { throwOnObserved?: boolean } = {}): Harness {
  const ctx = new Context();
  const fs = localFileSystem();
  const warnings: string[] = [];
  const policy = installPolicy(ctx);
  if (options.throwOnObserved === true) {
    ctx.on("fs/observed", () => {
      throw new Error("policy exploded");
    });
  }
  const bridge = createCtxFsBridge(ctx, fs, (message) => warnings.push(message));
  const deps: ToolDependencies = {
    io: createLocalFileIO(),
    sandbox,
    coreIo: bridge.io,
    observations: bridge.observations,
  };
  return { ctx, fs, policy, observations: bridge.observations, deps, warnings };
}

function shellExec(cwd: string, name: string, command: string): ToolExecution {
  return { ...makeExec(cwd, name), arguments: { command } } as ToolExecution;
}

function toolResult(value: unknown): Readonly<ToolExecutionResult> {
  return {
    isError: false,
    value,
    content: [{ type: "text", text: "raw" }],
  } as unknown as Readonly<ToolExecutionResult>;
}

describe("host observation channel", () => {
  it("a served read lets the built-in write replace the same file", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const h = harness();
      const value = (await buildReadTool(h.deps).execute(
        { path: "sample.ts" },
        makeExec(cwd, "read"),
      )) as { text: string };
      expect(value.text).toContain("aaa");
      expect(h.policy.observedFor(path)).toBe(1);
      expect(h.policy.observes(SESSION, path)).toBe(true);

      await builtinWrite(h.ctx, h.fs, path, "next\n", makeExec(cwd, "write"));
      expect(await readFile(path, "utf-8")).toBe("next\n");
    });
  });

  it("still refuses a built-in write over a file this session never read", async () => {
    await withTempFile("unread.ts", "aaa\n", async ({ cwd, path }) => {
      const h = harness();
      await expect(
        builtinWrite(h.ctx, h.fs, path, "next\n", makeExec(cwd, "write")),
      ).rejects.toMatchObject({ code: "FS_NOT_OBSERVED" });
      expect(await readFile(path, "utf-8")).toBe("aaa\n");
    });
  });

  it("keeps creating a new file through the same guard", async () => {
    await withTempDir("dsh-fs-observed-", async (dir) => {
      const h = harness();
      const path = join(dir, "fresh.ts");
      await builtinWrite(h.ctx, h.fs, path, "hello\n", makeExec(dir, "write"));
      expect(await readFile(path, "utf-8")).toBe("hello\n");
    });
  });

  it("publishes a confirmed-absent target as an absent observation", async () => {
    await withTempDir("dsh-fs-observed-", async (dir) => {
      const h = harness();
      const path = join(dir, "missing.ts");
      await h.observations.publish(path, makeExec(dir, "read"));
      expect(h.policy.events).toEqual([{ session: SESSION, path, kind: "absent" }]);
    });
  });

  it("publishes an absent observation when a read confirms the file is missing", async () => {
    await withTempDir("dsh-fs-observed-", async (dir) => {
      const h = harness();
      const path = join(dir, "missing.ts");
      await expect(
        buildReadTool(h.deps).execute({ path: "missing.ts" }, makeExec(dir, "read")),
      ).rejects.toBeDefined();
      expect(h.policy.events).toEqual([{ session: SESSION, path, kind: "absent" }]);
    });
  });

  it("a session-less read publishes nothing a session-scoped write policy can use", async () => {
    await withTempFile("sample.ts", "aaa\n", async ({ cwd, path }) => {
      const h = harness();
      const agentless = {
        ...makeExec(cwd, "read"),
        agent: {
          id: "sessionless-agent",
          ctx: {
            get: (key: string) => (key === "workingDirectory" ? { get: () => cwd } : undefined),
          },
        },
      } as unknown as ToolRunContext;

      await buildReadTool(h.deps).execute({ path: "sample.ts" }, agentless);
      expect(h.policy.events).toHaveLength(1);
      expect(h.policy.events[0]?.session).toBe("");
      expect(h.policy.observes(SESSION, path)).toBe(false);

      // The negative face: a later session-scoped write still cannot replace it.
      await expect(
        builtinWrite(h.ctx, h.fs, path, "next\n", makeExec(cwd, "write")),
      ).rejects.toMatchObject({ code: "FS_NOT_OBSERVED" });
    });
  });

  it("publishes exactly once per successful read, edit, undo, view and write read-back", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const h = harness();
      const warn = (message: string): void => {
        h.warnings.push(message);
      };

      const value = (await buildReadTool(h.deps).execute(
        { path: "sample.ts" },
        makeExec(cwd, "read"),
      )) as { text: string };
      expect(h.policy.observedFor(path)).toBe(1);

      const anchor = anchorAt(value.text, 1);
      await buildEditTool(h.deps).execute(
        { file: "sample.ts", edits: [{ anchor_from: anchor, anchor_to: anchor, text: "BBB" }] },
        makeExec(cwd, "edit"),
      );
      expect(h.policy.observedFor(path)).toBe(2);
      expect(h.policy.intentsFor(path)).toBe(1);

      await buildUndoTool(h.deps).execute({ path: "sample.ts" }, makeExec(cwd, "undo_last_edit"));
      expect(h.policy.observedFor(path)).toBe(3);
      expect(h.policy.intentsFor(path)).toBe(2);

      const hooks = createShellHooks(defaultShellHookDeps(h.deps, warn));
      const view = await hooks.postExecute(
        shellExec(cwd, "pwsh", "Get-Content sample.ts"),
        toolResult({
          foreground: {
            stdout: { text: "aaa\nbbb\nccc\n", truncated: false },
            stderr: { text: "", truncated: false },
          },
        }),
        async (): Promise<PostToolDecision> => ({ kind: "accept" }),
      );
      expect(view.kind).toBe("accept");
      expect(h.policy.observedFor(path)).toBe(4);

      const writeHooks = createWriteHooks(defaultWriteHookDeps(warn, h.deps.io, h.observations));
      const written = await writeHooks.postExecute(
        {
          ...makeExec(cwd, "write"),
          arguments: { file_path: "sample.ts", content: "aaa\nbbb\nccc\n" },
        } as ToolExecution,
        toolResult(undefined),
        async (): Promise<PostToolDecision> => ({ kind: "accept" }),
      );
      expect(written.kind).toBe("accept");
      expect(h.policy.observedFor(path)).toBe(5);
      expect(h.warnings).toEqual([]);
    });
  });

  it("publishes at most once per call and file", async () => {
    await withTempFile("sample.ts", "aaa\n", async ({ cwd, path }) => {
      const h = harness();
      const exec = makeExec(cwd, "read");
      await h.observations.publish(path, exec);
      await h.observations.publish(path, exec);
      expect(h.policy.observedFor(path)).toBe(1);

      await h.observations.publish(path, makeExec(cwd, "read"));
      expect(h.policy.observedFor(path)).toBe(2);
    });
  });

  it("keeps the tool result byte-identical when a publishing listener throws", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const clean = harness();
      const expected = await buildReadTool(clean.deps).execute(
        { path: "sample.ts" },
        makeExec(cwd, "read"),
      );

      const broken = harness({ throwOnObserved: true });
      const actual = await buildReadTool(broken.deps).execute(
        { path: "sample.ts" },
        makeExec(cwd, "read"),
      );

      expect(actual).toEqual(expected);
      expect(broken.warnings.some((line) => line.includes("fs/observed"))).toBe(true);
      expect(broken.policy.observedFor(path)).toBe(1);
    });
  });

  it("a composition without the channel publishes nothing and serves the same text", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const local = harness();
      const plainDeps: ToolDependencies = { io: createLocalFileIO(), sandbox };
      const plain = await buildReadTool(plainDeps).execute(
        { path: "sample.ts" },
        makeExec(cwd, "read"),
      );
      expect(local.policy.events).toHaveLength(0);

      const bridged = harness();
      const served = await buildReadTool(bridged.deps).execute(
        { path: "sample.ts" },
        makeExec(cwd, "read"),
      );

      expect(served).toEqual(plain);
      expect(bridged.policy.observedFor(path)).toBe(1);
    });
  });
});
