/**
 * End-to-end acceptance for the volatile `outputFormat` key (`"anchored" | "native"`).
 *
 * WHY this file sits at the integration layer: the unit suites prove each seam on its own
 * (`dsh/tools/read-native.test.ts`, `dsh/shell-hook.test.ts`, `dsh/write-hook.test.ts`,
 * `dsh/rg/tools.test.ts`, `dsh/host.test.ts`). This suite drives the real factories and production
 * dependency sets over a temp tree and the isolated served store, so the wiring `dsh/index.ts`
 * installs is what is asserted: byte-exact native pages (whole file, offset/limit, byte cap, line
 * cap, empty), no lease/snapshot/served/epoch writes, `fs/observed` publication, the folded
 * fallback, unchanged verbatim, shared multi-window budgets, native `rg` text, shell pass-through
 * and native `writeAutoRead`.
 *
 * `test/support/isolate-store.ts` (vitest setupFiles) pins the store under the worker temp root.
 *
 * @module dsh-hashline-edit/test/integration/output-format-native.test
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
  ToolRunContext,
} from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  FileIO,
  FsObservationChannel,
  FsObserveOptions,
  SandboxController,
  ToolDependencies,
} from "../../dsh/contracts.js";
import { createLocalFileIO } from "../../dsh/fs.js";
import { resolveSwitches } from "../../dsh/index.js";
import { DEFAULT_BASH_PROXY } from "../../dsh/bash-proxy.js";
import type { ToolMetrics } from "../../dsh/metrics/instrument.js";
import {
  DEFAULT_OUTPUT_FORMAT,
  OUTPUT_FORMATS,
  outputFormatValue,
} from "../../dsh/output-format.js";
import { buildRgTool } from "../../dsh/rg/tools.js";
import { formatRgText } from "../../dsh/rg/view.js";
import { createShellHooks, defaultShellHookDeps, registerShellHook } from "../../dsh/shell-hook.js";
import { buildReadTool } from "../../dsh/tools/read.js";
import {
  AUTO_READ_HEADING,
  NATIVE_AUTO_READ_HEADING,
  createWriteHooks,
  defaultWriteHookDeps,
  registerWriteHook,
} from "../../dsh/write-hook.js";
import { loadHashStore, shutdownHashStore } from "../../src/hash-store.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { clearAllServedRefusalsForTest } from "../../src/served-session/serve-render.js";
import { createSessionHandle, getServed, loadLeases } from "../../src/served-session/index.js";
import { getSnapshot } from "../../src/snapshot-store/index.js";
import { resolveTarget } from "../../src/fs-write.js";

const roots: string[] = [];
const io: FileIO = createLocalFileIO();
const sandbox = {} as unknown as SandboxController;

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  clearAllServedRefusalsForTest();
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

interface ObservationCall {
  readonly path: string;
  readonly exec: unknown;
  readonly options: FsObserveOptions | undefined;
}

interface Spy {
  readonly deps: ToolDependencies;
  readonly observations: FsObservationChannel;
  readonly published: ObservationCall[];
  readonly intents: string[];
  readonly metrics: unknown[];
}

function spy(): Spy {
  const published: ObservationCall[] = [];
  const intents: string[] = [];
  const metrics: unknown[] = [];
  const observations: FsObservationChannel = {
    async publish(absolutePath, exec, options) {
      published.push({ path: absolutePath, exec, options });
    },
    async announceWrite(absolutePath) {
      intents.push(absolutePath);
    },
  };
  const recorder: ToolMetrics = {
    record(event) {
      metrics.push(event);
    },
  };
  return {
    deps: { io, sandbox, observations, metrics: recorder },
    observations,
    published,
    intents,
    metrics,
  };
}

let sessionCounter = 0;

function makeExec(cwd: string, name = "read"): { exec: ToolRunContext; sessionKey: string } {
  sessionCounter += 1;
  const sessionKey = `native-format-session-${sessionCounter}`;
  const agent = {
    id: sessionKey,
    session: { id: sessionKey, header: { cwd } },
    ctx: {
      get: (key: string) => (key === "workingDirectory" ? { get: () => cwd } : undefined),
    },
  };
  const exec = {
    callId: "call-native",
    rootCallId: "call-native",
    name,
    arguments: {},
    signal: new AbortController().signal,
    agent,
  } as unknown as ToolRunContext;
  return { exec, sessionKey };
}

function shellExec(
  cwd: string,
  name: string,
  command: string,
): { exec: ToolExecution; sessionKey: string } {
  const { exec, sessionKey } = makeExec(cwd, name);
  const withArgs = {
    ...(exec as unknown as Record<string, unknown>),
    arguments: { command, description: "native format test" },
  };
  return { exec: withArgs as unknown as ToolExecution, sessionKey };
}

function writeExec(
  cwd: string,
  filePath: string,
  content: string,
  sessionKey: string,
): ToolExecution {
  return {
    callId: "call-write",
    rootCallId: "call-write",
    name: "write",
    arguments: { file_path: filePath, content },
    signal: new AbortController().signal,
    agent: { id: sessionKey, session: { id: sessionKey, header: { cwd } } },
  } as unknown as ToolExecution;
}

function toolResult(value: unknown): ToolExecutionResult {
  return {
    isError: false,
    value,
    content: [{ type: "text", text: "raw" }],
  } as unknown as ToolExecutionResult;
}

function envelope(path: string, body: string): string {
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${body}\n</content>`;
}

function nativePage(path: string, rows: readonly string[], footer: string): string {
  const body = rows.length > 0 ? `${rows.join("\n")}\n\n${footer}` : footer;
  return envelope(path, body);
}

function numberedRows(from: number, to: number, text: string): string[] {
  const rows: string[] = [];
  for (let line = from; line <= to; line += 1) rows.push(`${line}: ${text}`);
  return rows;
}

const HASH_ROW = new RegExp(`^[A-Za-z0-9]{${HASH_LEN}}│`, "u");

function anchorRows(text: string): string[] {
  return text.split("\n").filter((line) => HASH_ROW.test(line));
}

interface StoreState {
  readonly leases: unknown[];
  readonly served: unknown[];
  readonly epoch: string | undefined;
  readonly sessionRows: unknown[];
  readonly snapshot: string[] | undefined;
  readonly rawSnapshot: string[] | undefined;
  readonly counts: {
    readonly fileSnapshots: number;
    readonly servedLeases: number;
    readonly served: number;
    readonly servedSessionMeta: number;
  };
}

async function readState(
  sessionKey: string,
  absolutePath: string,
  normalized: string,
  raw: string,
): Promise<StoreState> {
  const store = await loadHashStore();
  const handle = createSessionHandle(sessionKey, absolutePath);
  const count = (sql: string): number => {
    try {
      return (store.db.prepare(sql).all(absolutePath) as unknown[]).length;
    } catch {
      return 0;
    }
  };
  return {
    leases: loadLeases(store, sessionKey, absolutePath),
    served: getServed(store, sessionKey, absolutePath),
    epoch: await handle.loadEpochId(),
    sessionRows: await handle.load(),
    snapshot: getSnapshot(store, absolutePath, normalized),
    rawSnapshot: getSnapshot(store, absolutePath, raw),
    counts: {
      fileSnapshots: count("SELECT 1 FROM file_snapshots WHERE path = ?"),
      servedLeases: count("SELECT 1 FROM served_leases WHERE file_path = ?"),
      served: count("SELECT 1 FROM served WHERE path = ?"),
      servedSessionMeta: count("SELECT 1 FROM served_session_meta WHERE file_path = ?"),
    },
  };
}

const EMPTY_STATE: StoreState = {
  leases: [],
  served: [],
  epoch: undefined,
  sessionRows: [],
  snapshot: undefined,
  rawSnapshot: undefined,
  counts: { fileSnapshots: 0, servedLeases: 0, served: 0, servedSessionMeta: 0 },
};

async function expectNoNativeState(
  sessionKey: string,
  absolutePath: string,
  normalized: string,
  raw: string,
): Promise<void> {
  expect(await readState(sessionKey, absolutePath, normalized, raw)).toEqual(EMPTY_STATE);
}

interface ReadPage {
  offset: number;
  totalLines: number;
  shownRange?: { startLine: number; endLine: number };
  nextOffset?: number;
  truncatedBy?: "bytes" | "lines";
  complete: boolean;
}

interface ReadValue {
  text: string;
  warning?: string;
  page?: ReadPage;
  presentation?: {
    path: string;
    offset: number;
    lines: { number: number; text: string }[];
    totalLines: number;
  };
}

describe("read tool — native pages over the real tool", () => {
  it("renders a whole-file read byte-for-byte and records no anchor state", async () => {
    const dir = await tempDir("dsh-native-whole-");
    await writeFile(join(dir, "sample.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const { deps, published, intents, metrics } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "sample.txt"));

    const value = (await tool.execute({ path: "sample.txt" }, exec)) as ReadValue;

    expect(value.text).toBe(
      nativePage(
        absolutePath,
        ["1: alpha", "2: beta", "3: gamma"],
        "(End of file - total 3 lines)",
      ),
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 3,
      shownRange: { startLine: 1, endLine: 3 },
      complete: true,
    });
    expect(value.presentation).toEqual({
      path: "sample.txt",
      offset: 1,
      lines: [
        { number: 1, text: "alpha" },
        { number: 2, text: "beta" },
        { number: 3, text: "gamma" },
      ],
      totalLines: 3,
    });
    expect(anchorRows(value.text)).toEqual([]);
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(absolutePath);
    expect(published[0]?.exec).toBe(exec);
    expect(published[0]?.options).toEqual({ signal: exec.signal });
    expect(intents).toEqual([]);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({ tool: "read", ok: true, servedLines: 0 });
    await expectNoNativeState(
      sessionKey,
      absolutePath,
      "alpha\nbeta\ngamma\n",
      "alpha\nbeta\ngamma\n",
    );
  });

  it("renders an offset/limit window byte-for-byte with its continuation footer", async () => {
    const dir = await tempDir("dsh-native-window-");
    await writeFile(join(dir, "five.txt"), "one\ntwo\nthree\nfour\nfive\n", "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "five.txt"));

    const value = (await tool.execute(
      { path: "five.txt", offset: 2, limit: 2 },
      exec,
    )) as ReadValue;

    expect(value.text).toBe(
      nativePage(
        absolutePath,
        ["2: two", "3: three"],
        "(Showing lines 2-3 of 5. Use offset=4 to continue.)",
      ),
    );
    expect(value.page).toEqual({
      offset: 2,
      totalLines: 5,
      shownRange: { startLine: 2, endLine: 3 },
      nextOffset: 4,
      complete: true,
    });
    expect(value.presentation?.lines).toEqual([
      { number: 2, text: "two" },
      { number: 3, text: "three" },
    ]);
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(absolutePath);
    await expectNoNativeState(
      sessionKey,
      absolutePath,
      "one\ntwo\nthree\nfour\nfive\n",
      "one\ntwo\nthree\nfour\nfive\n",
    );
  });

  it("caps a byte-overflow page at 506 lines byte-for-byte", async () => {
    const dir = await tempDir("dsh-native-bytes-");
    const line = "0123456789".repeat(10);
    await writeFile(join(dir, "big.txt"), `${line}\n`.repeat(1_000), "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "big.txt"));

    const value = (await tool.execute({ path: "big.txt" }, exec)) as ReadValue;

    expect(value.text).toBe(
      nativePage(
        absolutePath,
        numberedRows(1, 506, line),
        "(Output capped. Showing lines 1-506. Use offset=507 to continue.)",
      ),
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 1_000,
      shownRange: { startLine: 1, endLine: 506 },
      nextOffset: 507,
      truncatedBy: "bytes",
      complete: false,
    });
    expect(value.presentation?.lines).toHaveLength(400);
    expect(value.presentation?.lines[0]).toEqual({ number: 1, text: line });
    expect(value.presentation?.lines[399]).toEqual({ number: 400, text: line });
    expect(published).toHaveLength(1);
    await expectNoNativeState(
      sessionKey,
      absolutePath,
      `${line}\n`.repeat(1_000),
      `${line}\n`.repeat(1_000),
    );
  });

  it("caps a whole-file line-overflow page at 2000 lines byte-for-byte", async () => {
    const dir = await tempDir("dsh-native-lines-");
    const text = "row\n".repeat(2_500);
    await writeFile(join(dir, "many.txt"), text, "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "many.txt"));

    const value = (await tool.execute({ path: "many.txt" }, exec)) as ReadValue;

    expect(value.text).toBe(
      nativePage(
        absolutePath,
        numberedRows(1, 2_000, "row"),
        "(Showing lines 1-2000 of 2500. Use offset=2001 to continue.)",
      ),
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2_500,
      shownRange: { startLine: 1, endLine: 2_000 },
      nextOffset: 2_001,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.presentation?.lines).toHaveLength(400);
    expect(value.presentation?.lines[0]).toEqual({ number: 1, text: "row" });
    expect(value.presentation?.lines[399]).toEqual({ number: 400, text: "row" });
    expect(published).toHaveLength(1);
    await expectNoNativeState(sessionKey, absolutePath, text, text);
  });

  it("renders an empty file as a zero-line native page", async () => {
    const dir = await tempDir("dsh-native-empty-");
    await writeFile(join(dir, "empty.txt"), "", "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "empty.txt"));

    const value = (await tool.execute({ path: "empty.txt" }, exec)) as ReadValue;

    expect(value.text).toBe(envelope(absolutePath, "(End of file - total 0 lines)"));
    expect(value.page).toEqual({ offset: 1, totalLines: 0, complete: true });
    expect(value.presentation).toEqual({
      path: "empty.txt",
      offset: 1,
      lines: [],
      totalLines: 0,
    });
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(absolutePath);
    await expectNoNativeState(sessionKey, absolutePath, "", "");
  });

  it("normalizes BOM and CRLF and truncates an over-long line before rendering", async () => {
    const dir = await tempDir("dsh-native-normalize-");
    await writeFile(join(dir, "crlf.txt"), "\uFEFFalpha\r\nbeta\r\n", "utf-8");
    const longLine = "x".repeat(2_500);
    await writeFile(join(dir, "long.txt"), `${longLine}\n`, "utf-8");
    const { deps } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });

    const crlfExec = makeExec(dir);
    const crlfPath = await resolveTarget(join(dir, "crlf.txt"));
    const crlf = (await tool.execute({ path: "crlf.txt" }, crlfExec.exec)) as ReadValue;
    expect(crlf.text).toBe(
      nativePage(crlfPath, ["1: alpha", "2: beta"], "(End of file - total 2 lines)"),
    );
    await expectNoNativeState(
      crlfExec.sessionKey,
      crlfPath,
      "alpha\nbeta\n",
      "\uFEFFalpha\r\nbeta\r\n",
    );

    const longExec = makeExec(dir);
    const longPath = await resolveTarget(join(dir, "long.txt"));
    const long = (await tool.execute({ path: "long.txt" }, longExec.exec)) as ReadValue;
    expect(long.text).toBe(
      nativePage(
        longPath,
        [`1: ${"x".repeat(2_000)}... (line truncated to 2000 chars)`],
        "(End of file - total 1 lines)",
      ),
    );
    expect(long.page).toEqual({
      offset: 1,
      totalLines: 1,
      shownRange: { startLine: 1, endLine: 1 },
      complete: true,
    });
    await expectNoNativeState(longExec.sessionKey, longPath, `${longLine}\n`, `${longLine}\n`);
  });

  it("refuses a non-UTF-8 target and publishes only the absent observation for a missing file", async () => {
    const dir = await tempDir("dsh-native-refusals-");
    await writeFile(join(dir, "gbk.txt"), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]));
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec } = makeExec(dir);

    await expect(tool.execute({ path: "gbk.txt" }, exec)).rejects.toThrow(/E_UNSUPPORTED_FILE/u);
    expect(published).toEqual([]);

    await expect(tool.execute({ path: "missing.txt" }, exec)).rejects.toThrow(/E_NOT_FOUND/u);
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(join(dir, "missing.txt"));
    expect(published[0]?.exec).toBe(exec);
    expect(published[0]?.options).toEqual({ signal: exec.signal });
  });

  it("keeps verbatim byte-identical to the anchored format and writes no served state", async () => {
    const dir = await tempDir("dsh-native-verbatim-");
    await writeFile(join(dir, "plain.txt"), "alpha\nbeta\n", "utf-8");
    const { deps, published } = spy();
    const nativeTool = buildReadTool(deps, { outputFormat: "native" });
    const anchoredTool = buildReadTool(deps);
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "plain.txt"));

    const native = (await nativeTool.execute(
      { path: "plain.txt", mode: "verbatim" },
      exec,
    )) as ReadValue;
    const anchored = (await anchoredTool.execute(
      { path: "plain.txt", mode: "verbatim" },
      exec,
    )) as ReadValue;

    expect(native.text).toBe("alpha\nbeta");
    expect(native.text).toBe(anchored.text);
    expect(native.page).toEqual(anchored.page);
    expect(native.page).toEqual({
      offset: 1,
      totalLines: 2,
      shownRange: { startLine: 1, endLine: 2 },
      complete: true,
    });
    expect(native.presentation).toEqual(anchored.presentation);
    expect(anchorRows(native.text)).toEqual([]);
    expect(published).toHaveLength(2);
    expect(published.every((call) => call.path === absolutePath)).toBe(true);
    await expectNoNativeState(sessionKey, absolutePath, "alpha\nbeta\n", "alpha\nbeta\n");
  });

  it("keeps verbatim page caps unchanged from the anchored format", async () => {
    const dir = await tempDir("dsh-native-verbatim-cap-");
    const text = "row\n".repeat(2_500);
    await writeFile(join(dir, "many.txt"), text, "utf-8");
    const { deps } = spy();
    const nativeTool = buildReadTool(deps, { outputFormat: "native" });
    const anchoredTool = buildReadTool(deps);
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "many.txt"));

    const native = (await nativeTool.execute(
      { path: "many.txt", mode: "verbatim" },
      exec,
    )) as ReadValue;
    const anchored = (await anchoredTool.execute(
      { path: "many.txt", mode: "verbatim" },
      exec,
    )) as ReadValue;

    // WHY: verbatim keeps its pre-existing AUTO_READ_MAX page cap in both formats; this pins
    // the actual behavior the prompts must describe.
    expect(native.text).toBe(anchored.text);
    expect(native.page).toEqual({
      offset: 1,
      totalLines: 2_500,
      shownRange: { startLine: 1, endLine: 2_000 },
      nextOffset: 2_001,
      truncatedBy: "lines",
      complete: false,
    });
    expect(native.text.split("\n").filter((line) => line === "row")).toHaveLength(2_000);
    expect(native.text).toContain(
      "[Read page incomplete: showed lines 1-2000 of 2500 (stopped at 2000 lines); continue with offset=2001.]",
    );
    await expectNoNativeState(sessionKey, absolutePath, text, text);
  });
});

describe("read tool — folded fallback in native format", () => {
  const NOTE =
    "[Folded view unavailable: the output format is native (no anchors). Showing the native read page instead.]";

  it("falls a folded read open to the native page with one note and no page metadata", async () => {
    const dir = await tempDir("dsh-native-folded-");
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\n", "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "small.txt"));

    const value = (await tool.execute({ path: "small.txt", mode: "folded" }, exec)) as ReadValue;

    expect(value.text).toBe(
      `${NOTE}\n\n${nativePage(absolutePath, ["1: alpha", "2: beta"], "(End of file - total 2 lines)")}`,
    );
    expect("page" in value).toBe(false);
    expect(value.presentation).toEqual({
      path: "small.txt",
      offset: 1,
      lines: [
        { number: 1, text: "alpha" },
        { number: 2, text: "beta" },
      ],
      totalLines: 2,
    });
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(absolutePath);
    await expectNoNativeState(sessionKey, absolutePath, "alpha\nbeta\n", "alpha\nbeta\n");
  });

  it("falls an empty folded file open to the zero-line native page", async () => {
    const dir = await tempDir("dsh-native-folded-empty-");
    await writeFile(join(dir, "empty.txt"), "", "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "empty.txt"));

    const value = (await tool.execute({ path: "empty.txt", mode: "folded" }, exec)) as ReadValue;

    expect(value.text).toBe(
      `${NOTE}\n\n${envelope(absolutePath, "(End of file - total 0 lines)")}`,
    );
    expect("page" in value).toBe(false);
    expect(value.presentation).toEqual({ path: "empty.txt", offset: 1, lines: [], totalLines: 0 });
    expect(published).toHaveLength(1);
    await expectNoNativeState(sessionKey, absolutePath, "", "");
  });

  it("still admits folded under its normal rules before falling back", async () => {
    const dir = await tempDir("dsh-native-folded-admission-");
    await writeFile(join(dir, "small.txt"), "alpha\nbeta\n", "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec } = makeExec(dir);

    await expect(
      tool.execute({ path: "small.txt", mode: "folded", offset: 1 }, exec),
    ).rejects.toThrow(/E_BAD_PAYLOAD/u);
    await expect(
      tool.execute({ path: "small.txt", mode: "folded", windows: [{ offset: 1, limit: 1 }] }, exec),
    ).rejects.toThrow(/E_BAD_PAYLOAD/u);
    await expect(
      tool.execute({ path: "small.txt", mode: "folded", foldDepth: 4 }, exec),
    ).rejects.toThrow(/E_BAD_PAYLOAD/u);
    await expect(tool.execute({ path: "small.txt", foldDepth: 1 }, exec)).rejects.toThrow(
      /E_BAD_PAYLOAD/u,
    );
    expect(published).toEqual([]);
  });
});

describe("read tool — multi-window shared budget in native format", () => {
  it("shares the line budget across windows and renders each as its own native page", async () => {
    const dir = await tempDir("dsh-native-multi-line-");
    const text = "row\n".repeat(2_500);
    await writeFile(join(dir, "many.txt"), text, "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "many.txt"));

    const value = (await tool.execute(
      {
        path: "many.txt",
        windows: [
          { offset: 1, limit: 1_500 },
          { offset: 1_501, limit: 1_000 },
        ],
      },
      exec,
    )) as ReadValue;

    expect(value.text).toBe(
      [
        nativePage(
          absolutePath,
          numberedRows(1, 1_500, "row"),
          "(Showing lines 1-1500 of 2500. Use offset=1501 to continue.)",
        ),
        nativePage(
          absolutePath,
          numberedRows(1_501, 2_000, "row"),
          "(Showing lines 1501-2000 of 2500. Use offset=2001 to continue.)",
        ),
      ].join("\n\n"),
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2_500,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.page?.shownRange).toBeUndefined();
    expect(value.page?.nextOffset).toBeUndefined();
    expect(value.presentation?.lines).toHaveLength(400);
    expect(value.presentation?.lines[0]).toEqual({ number: 1, text: "row" });
    expect(value.presentation?.lines[399]).toEqual({ number: 400, text: "row" });
    expect(published).toHaveLength(1);
    await expectNoNativeState(sessionKey, absolutePath, text, text);
  });

  it("renders the budget-exhausted marker for a window past the shared budget", async () => {
    const dir = await tempDir("dsh-native-multi-exhausted-");
    const text = "row\n".repeat(2_500);
    await writeFile(join(dir, "many.txt"), text, "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "many.txt"));

    const value = (await tool.execute(
      {
        path: "many.txt",
        windows: [
          { offset: 1, limit: 2_000 },
          { offset: 2_001, limit: 10 },
        ],
      },
      exec,
    )) as ReadValue;

    expect(value.text).toBe(
      [
        nativePage(
          absolutePath,
          numberedRows(1, 2_000, "row"),
          "(Showing lines 1-2000 of 2500. Use offset=2001 to continue.)",
        ),
        envelope(
          absolutePath,
          "[Read budget exhausted; this window is not shown. Re-read it on its own.]",
        ),
      ].join("\n\n"),
    );
    expect(value.page).toEqual({
      offset: 1,
      totalLines: 2_500,
      truncatedBy: "lines",
      complete: false,
    });
    expect(value.page?.shownRange).toBeUndefined();
    expect(value.page?.nextOffset).toBeUndefined();
    expect(value.presentation?.lines).toHaveLength(400);
    expect(published).toHaveLength(1);
    await expectNoNativeState(sessionKey, absolutePath, text, text);
  });

  it("renders an out-of-range window and a window extending past EOF with shared page metadata", async () => {
    const dir = await tempDir("dsh-native-multi-eof-");
    const text = "row\n".repeat(2_500);
    await writeFile(join(dir, "many.txt"), text, "utf-8");
    const { deps, published } = spy();
    const tool = buildReadTool(deps, { outputFormat: "native" });
    const absolutePath = await resolveTarget(join(dir, "many.txt"));

    const tailExec = makeExec(dir);
    const tail = (await tool.execute(
      { path: "many.txt", windows: [{ offset: 2_490, limit: 100 }] },
      tailExec.exec,
    )) as ReadValue;
    expect(tail.text).toBe(
      nativePage(
        absolutePath,
        numberedRows(2_490, 2_500, "row"),
        "(End of file - total 2500 lines)",
      ),
    );
    expect(tail.page).toEqual({
      offset: 2_490,
      totalLines: 2_500,
      shownRange: { startLine: 2_490, endLine: 2_500 },
      complete: true,
    });
    expect(tail.presentation?.lines).toHaveLength(11);
    await expectNoNativeState(tailExec.sessionKey, absolutePath, text, text);

    const outExec = makeExec(dir);
    const outOfRange = (await tool.execute(
      { path: "many.txt", windows: [{ offset: 2_501, limit: 5 }] },
      outExec.exec,
    )) as ReadValue;
    expect(outOfRange.text).toBe(
      "Offset 2501 is beyond end of file (2500 lines total). Use offset=1 to read from the start, or offset=2500 to read the last line.",
    );
    expect(outOfRange.page).toEqual({ offset: 2_501, totalLines: 2_500, complete: true });
    expect(outOfRange.page?.shownRange).toBeUndefined();
    expect(outOfRange.page?.nextOffset).toBeUndefined();
    expect(outOfRange.page?.truncatedBy).toBeUndefined();
    expect("presentation" in outOfRange).toBe(false);
    await expectNoNativeState(outExec.sessionKey, absolutePath, text, text);
    expect(published).toHaveLength(2);
  });

  it("resolves around_anchor windows from previously served anchors without creating leases", async () => {
    const dir = await tempDir("dsh-native-around-");
    const text = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
    await writeFile(join(dir, "twelve.txt"), text, "utf-8");
    const { deps, published } = spy();
    const anchoredTool = buildReadTool(deps);
    const nativeTool = buildReadTool(deps, { outputFormat: "native" });
    const { exec, sessionKey } = makeExec(dir);
    const absolutePath = await resolveTarget(join(dir, "twelve.txt"));

    const served = (await anchoredTool.execute({ path: "twelve.txt" }, exec)) as ReadValue;
    const anchor = anchorRows(served.text)[2]!.slice(0, HASH_LEN);
    const before = await readState(sessionKey, absolutePath, text, text);
    expect(before.leases.length).toBeGreaterThan(0);
    expect(before.snapshot).toBeDefined();
    expect(published).toHaveLength(1);

    const native = (await nativeTool.execute(
      { path: "twelve.txt", windows: [{ around_anchor: anchor, radius: 1 }] },
      exec,
    )) as ReadValue;

    expect(native.text).toBe(
      nativePage(
        absolutePath,
        ["2: line 2", "3: line 3", "4: line 4"],
        "(Showing lines 2-4 of 12. Use offset=5 to continue.)",
      ),
    );
    expect(native.page).toEqual({
      offset: 2,
      totalLines: 12,
      shownRange: { startLine: 2, endLine: 4 },
      nextOffset: 5,
      complete: true,
    });
    expect(published).toHaveLength(2);
    expect(await readState(sessionKey, absolutePath, text, text)).toEqual(before);

    const unknown = "z".repeat(HASH_LEN);
    const omitted = (await nativeTool.execute(
      { path: "twelve.txt", windows: [{ around_anchor: unknown, radius: 1 }] },
      exec,
    )) as ReadValue;
    expect(omitted.text).toBe(`[Window warning: Anchor '${unknown}' not found; window omitted]`);
    expect("page" in omitted).toBe(false);
    expect("presentation" in omitted).toBe(false);
    expect(published).toHaveLength(2);
    expect(await readState(sessionKey, absolutePath, text, text)).toEqual(before);
  });
});

describe("host wiring — resolveSwitches", () => {
  it("defaults outputFormat to anchored and resolves volatile and invalid values", () => {
    expect(resolveSwitches({})).toEqual({
      read: true,
      applyPatch: true,
      edit: false,
      rg: true,
      rgPath: "",
      writeAutoRead: false,
      tools: true,
      msysAdapter: true,
      bashProxy: DEFAULT_BASH_PROXY,
      outputFormat: "anchored",
    });
    expect(resolveSwitches({ outputFormat: "native" }).outputFormat).toBe("native");
    expect(resolveSwitches({ outputFormat: { get: () => "native" } as never }).outputFormat).toBe(
      "native",
    );
    expect(resolveSwitches({ outputFormat: "bogus" as never }).outputFormat).toBe("anchored");
    expect(resolveSwitches({ outputFormat: { get: () => 7 } as never }).outputFormat).toBe(
      "anchored",
    );
    expect(
      resolveSwitches({
        outputFormat: {
          get: () => {
            throw new Error("volatile read failed");
          },
        } as never,
      }).outputFormat,
    ).toBe("anchored");
    const flipped = resolveSwitches({ read: false, outputFormat: "native" });
    expect(flipped.read).toBe(false);
    expect(flipped.outputFormat).toBe("native");

    expect(DEFAULT_OUTPUT_FORMAT).toBe("anchored");
    expect(OUTPUT_FORMATS).toEqual(["anchored", "native"]);
    expect(outputFormatValue(undefined)).toBe("anchored");
    expect(outputFormatValue({ get: () => "native" })).toBe("native");
  });
});

describe("host wiring — rg tool in native format", () => {
  function renderRg(tool: ReturnType<typeof buildRgTool>, value: unknown): string {
    const blocks = tool.output.render({ pattern: "x" }, value as never) as Array<{
      text?: unknown;
    }>;
    return String(blocks[0]?.text ?? "");
  }

  it("ignores hashes in rgText for native output", () => {
    const anchored = buildRgTool();
    const native = buildRgTool({ outputFormat: "native" });

    const matches = [
      { path: "a.ts", lineNumber: 3, line: "alpha", hash: "abc" },
      { path: "a.ts", lineNumber: 9, line: "gamma", hash: "xyz" },
      { path: "b.ts", lineNumber: 1, line: "beta", hash: "Q1z" },
    ];
    const withHash = renderRg(native, { matches });
    expect(withHash).toBe(formatRgText(matches));
    expect(withHash).toBe(
      "Found 3 matches\n\na.ts\nLine 3: alpha\nLine 9: gamma\n\nb.ts\nLine 1: beta",
    );
    expect(withHash).not.toContain("│");
    const withoutHash = renderRg(native, {
      matches: matches.map(({ hash: _hash, ...rest }) => rest),
    });
    expect(withoutHash).toBe(withHash);

    expect(renderRg(anchored, { matches })).toBe(
      "[Bash search (anchors)]\n[a.ts (2 matches)]\nabc│alpha\nxyz│gamma\n[b.ts (1 match)]\nQ1z│beta",
    );
    expect(renderRg(native, { matches: [], note: "rg stopped" })).toBe("rg stopped");
    expect(renderRg(native, { matches: [] })).toBe("No matches found");
  });

  it("runs a native search whose value carries no hash", async () => {
    const dir = await tempDir("dsh-native-rg-");
    const record = JSON.stringify({
      type: "match",
      data: {
        path: { text: "./a.ts" },
        lines: { text: "alpha\n" },
        line_number: 3,
        absolute_offset: 0,
        submatches: [],
      },
    });
    const tool = buildRgTool({
      outputFormat: "native",
      resolveRg: () => ({
        ok: true,
        invocation: { command: "rg", prefixArgs: [], source: "rg" },
      }),
      run: async () => ({
        code: 0,
        stdout: record,
        stderr: "",
        timedOut: false,
        overflow: false,
      }),
    });
    const { exec } = makeExec(dir, "rg");

    const value = (await tool.execute({ pattern: "alpha" }, exec)) as {
      matches: { path: string; lineNumber: number; line: string; hash?: string }[];
    };

    expect(value).toEqual({ matches: [{ path: "a.ts", lineNumber: 3, line: "alpha" }] });
    expect("hash" in value.matches[0]!).toBe(false);
    expect(renderRg(tool, value)).toBe("Found 1 match\n\na.ts\nLine 3: alpha");
  });
});

describe("host wiring — shell hook native pass-through", () => {
  it("passes pwsh, bash, grep and rg results through untouched with no side effects", async () => {
    const dir = await tempDir("dsh-native-shell-");
    await writeFile(join(dir, "sample.ts"), "aaa\nbbb\nccc\n", "utf-8");
    const { deps, published, intents, metrics } = spy();
    const warnings: string[] = [];
    const nativeDeps = defaultShellHookDeps(deps, (message) => warnings.push(message), {
      outputFormat: "native",
    });
    expect(nativeDeps.outputFormat).toBe("native");
    expect(defaultShellHookDeps(deps, () => {}).outputFormat).toBeUndefined();
    const hooks = createShellHooks(nativeDeps);
    const next: PostToolDecision = { kind: "accept" };
    const sentinel: PostToolDecision = {
      kind: "accept",
      content: [{ type: "text", text: "grep-sentinel" }],
    };

    const pwsh = shellExec(dir, "pwsh", "Get-Content sample.ts");
    const pwshValue = {
      foreground: {
        stdout: { text: "aaa\r\nbbb\r\nccc\r\n", truncated: false },
        stderr: { text: "", truncated: false },
        exitCode: 0,
      },
    };
    const pwshDecision = await hooks.postExecute(
      pwsh.exec,
      toolResult(pwshValue),
      async () => next,
    );
    expect(pwshDecision).toBe(next);
    expect(pwshValue.foreground.stdout.text).toBe("aaa\r\nbbb\r\nccc\r\n");

    const bash = shellExec(dir, "bash", "cat sample.ts");
    const bashValue = {
      kind: "foreground",
      exitCode: 0,
      stdout: { text: "aaa\nbbb\nccc\n", truncated: false },
      stderr: { text: "", truncated: false },
    };
    const bashDecision = await hooks.postExecute(
      bash.exec,
      toolResult(bashValue),
      async () => next,
    );
    expect(bashDecision).toBe(next);
    expect(bashValue.stdout.text).toBe("aaa\nbbb\nccc\n");

    const grep = shellExec(dir, "grep", "grep aaa sample.ts");
    const grepValue = {
      matches: [
        { path: "sample.ts", lineNumber: 1, line: "aaa" },
        { path: "sample.ts", lineNumber: 2, line: "bbb" },
      ],
    };
    const grepDecision = await hooks.postExecute(
      grep.exec,
      toolResult(grepValue),
      async () => sentinel,
    );
    expect(grepDecision).toBe(sentinel);

    const rg = shellExec(dir, "rg", "rg aaa sample.ts");
    const rgValue = { matches: [{ path: "sample.ts", lineNumber: 1, line: "aaa" }] };
    const rgDecision = await hooks.postExecute(rg.exec, toolResult(rgValue), async () => next);
    expect(rgDecision).toBe(next);
    expect(rgValue.matches).toEqual([{ path: "sample.ts", lineNumber: 1, line: "aaa" }]);
    expect(rgValue.matches.every((match) => !("hash" in match))).toBe(true);

    const store = await loadHashStore();
    const absolutePath = await resolveTarget(join(dir, "sample.ts"));
    for (const sessionKey of [pwsh.sessionKey, bash.sessionKey, grep.sessionKey, rg.sessionKey]) {
      expect(loadLeases(store, sessionKey, absolutePath)).toEqual([]);
    }
    expect(published).toEqual([]);
    expect(intents).toEqual([]);
    expect(metrics).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("wires the native option through registerShellHook", async () => {
    const dir = await tempDir("dsh-native-shell-wire-");
    await writeFile(join(dir, "sample.ts"), "aaa\nbbb\nccc\n", "utf-8");
    const { deps, published, intents, metrics } = spy();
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
      exec: ToolExecution,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;
    const next: PostToolDecision = { kind: "accept" };
    const pwsh = shellExec(dir, "pwsh", "Get-Content sample.ts");
    const value = {
      foreground: {
        stdout: { text: "aaa\r\nbbb\r\nccc\r\n", truncated: false },
        stderr: { text: "", truncated: false },
        exitCode: 0,
      },
    };

    const decision = await handler(pwsh.exec, toolResult(value), async () => next);

    expect(decision).toBe(next);
    expect(value.foreground.stdout.text).toBe("aaa\r\nbbb\r\nccc\r\n");
    expect(published).toEqual([]);
    expect(intents).toEqual([]);
    expect(metrics).toEqual([]);
    dispose();
    expect(handlers.size).toBe(0);
  });
});

describe("host wiring — write hook native auto-read", () => {
  it("appends the native auto-read page and records no lease, snapshot or epoch", async () => {
    const dir = await tempDir("dsh-native-write-");
    const path = join(dir, "notes.txt");
    const raw = "alpha\r\nbeta\r\n";
    await writeFile(path, raw, "utf-8");
    const resolved = await resolveTarget(path);
    const sessionKey = "native-write-session";
    const { observations, published, intents } = spy();
    const warnings: string[] = [];
    const writeDeps = defaultWriteHookDeps((message) => warnings.push(message), io, observations, {
      autoReadEnabled: true,
      outputFormat: "native",
    });
    expect(writeDeps.outputFormat).toBe("native");
    expect(defaultWriteHookDeps(() => {}, io).outputFormat).toBe("anchored");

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
    const dispose = registerWriteHook(rootCtx, agentCtx, io, observations, {
      autoReadEnabled: true,
      outputFormat: "native",
    });
    const post = handlers.get("tools/post-execute") as (
      exec: ToolExecution,
      result: Readonly<ToolExecutionResult>,
      next: () => Promise<PostToolDecision>,
    ) => Promise<PostToolDecision>;
    const exec = writeExec(dir, path, raw, sessionKey);
    const next: PostToolDecision = {
      kind: "accept",
      content: [{ type: "text", text: "written" }],
    };

    const decision = await post(exec, toolResult(null), async () => next);

    expect(decision.kind).toBe("accept");
    if (decision.kind !== "accept") throw new Error("expected accept");
    expect(decision.content).toEqual([
      { type: "text", text: "written" },
      {
        type: "text",
        text: `\n\n${NATIVE_AUTO_READ_HEADING}\n${nativePage(
          resolved,
          ["1: alpha", "2: beta"],
          "(End of file - total 2 lines)",
        )}`,
      },
    ]);
    expect(NATIVE_AUTO_READ_HEADING).toBe("--- Auto-read (native format) ---");
    expect(NATIVE_AUTO_READ_HEADING).not.toBe(AUTO_READ_HEADING);
    expect(published).toHaveLength(1);
    expect(published[0]?.path).toBe(resolved);
    expect(published[0]?.exec).toBe(exec);
    expect(published[0]?.options).toMatchObject({ fresh: true });
    expect(published[0]?.options?.signal).toBe(exec.signal);
    expect(intents).toEqual([]);
    expect(warnings).toEqual([]);
    await expectNoNativeState(sessionKey, resolved, "alpha\nbeta\n", raw);
    dispose();
    expect(handlers.size).toBe(0);
  });

  it("returns the write result untouched when auto-read is off in native format", async () => {
    const dir = await tempDir("dsh-native-write-off-");
    const path = join(dir, "notes.txt");
    const raw = "alpha\n";
    await writeFile(path, raw, "utf-8");
    const sessionKey = "native-write-off-session";
    const { deps, published, intents } = spy();
    const warnings: string[] = [];
    const hooks = createWriteHooks(
      defaultWriteHookDeps((message) => warnings.push(message), io, deps.observations, {
        outputFormat: "native",
      }),
    );
    const next: PostToolDecision = {
      kind: "accept",
      content: [{ type: "text", text: "written" }],
    };

    const decision = await hooks.postExecute(
      writeExec(dir, path, raw, sessionKey),
      toolResult(null),
      async () => next,
    );

    expect(decision).toBe(next);
    expect(published).toEqual([]);
    expect(intents).toEqual([]);
    expect(warnings).toEqual([]);
    await expectNoNativeState(sessionKey, await resolveTarget(path), raw, raw);
  });

  it("keeps the pre-execute served hash-echo guard active in native format", async () => {
    const dir = await tempDir("dsh-native-write-guard-");
    const path = join(dir, "echo.txt");
    const text = "hello world\nsecond line\n";
    await writeFile(path, text, "utf-8");
    const { deps } = spy();
    const anchoredTool = buildReadTool(deps);
    const { exec, sessionKey } = makeExec(dir);
    const served = (await anchoredTool.execute({ path: "echo.txt" }, exec)) as ReadValue;
    const anchor = anchorRows(served.text)[0]!.slice(0, HASH_LEN);
    const warnings: string[] = [];
    const hooks = createWriteHooks(
      defaultWriteHookDeps((message) => warnings.push(message), io, deps.observations, {
        autoReadEnabled: true,
        outputFormat: "native",
      }),
    );
    let nextCalls = 0;
    const allow = async (): Promise<PreToolDecision> => {
      nextCalls += 1;
      return { kind: "allow" };
    };

    const echo = await hooks.preExecute(
      writeExec(dir, path, `${anchor}│hello world\nsecond line\n`, sessionKey),
      allow,
    );
    expect(echo.kind).toBe("deny");
    if (echo.kind !== "deny") throw new Error("expected deny");
    expect(echo.reason).toContain("[E_SUSPICIOUS_TEXT]");
    expect(echo.reason).toContain(anchor);
    expect(nextCalls).toBe(0);

    const plain = await hooks.preExecute(
      writeExec(dir, path, "plain content\n", sessionKey),
      allow,
    );
    expect(plain.kind).toBe("allow");
    expect(nextCalls).toBe(1);
    expect(warnings).toEqual([]);
  });
});

it("omits presentation when every window of an empty file is out of range", async () => {
  const dir = await tempDir("dsh-native-empty-windows-");
  await writeFile(join(dir, "empty.txt"), "", "utf-8");
  const { deps, published } = spy();
  const tool = buildReadTool(deps, { outputFormat: "native" });
  const absolutePath = await resolveTarget(join(dir, "empty.txt"));

  const outExec = makeExec(dir);
  const allOut = (await tool.execute(
    {
      path: "empty.txt",
      windows: [
        { offset: 2, limit: 5 },
        { offset: 3, limit: 5 },
      ],
    },
    outExec.exec,
  )) as ReadValue;
  expect(allOut.text).toBe(
    [
      "Offset 2 is beyond end of file (0 lines total). The file is empty. Use edit to insert content.",
      "Offset 3 is beyond end of file (0 lines total). The file is empty. Use edit to insert content.",
    ].join("\n\n"),
  );
  expect(allOut.page).toEqual({ offset: 2, totalLines: 0, complete: true });
  expect("presentation" in allOut).toBe(false);
  await expectNoNativeState(outExec.sessionKey, absolutePath, "", "");

  const singleExec = makeExec(dir);
  const singleOut = (await tool.execute(
    { path: "empty.txt", windows: [{ offset: 2, limit: 5 }] },
    singleExec.exec,
  )) as ReadValue;
  expect("presentation" in singleOut).toBe(false);

  const inRangeExec = makeExec(dir);
  const inRange = (await tool.execute(
    {
      path: "empty.txt",
      windows: [
        { offset: 1, limit: 5 },
        { offset: 1, limit: 5 },
      ],
    },
    inRangeExec.exec,
  )) as ReadValue;
  expect(inRange.page).toEqual({ offset: 1, totalLines: 0, complete: true });
  expect(inRange.presentation).toEqual({
    path: "empty.txt",
    offset: 1,
    lines: [],
    totalLines: 0,
  });
  expect(published).toHaveLength(3);
});
