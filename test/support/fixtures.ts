import { readFileSync, rmSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { beforeAll, afterAll, vi } from "vitest";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { shutdownHashStore } from "../../src/hash-store";
import { diagnosticsLogPath } from "../../src/diagnostics";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { buildReadTool } from "../../dsh/tools/read.js";
import { createLocalFileIO } from "../../dsh/fs.js";
import type { FileIO, SandboxController, ToolDependencies } from "../../dsh/contracts.js";
import { createEditTool } from "./edit-use-case.js";
import { executeUndoLastEdit } from "../../src/edit-undo.js";
import { formatPageHeader } from "../../src/file-content/served-header.js";
import type { SpanProvider } from "../../src/read-expansion/span-expansion.js";

/** The shape `diagnostics.log` writes: one JSON object per line (see src/diagnostics.ts). */
export type DiagnosticRecord = {
  ts: string;
  level: "error" | "warn" | "info";
  scope: string;
  message: string;
  error?: { name: string; code?: string; message: string; stack: string[] };
  context?: Record<string, unknown>;
  pid: number;
};

/**
 * The records the extension's diagnostic sink wrote for this worker.
 *
 * WHY a file read rather than a `console` spy: the sink's contract IS the file, and a spy on
 * console would re-assert the very fd-1/2 write the sink exists to remove — the terminal belongs to
 * Pi's differential renderer, so an assertion of "it printed" is an assertion of the bug.
 */
export function readDiagnostics(): DiagnosticRecord[] {
  try {
    return readFileSync(diagnosticsLogPath(), "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as DiagnosticRecord);
  } catch {
    // WHY: an absent log is the honest reading of "nothing was reported".
    return [];
  }
}

/** Drop the records written so far, so a test can assert on its own slice of the log. */
export function clearDiagnostics(): void {
  // SAFETY: best effort — a missing file already means "no records".
  rmSync(diagnosticsLogPath(), { force: true });
}
export async function getWritableTempRoot(): Promise<string> {
  const fallback = join(process.cwd(), ".tmp");
  await mkdir(fallback, { recursive: true });
  return fallback;
}

export async function setupTestHome(): Promise<{
  home: string;
  testPath: string;
  cleanup: () => Promise<void>;
}> {
  await initHasher();
  const tmpHome = await mkdtemp(join(await getWritableTempRoot(), "testhome-"));
  vi.stubEnv("HOME", tmpHome);
  vi.stubEnv("XDG_CONFIG_HOME", "");
  // WHY: (#190) the two roots this extension resolves are the agent directory and the XDG state
  // WHY: directory; an inherited value would point them at the developer's real ones.
  vi.stubEnv("XDG_STATE_HOME", "");
  vi.stubEnv("PI_CODING_AGENT_DIR", "");
  const testPath = join(tmpHome, "test.txt");
  return {
    home: tmpHome,
    testPath,
    cleanup: async () => {
      shutdownHashStore();
      vi.unstubAllEnvs();
      await rm(tmpHome, { recursive: true, force: true });
    },
  };
}
export function useTestHome(): { testPath: string } {
  const state: { testPath: string } = { testPath: "" };
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const s = await setupTestHome();
    state.testPath = s.testPath;
    cleanup = s.cleanup;
  });

  afterAll(async () => {
    await cleanup?.();
  });

  return state;
}

// NOTE (#89/#190): with the setupFiles seam active the store no longer follows this HOME stub, so a test that needs a HOME-derived state dir must clear the seam with an empty PI_BETTER_EDIT_CONFIG_DIR.
export function withHome(home: string | undefined): () => void {
  const previousHome = process.env.HOME;
  const previousXdg = process.env.XDG_CONFIG_HOME;
  const previousXdgState = process.env.XDG_STATE_HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = "";
  process.env.XDG_STATE_HOME = "";
  process.env.PI_CODING_AGENT_DIR = "";
  return () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdg;
    if (previousXdgState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previousXdgState;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  };
}

async function freshCwd(): Promise<{ cwd: string; restoreHome: () => void }> {
  const cwd = await mkdtemp(join(await getWritableTempRoot(), "pi-hashline-test-"));
  return { cwd, restoreHome: withHome(cwd) };
}

export async function withTempFile(
  name: string,
  content: string,
  run: (args: { cwd: string; path: string }) => Promise<void>,
): Promise<void> {
  const { cwd, restoreHome } = await freshCwd();
  const path = join(cwd, name);
  try {
    await writeFile(path, content, "utf-8");
    await run({ cwd, path });
  } finally {
    shutdownHashStore();
    await rm(cwd, { recursive: true, force: true });
    restoreHome();
  }
}

export async function withTempBytes(
  name: string,
  bytes: Uint8Array,
  run: (args: { cwd: string; path: string }) => Promise<void>,
): Promise<void> {
  const { cwd, restoreHome } = await freshCwd();
  const path = join(cwd, name);
  try {
    await writeFile(path, bytes);
    await run({ cwd, path });
  } finally {
    shutdownHashStore();
    await rm(cwd, { recursive: true, force: true });
    restoreHome();
  }
}

