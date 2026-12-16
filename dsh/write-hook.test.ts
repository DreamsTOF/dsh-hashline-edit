/**
 * Write-hook tests: the served-echo refusal gate, the post-write anchored
 * auto-read, and the host registration seam.
 *
 * The unit half injects `WriteHookDeps`, so the evidence gate is exercised
 * without a store. The integration half drives the production dependency set
 * over a real temp file and the isolated served store: it proves the auto-read
 * records anchors for the session and that the next write reproducing one of
 * them is refused.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type {
  PostToolDecision,
  PreToolDecision,
  ToolExecution,
  ToolExecutionResult,
} from "@deepseek-ai/dsh-tools";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { resolveTarget } from "../src/fs-write.js";
import { loadHashStore } from "../src/hash-store.js";
import { canonDigest, initHasher } from "../src/hashline/hash-identity.js";
import { createSessionHandle, loadLeases } from "../src/served-session/index.js";
import {
  clearAllServedRefusalsForTest,
  trackServedWriteRefusal,
} from "../src/served-session/serve-render.js";
import { getSnapshot } from "../src/snapshot-store/index.js";
import type { FileIO } from "./contracts.js";
import type { OutputFormat } from "./output-format.js";
import { createLocalFileIO } from "./fs.js";
import {
  AUTO_READ_HEADING,
  NATIVE_AUTO_READ_HEADING,
  createWriteHooks,
  defaultWriteHookDeps,
  registerWriteHook,
  type ServedSnapshot,
  type WriteHookDeps,
} from "./write-hook.js";

import { HASH_LEN } from "../src/hashline/alphabet.js";

const SERVED_HASH = "wXyZ".slice(0, HASH_LEN);
const cleaners: Array<() => Promise<void>> = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleaners.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleaners.length > 0) {
    const clean = cleaners.pop();
    if (clean !== undefined) await clean();
  }
});

interface FakeExecOptions {
  name?: string;
  args?: unknown;
  sessionId?: string | null;
  cwd?: string;
}

function fakeExec(options: FakeExecOptions = {}): ToolExecution {
  const sessionId = options.sessionId === undefined ? "session-1" : options.sessionId;
  const agent =
    sessionId === null
      ? undefined
      : { session: { id: sessionId, header: { cwd: options.cwd ?? "C:\\repo" } } };
  return {
    callId: "call-1",
    rootCallId: "call-1",
    name: options.name ?? "write",
    arguments: options.args ?? { file_path: "a.txt", content: "hello" },
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolExecution;
}

function successResult(text = "written"): ToolExecutionResult {
  return {
    isError: false,
    value: null,
    content: [{ type: "text", text }],
  } as unknown as ToolExecutionResult;
}

function allowDecision(): Promise<PreToolDecision> {
  return Promise.resolve({ kind: "allow" });
}

function acceptDecision(): Promise<PostToolDecision> {
  return Promise.resolve({ kind: "accept" });
}

interface DepsOptions {
  served?: readonly (string | null)[];
  canonDigests?: readonly (string | null)[];
  autoRead?: string | Error;
  autoReadEnabled?: boolean;
  outputFormat?: OutputFormat;
  resolvePath?: (rawPath: string, cwd: string) => Promise<string>;
  loadFails?: boolean;
}

function fakeDeps(options: DepsOptions = {}): {
  deps: WriteHookDeps;
  warnings: string[];
  calls: { resolve: number; load: number; autoRead: number };
} {
  const warnings: string[] = [];
  const calls = { resolve: 0, load: 0, autoRead: 0 };
  const served: ServedSnapshot = {
    served: options.served ?? [],
    canonDigests: options.canonDigests ?? [],
  };
  const deps: WriteHookDeps = {
    autoReadEnabled: options.autoReadEnabled !== false,
    ...(options.outputFormat === undefined ? {} : { outputFormat: options.outputFormat }),
    async resolvePath(rawPath, cwd) {
      calls.resolve += 1;
      return options.resolvePath === undefined
        ? Promise.resolve(join(cwd, rawPath))
        : options.resolvePath(rawPath, cwd);
    },
    async loadServedState() {
      calls.load += 1;
      if (options.loadFails === true) throw new Error("store exploded");
      return served;
    },
    async autoRead() {
      calls.autoRead += 1;
      const autoRead = options.autoRead ?? "ROWS";
      if (autoRead instanceof Error) throw autoRead;
      return autoRead;
    },
    warn(message) {
      warnings.push(message);
    },
  };
  return { deps, warnings, calls };
}

describe("pre-execute: served hash echo refusal", () => {
  it("denies a write line that reproduces a row served for this session and file", async () => {
    const line = "hello world";
    const { deps } = fakeDeps({
      served: [SERVED_HASH, null],
      canonDigests: [canonDigest(line), null],
    });
    const hooks = createWriteHooks(deps);
    let nextCalls = 0;
    const decision = await hooks.preExecute(
      fakeExec({ args: { file_path: "a.txt", content: `${SERVED_HASH}│${line}\nsecond line` } }),
      () => {
        nextCalls += 1;
        return allowDecision();
      },
    );
    expect(decision.kind).toBe("deny");
    if (decision.kind !== "deny") throw new Error("expected deny");
    expect(decision.reason).toContain("[E_SUSPICIOUS_TEXT]");
    expect(decision.reason).toContain("a.txt");
    expect(decision.reason).toContain(SERVED_HASH);
    expect(nextCalls).toBe(0);
  });

  it("allows a matching anchor whose content does not reproduce the served line", async () => {
    const { deps } = fakeDeps({
      served: [SERVED_HASH],
      canonDigests: [canonDigest("the served bytes")],
    });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.preExecute(
      fakeExec({ args: { file_path: "a.txt", content: `${SERVED_HASH}│different bytes` } }),
      allowDecision,
    );
    expect(decision.kind).toBe("allow");
  });

  it("never refuses on shape alone when there is no canon evidence", async () => {
    const { deps } = fakeDeps({ served: [SERVED_HASH], canonDigests: [] });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.preExecute(
      fakeExec({ args: { file_path: "a.txt", content: `${SERVED_HASH}│anything` } }),
      allowDecision,
    );
    expect(decision.kind).toBe("allow");
  });

  it("allows ordinary content with no anchor row", async () => {
    const { deps } = fakeDeps({ served: [SERVED_HASH], canonDigests: [canonDigest("x")] });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.preExecute(
      fakeExec({ args: { file_path: "a.txt", content: "plain content\nno anchors" } }),
      allowDecision,
    );
    expect(decision.kind).toBe("allow");
  });

  it("fails open and warns when served state cannot be loaded", async () => {
    const { deps, warnings } = fakeDeps({ loadFails: true });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.preExecute(
      fakeExec({ args: { file_path: "a.txt", content: `${SERVED_HASH}│anything` } }),
      allowDecision,
    );
    expect(decision.kind).toBe("allow");
    expect(warnings.join("\n")).toContain("failed open");
    expect(warnings.join("\n")).toContain("store exploded");
  });

  it("ignores non-write tools and session-less executions before touching the store", async () => {
    const { deps, calls } = fakeDeps();
    const hooks = createWriteHooks(deps);
    expect((await hooks.preExecute(fakeExec({ name: "edit" }), allowDecision)).kind).toBe("allow");
    expect((await hooks.preExecute(fakeExec({ sessionId: null }), allowDecision)).kind).toBe(
      "allow",
    );
    expect(calls.load).toBe(0);
  });
});

describe("post-execute: anchored auto-read", () => {
  it("appends the auto-read block to an accepted write", async () => {
    const { deps } = fakeDeps({ autoRead: "ROWS" });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.postExecute(fakeExec(), successResult("written"), acceptDecision);
    expect(decision.kind).toBe("accept");
    if (decision.kind !== "accept") throw new Error("expected accept");
    const content = decision.content ?? [];
    expect(content).toHaveLength(2);
    expect(content[0]).toEqual({ type: "text", text: "written" });
    expect(content[1]).toEqual({
      type: "text",
      text: `\n\n${AUTO_READ_HEADING}\nROWS`,
    });
  });

  it("keeps a tool-provided content projection and appends after it", async () => {
    const { deps } = fakeDeps();
    const hooks = createWriteHooks(deps);
    const decision = await hooks.postExecute(fakeExec(), successResult("fallback"), () =>
      Promise.resolve({ kind: "accept", content: [{ type: "text", text: "custom" }] }),
    );
    if (decision.kind !== "accept") throw new Error("expected accept");
    expect(decision.content?.map((block) => ("text" in block ? block.text : ""))).toEqual([
      "custom",
      `\n\n${AUTO_READ_HEADING}\nROWS`,
    ]);
  });

  it("never replaces a custom value projection", async () => {
    const { deps, calls } = fakeDeps();
    const hooks = createWriteHooks(deps);
    const decision = await hooks.postExecute(fakeExec(), successResult(), () =>
      Promise.resolve({ kind: "accept", value: 42 }),
    );
    expect(decision).toEqual({ kind: "accept", value: 42 });
    expect(calls.autoRead).toBe(0);
  });

  it("returns the native result untouched when the auto-read switch is off", async () => {
    const { deps, calls } = fakeDeps({ autoReadEnabled: false });
    const hooks = createWriteHooks(deps);
    const next: PostToolDecision = { kind: "accept" };

    const decision = await hooks.postExecute(fakeExec(), successResult("written"), () =>
      Promise.resolve(next),
    );

    expect(decision).toBe(next);
    expect(calls.autoRead).toBe(0);
  });

  it("leaves error results, non-write tools and non-accepted decisions untouched", async () => {
    const { deps, calls } = fakeDeps();
    const hooks = createWriteHooks(deps);
    const failure = {
      isError: true,
      error: { message: "boom" },
      content: [],
    } as unknown as ToolExecutionResult;
    expect(await hooks.postExecute(fakeExec(), failure, acceptDecision)).toEqual({
      kind: "accept",
    });
    expect(
      await hooks.postExecute(fakeExec({ name: "edit" }), successResult(), acceptDecision),
    ).toEqual({ kind: "accept" });
    expect(
      await hooks.postExecute(fakeExec(), successResult(), () =>
        Promise.resolve({ kind: "block", feedback: [{ type: "text", text: "no" }] }),
      ),
    ).toEqual({ kind: "block", feedback: [{ type: "text", text: "no" }] });
    expect(calls.autoRead).toBe(0);
  });

  it("fails open and warns when the auto-read throws", async () => {
    const { deps, warnings } = fakeDeps({ autoRead: new Error("read exploded") });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.postExecute(fakeExec(), successResult(), acceptDecision);
    expect(decision).toEqual({ kind: "accept" });
    expect(warnings.join("\n")).toContain("auto-read after write failed");
    expect(warnings.join("\n")).toContain("read exploded");
  });
});

describe("post-execute: native auto-read", () => {
  it("appends the auto-read block under the native heading", async () => {
    const { deps } = fakeDeps({ autoRead: "NATIVE PAGE", outputFormat: "native" });
    const hooks = createWriteHooks(deps);
    const decision = await hooks.postExecute(fakeExec(), successResult("written"), acceptDecision);
    expect(decision.kind).toBe("accept");
    if (decision.kind !== "accept") throw new Error("expected accept");
    expect(decision.content).toEqual([
      { type: "text", text: "written" },
      { type: "text", text: `\n\n${NATIVE_AUTO_READ_HEADING}\nNATIVE PAGE` },
    ]);
    expect(NATIVE_AUTO_READ_HEADING).not.toBe(AUTO_READ_HEADING);
    expect(
      defaultWriteHookDeps(() => {}, createLocalFileIO(), undefined, {
        outputFormat: "native",
      }).outputFormat,
    ).toBe("native");
    expect(defaultWriteHookDeps(() => {}, createLocalFileIO()).outputFormat).toBe("anchored");
  });

  it("returns the native one-line success untouched when the auto-read switch is off", async () => {
    const { deps, calls } = fakeDeps({ autoReadEnabled: false, outputFormat: "native" });
    const hooks = createWriteHooks(deps);
    const next: PostToolDecision = {
      kind: "accept",
      content: [{ type: "text", text: "wrote a.txt" }],
    };
    const decision = await hooks.postExecute(fakeExec(), successResult("wrote a.txt"), () =>
      Promise.resolve(next),
    );
    expect(decision).toBe(next);
    expect(calls.autoRead).toBe(0);
  });
});
describe("registerWriteHook", () => {
  it("binds both listeners on the agent scope and disposes them", async () => {
    const handlers = new Map<string, (...args: never[]) => unknown>();
    const removed: string[] = [];
    const agentCtx = {
      on(event: string, handler: (...args: never[]) => unknown) {
        handlers.set(event, handler);
        return () => {
          removed.push(event);
        };
      },
    } as unknown as Context;
    const rootCtx = { logger: { warn: () => {} } } as unknown as Context;

    const dispose = registerWriteHook(rootCtx, agentCtx, {} as FileIO);
    expect([...handlers.keys()]).toEqual(["tools/pre-execute", "tools/post-execute"]);

    // WHY: the glue delegates non-write calls without touching core IO.
    const pre = handlers.get("tools/pre-execute") as (
      exec: ToolExecution,
      next: () => Promise<PreToolDecision>,
    ) => Promise<PreToolDecision>;
    expect((await pre(fakeExec({ name: "edit" }), allowDecision)).kind).toBe("allow");

    dispose();
    expect(removed).toEqual(["tools/pre-execute", "tools/post-execute"]);
  });
});

describe("default dependency set over a real file", () => {
  beforeAll(async () => {
    await initHasher();
  });

  it("auto-reads a written file, records its anchors, and then refuses an echo of them", async () => {
    const dir = await tempDir("dsh-write-hook-");
    const path = join(dir, "notes.txt");
    await writeFile(path, "alpha\nbeta\n", "utf-8");
    const sessionKey = "session-write-hook";
    const warnings: string[] = [];
    const hooks = createWriteHooks(
      defaultWriteHookDeps((message) => warnings.push(message), createLocalFileIO(), undefined, {
        autoReadEnabled: true,
      }),
    );

    const decision = await hooks.postExecute(
      fakeExec({
        cwd: dir,
        args: { file_path: path, content: "alpha\nbeta\n" },
        sessionId: sessionKey,
      }),
      successResult(),
      acceptDecision,
    );
    if (decision.kind !== "accept") throw new Error("expected accept");
    const appended = decision.content?.[1];
    expect(appended !== undefined && "text" in appended).toBe(true);
    const text = appended !== undefined && "text" in appended ? appended.text : "";
    expect(text).toContain(AUTO_READ_HEADING);
    const row = new RegExp(
      `^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?([A-Za-z0-9]{${HASH_LEN}})│alpha$`,
      "m",
    ).exec(text);
    expect(row, text).not.toBeNull();
    const anchor = row?.[1] ?? "";

    const resolved = await resolveTarget(path);
    const handle = createSessionHandle(sessionKey, resolved);
    const served = await handle.load();
    expect(served.length).toBe(2);
    expect(served[0]).toBe(anchor);
    const digests = await handle.loadCanonDigests();
    expect(digests.some((digest) => digest !== null)).toBe(true);

    // WHY: the anchors the auto-read just served are the evidence the guard uses.
    const guard = await hooks.preExecute(
      fakeExec({
        cwd: dir,
        args: { file_path: path, content: `${anchor}│alpha\n` },
        sessionId: sessionKey,
      }),
      allowDecision,
    );
    expect(guard.kind).toBe("deny");
    if (guard.kind !== "deny") throw new Error("expected deny");
    expect(guard.reason).toContain("[E_SUSPICIOUS_TEXT]");
    expect(warnings).toEqual([]);
  });
  it("native auto-read appends the host's native page and records no served state", async () => {
    const dir = await tempDir("dsh-write-hook-native-");
    const path = join(dir, "notes.txt");
    await writeFile(path, "alpha\r\nbeta\r\n", "utf-8");
    const sessionKey = "session-write-hook-native";
    const warnings: string[] = [];
    const published: Array<{ path: string; options: unknown }> = [];
    const observations = {
      announceWrite: async (): Promise<void> => {},
      publish: async (
        absolutePath: string,
        _exec?: object,
        options?: { fresh?: boolean },
      ): Promise<void> => {
        published.push({ path: absolutePath, options });
      },
    } as unknown as NonNullable<Parameters<typeof defaultWriteHookDeps>[2]>;
    const hooks = createWriteHooks(
      defaultWriteHookDeps((message) => warnings.push(message), createLocalFileIO(), observations, {
        autoReadEnabled: true,
        outputFormat: "native",
      }),
    );
    const exec = fakeExec({
      cwd: dir,
      args: { file_path: path, content: "alpha\r\nbeta\r\n" },
      sessionId: sessionKey,
    });

    const decision = await hooks.postExecute(exec, successResult(), acceptDecision);

    if (decision.kind !== "accept") throw new Error("expected accept");
    const appended = decision.content?.[1];
    expect(appended !== undefined && "text" in appended).toBe(true);
    const text = appended !== undefined && "text" in appended ? appended.text : "";
    const resolved = await resolveTarget(path);
    expect(text.startsWith(`\n\n${NATIVE_AUTO_READ_HEADING}\n`)).toBe(true);
    expect(text).not.toContain(AUTO_READ_HEADING);
    expect(text).toContain(`<path>${resolved}</path>\n<type>file</type>\n<content>`);
    expect(text).toContain("1: alpha\n2: beta");
    expect(text).toContain("(End of file - total 2 lines)");

    // No served state of any kind: no lease, no served rows, no epoch, no snapshot.
    const handle = createSessionHandle(sessionKey, resolved);
    expect(await handle.load()).toEqual([]);
    expect(await handle.loadEpochId()).toBeUndefined();
    const store = await loadHashStore();
    expect(loadLeases(store, sessionKey, resolved)).toEqual([]);
    expect(getSnapshot(store, resolved, "alpha\nbeta\n")).toBeUndefined();
    expect(getSnapshot(store, resolved, "alpha\r\nbeta\r\n")).toBeUndefined();

    // The host observation still publishes the post-write version.
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(resolved);
    expect(published[0]?.options).toMatchObject({ fresh: true });
    expect(warnings).toEqual([]);
  });

  it("native auto-read leaves the served refusal tally untouched", async () => {
    clearAllServedRefusalsForTest();
    const dir = await tempDir("dsh-write-hook-native-refusal-");
    const path = join(dir, "notes.txt");
    await writeFile(path, "alpha\n", "utf-8");
    const sessionKey = "session-write-hook-native-refusal";
    const resolved = await resolveTarget(path);
    expect(trackServedWriteRefusal(sessionKey, resolved, "alpha")).toBe(1);
    const hooks = createWriteHooks(
      defaultWriteHookDeps(() => {}, createLocalFileIO(), undefined, {
        autoReadEnabled: true,
        outputFormat: "native",
      }),
    );
    await hooks.postExecute(
      fakeExec({ cwd: dir, args: { file_path: path, content: "alpha\n" }, sessionId: sessionKey }),
      successResult(),
      acceptDecision,
    );
    expect(trackServedWriteRefusal(sessionKey, resolved, "alpha")).toBe(2);
    clearAllServedRefusalsForTest();
  });
});