export async function withTempSubdir(
  name: string,
  run: (args: { cwd: string; path: string }) => Promise<void>,
): Promise<void> {
  const { cwd, restoreHome } = await freshCwd();
  const path = join(cwd, name);
  try {
    await mkdir(path, { recursive: true });
    await run({ cwd, path });
  } finally {
    shutdownHashStore();
    await rm(cwd, { recursive: true, force: true });
    restoreHome();
  }
}

export async function withTempDir(
  prefix: string,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(await getWritableTempRoot(), prefix));
  const restoreHome = withHome(dir);
  try {
    await run(dir);
  } finally {
    shutdownHashStore();
    await rm(dir, { recursive: true, force: true });
    restoreHome();
  }
}

export async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(await getWritableTempRoot(), prefix));
  process.env.HOME = dir;
  process.env.XDG_CONFIG_HOME = "";
  // WHY (#89): the setupFiles seam is always set, so without clearing it here the store would be one per
  // WHY: file; HOME is repointed per call, so clearing it restores per-call freshness under this temp HOME.
  process.env.PI_BETTER_EDIT_CONFIG_DIR = "";
  // WHY (#190): with the seam cleared the two roots now come from HOME, so any inherited XDG state
  // WHY: or agent directory would outrank the per-call temp HOME this helper just published.
  process.env.XDG_STATE_HOME = "";
  process.env.PI_CODING_AGENT_DIR = "";
  return dir;
}

// WHY: (#165) tool contexts must carry a session — sessionKeyFor fails loud without one — so the
// WHY: shared fixture ctx supplies this fixed session to keep read/preview/execute agreeing.
export const TEST_SESSION_ID = "fixture-session";
export const testSessionManager = { getSessionId: () => TEST_SESSION_ID };

const fixtureIo: FileIO = createLocalFileIO();
const fixtureSandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};
const fixtureDeps: ToolDependencies = { io: fixtureIo, sandbox: fixtureSandbox };

/** Translate the historical pi-shaped fixture context into a dsh ToolRunContext. */
function dshExec(
  ctx: { cwd: string; sessionManager?: { getSessionId(): string } },
  signal?: AbortSignal,
): ToolRunContext {
  const sessionKey = ctx.sessionManager?.getSessionId() ?? TEST_SESSION_ID;
  const agent = {
    id: sessionKey,
    session: { header: { cwd: ctx.cwd } },
    ctx: {
      get: (name: string) => (name === "workingDirectory" ? { get: () => ctx.cwd } : undefined),
    },
  };
  return {
    callId: "fixture-call",
    name: "fixture",
    arguments: {},
    signal: signal ?? new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
}

/** The historical read result envelope, rebuilt from the dsh read tool's canonical output. */
function readEnvelope(
  params: { file?: unknown; path?: unknown; mode?: unknown },
  raw: {
    text: string;
    presentation?: {
      path?: string;
      offset?: number;
      lines?: Array<{ number: number; text: string }>;
      totalLines?: number;
    };
  },
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  const presentation = raw.presentation;
  const rows = presentation?.lines ?? [];
  const totalLines = presentation?.totalLines ?? rows.length;
  const startLine = presentation?.offset ?? 1;
  const file =
    typeof params.file === "string"
      ? params.file
      : typeof params.path === "string"
        ? params.path
        : (presentation?.path ?? "");
  const alreadyHasSectionHeader = raw.text.startsWith("[Lines ");
  let text = raw.text;
  if (!alreadyHasSectionHeader && rows.length > 0) {
    const wholeFile = startLine === 1 && rows.length === totalLines;
    const header = formatPageHeader({
      file,
      totalLines,
      ...(wholeFile ? {} : { shownRange: { startLine, endLine: startLine + rows.length - 1 } }),
      ...(params.mode === "verbatim" ? { verbatim: true } : {}),
    });
    text = `${header}\n${raw.text}`;
  }
  return {
    content: [{ type: "text", text }],
    details: {
      ...presentation,
      ...(rows.length > 0 && startLine + rows.length - 1 < totalLines
        ? { nextOffset: startLine + rows.length }
        : {}),
    },
  };
}

export function buildFixtureReadTool(spanProvider?: SpanProvider): {
  name: string;
  execute: (...args: any[]) => Promise<unknown>;
} {
  const definition = buildReadTool(fixtureDeps, spanProvider === undefined ? {} : { spanProvider });
  return {
    name: "read",
    async execute(
      _toolCallId: string,
      params: any,
      signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: any,
    ) {
      const request = { ...params };
      if (request.path === undefined && request.file !== undefined) request.path = request.file;
      const raw = (await definition.execute(request, dshExec(ctx, signal))) as {
        text: string;
        presentation?: {
          path?: string;
          offset?: number;
          lines?: Array<{ number: number; text: string }>;
          totalLines?: number;
        };
      };
      return readEnvelope(params, raw);
    },
  };
}

function buildFixtureEditTool(): {
  name: string;
  execute: (...args: any[]) => Promise<unknown>;
  preview: (...args: any[]) => Promise<unknown>;
} {
  const tool = createEditTool();
  return {
    name: "edit",
    async execute(
      _toolCallId: string,
      params: any,
      signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: any,
    ) {
      return tool.execute(params, signal, { cwd: ctx.cwd, sessionManager: ctx.sessionManager });
    },
    async preview(
      request: unknown,
      cwd: string,
      ctx: { sessionManager?: { getSessionId(): string } },
    ) {
      return tool.preview(request, cwd, ctx);
    },
  };
}

function buildFixtureUndoTool(): { name: string; execute: (...args: any[]) => Promise<unknown> } {
  return {
    name: "undo_last_edit",
    async execute(
      _toolCallId: string,
      params: any,
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: any,
    ) {
      return executeUndoLastEdit(
        params,
        { cwd: ctx.cwd, sessionManager: ctx.sessionManager },
        {
          withFileMutationQueue: (_path, run) => run(),
        },
      );
    },
  };
}

/** Register the three hashline tools into a pi-shaped fake registry (test harness only). */
export function register(pi: { registerTool(tool: any): void }): void {
  pi.registerTool(buildFixtureReadTool());
  pi.registerTool(buildFixtureEditTool());
  pi.registerTool(buildFixtureUndoTool());
}

export function makeFakePiRegistry() {
  const tools = new Map<string, any>();
  const sessionStartHandlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
  return {
    pi: {
      registerTool(tool: any) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
        if (event === "session_start") sessionStartHandlers.push(handler);
      },
      startSession(ctx: unknown) {
        for (const handler of sessionStartHandlers) {
          void handler({ type: "session_start", reason: "startup" }, ctx);
        }
      },
    } as any,
    getTool(name: string) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      return tool;
    },
  };
}

export function makeFakeEditRegistry() {
  const tool = buildFixtureEditTool();
  return { tool };
}

export function setupIntegrationTest(cwd: string) {
  const { pi, getTool } = makeFakePiRegistry();
  register(pi);
  const ctx = { cwd, ui: { notify() {} }, sessionManager: testSessionManager } as any;
  return {
    pi,
    getTool,
    ctx,
    readTool: getTool("read"),
    editTool: getTool("edit"),
    undoTool: getTool("undo_last_edit"),
  };
}

export function setupReadTest(cwd: string) {
  const { pi, getTool } = makeFakePiRegistry();
  register(pi);
  return { readTool: getTool("read"), ctx: { cwd, sessionManager: testSessionManager } as any };
}

export function getText(result: { content: Array<{ text?: string }> }): string {
  const text = result.content[0]?.text ?? "";
  return text
    .split("\n")
    .map((line) => line.replace(/^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))/, ""))
    .join("\n");
}
export function extractHash(line: string): string {
  return line.replace(/^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))/, "").split("│")[0]!;
}

/**
 * The served rows of a read result: every `HASH│content` line, with the per-file header (spec §4.4)
 * and any inline warning left out. WHY: a test that read `split("\n")[N]` or counted its length was
 * addressing rows, and the header is chrome, not a row.
 */
export function anchorRows(text: string): string[] {
  const re = new RegExp(`^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))?[A-Za-z0-9]{${HASH_LEN}}│`);
  return text
    .split("\n")
    .filter((line) => re.test(line))
    .map((line) => line.replace(/^(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))/, ""));
}

export function expectedEditContent(
  lines: string[],
  s: number,
  e: number,
  repl: string[],
  trailingNewline: boolean,
): string {
  const expected = [...lines.slice(0, s - 1), ...repl, ...lines.slice(e)].join("\n");
  if (trailingNewline) return expected + "\n";
  if (e === lines.length && repl.length === 0 && s >= 2 && lines[s - 2]!.length === 0) {
    return expected + "\n";
  }
  return expected;
}

/**
 * `lineHashes` with the store side effect named (arch-03).
 *
 * WHY: the serve/lease tests below derive a file's anchors and then read the snapshot/lineage back;
 * WHY: that used to happen through the retired process-global IO, which silently chose a store from
 * WHY: the environment. This threads the same store explicitly, so the call still materializes the
 * WHY: snapshot the test asserts on without any ambient fallback to leak into src.
 */
export async function materializedLineHashes(
  content: string,
  path: string,
  previous?: { content: string; hashes: string[]; removedHashes?: Set<string> },
  persist?: boolean,
): Promise<string[]> {
  const { lineHashes } = await import("../../src/hashline/hash-identity.js");
  const { snapshotIOFor } = await import("../../src/snapshot-store");
  const { loadHashStore } = await import("../../src/hash-store");
  return lineHashes(content, path, previous, snapshotIOFor(await loadHashStore()), persist);
}

export async function makeTag(
  content: string,
  line: number,
  path: string,
): Promise<{ hash: string }> {
  const { lineHashes } = await import("../../src/hashline/hash-identity.js");
  const hashes = await lineHashes(content, path);
  return { hash: hashes[line - 1]! };
}
