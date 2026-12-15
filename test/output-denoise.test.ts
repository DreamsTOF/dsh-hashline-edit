/**
 * Contract tests for program-level echo denoise and transparent preview reuse.
 * Pure module tests only: no host, no real session. Ported from
 * dsh-compact-batching/test/output-denoise.test.js (node:test + node:assert)
 * to vitest describe/it/expect.
 *
 * @module dsh-hashline-edit/output-denoise.test
 */
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import OutputDenoiseDefault, {
  DEDUP_HINT,
  ECHO_TOOLS,
  EXCERPT_KEEP_BYTES,
  FOLD_MIN_RUN,
  MAX_PUBLISHED_RESULTS,
  MAX_REGISTERED_BYTES,
  MAX_REGISTERED_FORMS,
  MIN_ECHO_BYTES,
  MIN_PREVIEW_BYTES,
  MSYS_BASH_MIN_STDOUT_BYTES,
  OutputDenoise,
  PROGRAM_OUTPUT_BUDGET,
  ProgramOutput,
  eligibleEchoResult,
  eligibleRootOutput,
  excerptText,
  foldRuns,
  msysBashOutputSafe,
  outputDenoiseEnabled,
  scanPublishedPreviews,
  splitRootContent,
  stripOneTrailingNewline,
} from "../dsh/output-denoise.js";

interface Block {
  type: string;
  text: string;
  metadata?: unknown;
  [key: string]: unknown;
}

interface PageValue {
  text: string;
  warning?: string;
  presentation?: unknown;
  [key: string]: unknown;
}

interface Page {
  text: string;
  value: PageValue;
  content: Block[];
}

interface TestEvent {
  type: string;
  data?: Record<string, unknown>;
}

interface TestSession {
  events: TestEvent[];
}

type ApplyExec = Parameters<OutputDenoise["applyPostExecute"]>[0];
type ApplyResult = Parameters<OutputDenoise["applyPostExecute"]>[1];
type ApplyDecision = Parameters<OutputDenoise["applyPostExecute"]>[2];

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

function decisionBlocks(decision: unknown): Block[] {
  const content = (decision as { content?: unknown }).content;
  return Array.isArray(content) ? (content as Block[]) : [];
}

function readPage(path = "src/a.js", count = 60, width = 48): Page {
  const rows = Array.from(
    { length: count },
    (_, i) => `row ${String(i + 1).padStart(3, "0")} ${path} ${"x".repeat(width)}`,
  );
  const text = rows.join("\n") + "\n";
  return {
    text,
    value: {
      text,
      presentation: {
        path,
        offset: 1,
        totalLines: count,
        lines: rows.map((line, i) => ({ number: i + 1, text: line })),
      },
    },
    content: [{ type: "text", text }],
  };
}

function recordRead(
  denoise: OutputDenoise,
  token: symbol,
  page: Page,
  extras: {
    exec?: Record<string, unknown>;
    result?: Record<string, unknown>;
    hooks?: { warn?: (message: string) => void };
  } = {},
): boolean {
  const exec = { name: "read", parent: { token }, agent: {}, ...extras.exec };
  const result = { isError: false, value: page.value, content: page.content, ...extras.result };
  return denoise.recordToolResult(exec as ApplyExec, result as ApplyResult, extras.hooks);
}

interface RunRootOptions {
  token?: unknown;
  logs: string[];
  session?: object;
  exec?: Record<string, unknown>;
  result?: Record<string, unknown>;
  decision?: { kind: string };
  content?: Block[];
  hooks?: { warn?: (message: string) => void };
}

interface RunRootOutput {
  returned: ApplyDecision;
  accepted: { kind: string };
  rootResult: { isError: boolean; value: { logs: string[] }; content: Block[] };
  blocks: Block[];
  text: string;
}

function runRoot(denoise: OutputDenoise, options: RunRootOptions): RunRootOutput {
  const { token, logs, session, exec = {}, result = {}, decision, content, hooks } = options;
  const blocks = content ?? [{ type: "text", text: logs.join("") }];
  const rootResult = { isError: false, value: { logs }, content: blocks, ...result };
  const rootExec = {
    name: "run_code",
    token,
    signal: new AbortController().signal,
    ...(session === undefined ? {} : { agent: { session } }),
    ...exec,
  };
  const accepted = decision ?? { kind: "accept" };
  const resultBefore = structuredClone(rootResult);
  const decisionBefore = structuredClone(accepted);
  const returned = denoise.applyPostExecute(
    rootExec as ApplyExec,
    rootResult as ApplyResult,
    accepted as ApplyDecision,
    hooks,
  );
  expect(rootResult).toEqual(resultBefore);
  expect(accepted).toEqual(decisionBefore);
  return {
    returned,
    accepted,
    rootResult,
    blocks,
    text: decisionBlocks(returned)[0]?.text ?? blocks[0]?.text ?? "",
  };
}

function assertCompressed(
  text: string,
  original: string,
  marker = /\[compact-batching: \d+ bytes omitted; re-read with offset\/limit or inspect selected fields\]/,
): void {
  expect(bytes(text) < bytes(original)).toBe(true);
  expect(text).toMatch(marker);
  expect(text.isWellFormed()).toBe(true);
}

describe("module surface", () => {
  it("exposes the documented constants, helpers and default export", () => {
    expect(ECHO_TOOLS).toEqual([
      "read",
      "rg",
      "edit",
      "write",
      "msys_bash",
      "glob",
      "glob_result",
      "job_output",
    ]);
    expect(PROGRAM_OUTPUT_BUDGET).toBe(12 * 1024);
    expect(EXCERPT_KEEP_BYTES).toBe(1950);
    expect(MIN_ECHO_BYTES).toBe(512);
    expect(MIN_PREVIEW_BYTES).toBe(256);
    expect(MAX_REGISTERED_FORMS).toBe(256);
    expect(MAX_REGISTERED_BYTES).toBe(8 * 1024 * 1024);
    expect(MAX_PUBLISHED_RESULTS).toBe(8);
    expect(MSYS_BASH_MIN_STDOUT_BYTES).toBe(512);
    expect(FOLD_MIN_RUN).toBe(12);
    expect(DEDUP_HINT).toBe(
      "[compact-batching: identical to an earlier preview in this turn. Request the target again to see it.]",
    );
    expect(stripOneTrailingNewline("a\r\n")).toBe("a");
    expect(stripOneTrailingNewline("a\n")).toBe("a");
    expect(stripOneTrailingNewline("a")).toBe("a");
    expect(OutputDenoiseDefault).toBe(OutputDenoise);
  });
});

describe("foldRuns", () => {
  it("folds only verified success and progress runs", () => {
    const pass = Array.from({ length: 40 }, (_, i) => `ok ${i + 1} - example ${i}`);
    const text =
      pass.join("\n") + "\nnot ok 41 - unusual\n# detail\n" + pass.join("\n") + "\n# final 28\n";
    const folded = foldRuns(text);
    expect((folded.match(/\[compact-batching: 38 passing tests omitted\]/g) ?? []).length).toBe(2);
    expect(folded.includes("not ok 41 - unusual")).toBe(true);
    expect(folded.includes("# detail")).toBe(true);
    expect(folded.endsWith("# final 28\n")).toBe(true);
    const mixed = Array.from({ length: 12 }, (_, i) =>
      i % 3 === 0 ? `ok ${i + 1} - a` : i % 3 === 1 ? `PASS case ${i}` : `✓ case ${i}`,
    ).join("\n");
    const mixedOut = foldRuns(mixed);
    expect(mixedOut).toMatch(/\[compact-batching: 10 passing tests omitted\]/);
    expect(mixedOut.startsWith("ok 1 - a") && mixedOut.endsWith("✓ case 11")).toBe(true);
    const progress = Array.from({ length: 12 }, () => "loading step");
    expect(foldRuns(progress.join("\n"))).toBe(
      "loading step\n[compact-batching: 10 repeated lines omitted]\nloading step",
    );
    for (const short of [
      Array.from({ length: 11 }, (_, i) => `ok ${i + 1} - x`).join("\n"),
      Array.from({ length: 15 }, (_, i) => `not ok ${i + 1} - bad`).join("\n"),
      "loading step\n".repeat(6) + "other\n" + "loading step\n".repeat(6),
    ])
      expect(foldRuns(short)).toBe(short);
  });
});

describe("read echo compression", () => {
  it("clips a read raw-text echo and leaves result.value/content/decision untouched", () => {
    const denoise = new OutputDenoise();
    const token = Symbol("program");
    const page = readPage();
    expect(recordRead(denoise, token, page)).toBe(true);
    const { returned, accepted, text } = runRoot(denoise, { token, logs: [page.text + "\n"] });
    expect(returned).not.toBe(accepted);
    expect(returned.kind).toBe("accept");
    expect(Object.hasOwn(returned, "content")).toBe(true);
    expect(Object.hasOwn(returned, "value")).toBe(false);
    assertCompressed(text, page.text);
    const omitted = Number((text.match(/\[compact-batching: (\d+) bytes omitted/) ?? [])[1]);
    expect(omitted).toBe(bytes(page.text) - EXCERPT_KEEP_BYTES);
    expect(text.startsWith(page.text.slice(0, 200))).toBe(true);
    expect(text.endsWith(page.text.slice(-200) + "\n")).toBe(true);
  });

  it("joins a read warning into the rendered echo and recognizes one preview", () => {
    const denoise = new OutputDenoise();
    const token = Symbol("program");
    const page = readPage("src/b.js");
    const warning = "served hash note";
    const value = { ...page.value, warning };
    const content = [
      { type: "text", text: page.text },
      { type: "text", text: warning },
    ];
    expect(
      denoise.recordToolResult(
        { name: "read", parent: { token }, agent: {} },
        { isError: false, value, content },
      ),
    ).toBe(true);
    const renderedLog = page.text + "\n" + warning + "\n";
    const out = runRoot(denoise, { token, logs: [renderedLog] });
    assertCompressed(out.text, renderedLog);
  });

  it("compresses complete JSON and Node util.inspect echoes without changing value", () => {
    const matches = Array.from({ length: 80 }, (_, i) => ({
      path: "src/a.js",
      lineNumber: i + 1,
      line: `match ${i} ` + "y".repeat(32),
    }));
    const value = { matches };
    const content = [{ type: "text", text: "Found 80 matches" }];
    const json = JSON.stringify(value);
    const inspected = inspect(matches, {
      depth: null,
      maxArrayLength: null,
      maxStringLength: null,
    });
    expect(bytes(json) > 2048).toBe(true);
    for (const [label, log] of [
      ["json", json + "\n"],
      ["inspect", inspected + "\n"],
    ] as const) {
      const denoise = new OutputDenoise();
      const token = Symbol(label);
      const snapshot = structuredClone(value);
      expect(
        denoise.recordToolResult(
          { name: "rg", parent: { token }, agent: {} },
          { isError: false, value, content },
        ),
      ).toBe(true);
      const out = runRoot(denoise, { token, logs: [log] });
      assertCompressed(out.text, log);
      expect(value).toEqual(snapshot);
    }
  });

  it("never miscompresses mixed, rewritten and computed logs", () => {
    const page = readPage("src/m.js");
    const rewritten = [
      "value=" + page.text + "\n",
      page.text.slice(0, -20) + "\n",
      page.text.replace("row 010", "row XXX") + "\n",
      "computed " + "z".repeat(4096) + "\n",
    ];
    const denoise = new OutputDenoise();
    const token = Symbol("program");
    expect(recordRead(denoise, token, page)).toBe(true);
    const out = runRoot(denoise, { token, logs: rewritten });
    expect(out.returned).toBe(out.accepted);
    const denoise2 = new OutputDenoise();
    const token2 = Symbol("program");
    expect(recordRead(denoise2, token2, page)).toBe(true);
    const fragment = "computed header\n" + page.text + "computed footer\n";
    const out2 = runRoot(denoise2, { token: token2, logs: [fragment] });
    expect(out2.text.startsWith("computed header\n")).toBe(true);
    expect(out2.text.endsWith("computed footer\n")).toBe(true);
    expect(out2.text).toMatch(/bytes omitted/);
  });
});

describe("msys_bash echo", () => {
  it("records safe stdout/stderr only for successful settled output", () => {
    const stdout =
      Array.from({ length: 160 }, (_, i) => `bash line ${i} ` + "b".repeat(32)).join("\n") + "\n";
    const content = [{ type: "text", text: stdout.replace(/\n$/, "") }];
    const bash = (overrides: Record<string, unknown> = {}) => ({
      status: "completed",
      exitCode: 0,
      stdout,
      stderr: "",
      truncated: false,
      workdir: "D:/work",
      shell: "msys_bash",
      ...overrides,
    });
    expect(msysBashOutputSafe(bash())).toBe(true);
    const denoise = new OutputDenoise();
    const token = Symbol("bash");
    expect(
      denoise.recordToolResult(
        { name: "msys_bash", parent: { token }, agent: {} },
        { isError: false, value: bash(), content },
      ),
    ).toBe(true);
    const out = runRoot(denoise, { token, logs: [stdout + "\n"] });
    assertCompressed(out.text, stdout + "\n");
    for (const overrides of [
      { status: "failed", exitCode: 1 },
      { exitCode: 1 },
      { signal: "SIGTERM" },
      { truncated: true },
      { stdoutSpillPath: "C:/tmp/stdout.txt" },
      { stderrSpillPath: "C:/tmp/stderr.txt" },
      { error: { code: "TIMEOUT", message: "slow" } },
    ]) {
      expect(msysBashOutputSafe(bash(overrides))).toBe(false);
      const fresh = new OutputDenoise();
      const freshToken = Symbol("bash-fresh");
      expect(
        fresh.recordToolResult(
          { name: "msys_bash", parent: { token: freshToken }, agent: {} },
          { isError: false, value: bash(overrides), content },
        ),
      ).toBe(false);
      const blocked = runRoot(fresh, { token: freshToken, logs: [stdout + "\n"] });
      expect(blocked.returned).toBe(blocked.accepted);
    }
    const small = "q".repeat(400) + "\n";
    const smallDenoise = new OutputDenoise({ excerptKeepBytes: 200 });
    const smallToken = Symbol("bash-small");
    smallDenoise.recordToolResult(
      { name: "msys_bash", parent: { token: smallToken }, agent: {} },
      {
        isError: false,
        value: bash({ stdout: small }),
        content: [{ type: "text", text: small.replace(/\n$/, "") }],
      },
    );
    const smallOut = runRoot(smallDenoise, { token: smallToken, logs: [small + "\n"] });
    expect(smallOut.returned).toBe(smallOut.accepted);
  });
});

it("keeps a mid-stream failing assertion when a long bash stdout is compressed", () => {
  const lines: string[] = [];
  for (let i = 0; i < 200; i += 1) lines.push(`bash filler ${i} ` + "b".repeat(40));
  lines[100] = "AssertionError: expected 1 to be 2";
  const stdout = lines.join("\n") + "\n";
  const content = [{ type: "text", text: stdout.replace(/\n$/, "") }];
  const denoise = new OutputDenoise();
  const token = Symbol("bash-failure");
  expect(
    denoise.recordToolResult(
      { name: "msys_bash", parent: { token }, agent: {} },
      {
        isError: false,
        value: {
          status: "completed",
          exitCode: 0,
          stdout,
          stderr: "",
          truncated: false,
          workdir: "D:/work",
          shell: "msys_bash",
        },
        content,
      },
    ),
  ).toBe(true);
  const out = runRoot(denoise, { token, logs: [stdout + "\n"] });
  expect(out.text).toContain("AssertionError: expected 1 to be 2");
  expect(out.text).toMatch(/lines omitted|bytes omitted/);
  expect(out.text).not.toContain("bash filler 50 ");
});

describe("root shape guards", () => {
  it("leaves guard failures, errors, rewritten output and policy replacements unchanged", () => {
    const page = readPage("src/e.js");
    const token = Symbol("program");
    const denoise = new OutputDenoise();
    expect(recordRead(denoise, token, page)).toBe(true);
    const logs = [page.text + "\n"];
    const content = [{ type: "text", text: logs.join("") }];
    const baseResult = { isError: false, value: { logs }, content };
    const baseExec = { name: "run_code", token, signal: new AbortController().signal };
    const cases: [
      string,
      Record<string, unknown>,
      Record<string, unknown>,
      Record<string, unknown>,
    ][] = [
      [
        "block decision",
        baseExec,
        baseResult,
        { kind: "block", feedback: [{ type: "text", text: "no" }] },
      ],
      [
        "existing content",
        baseExec,
        baseResult,
        { kind: "accept", content: [{ type: "text", text: "replaced" }] },
      ],
      ["existing value", baseExec, baseResult, { kind: "accept", value: { logs } }],
      [
        "failed result",
        baseExec,
        {
          ...baseResult,
          isError: true,
          value: undefined,
          error: { message: "x" },
          content: [{ type: "text", text: "Error: x" }],
        },
        { kind: "accept" },
      ],
      [
        "output truncated",
        baseExec,
        { ...baseResult, value: { logs, outputTruncated: true } },
        { kind: "accept" },
      ],
      [
        "aborted call",
        { ...baseExec, signal: AbortSignal.abort(new Error("stop")) },
        baseResult,
        { kind: "accept" },
      ],
      ["host call", { ...baseExec, host: { id: "remote" } }, baseResult, { kind: "accept" }],
      [
        "non-text block",
        baseExec,
        { ...baseResult, content: [...content, { type: "image", attachmentId: "x" }] },
        { kind: "accept" },
      ],
      [
        "logs mismatch",
        baseExec,
        { ...baseResult, content: [{ type: "text", text: "edited" }] },
        { kind: "accept" },
      ],
    ];
    for (const [label, execBase, result, decision] of cases) {
      const caseToken = Symbol(label);
      const fresh = new OutputDenoise();
      expect(recordRead(fresh, caseToken, page)).toBe(true);
      const exec = { ...execBase, token: caseToken };
      const decisionBefore = structuredClone(decision);
      const returned = fresh.applyPostExecute(
        exec as ApplyExec,
        result as ApplyResult,
        decision as ApplyDecision,
      );
      expect(returned, label).toBe(decision);
      expect(decision).toEqual(decisionBefore);
    }
    expect(
      eligibleRootOutput(baseExec as ApplyExec, baseResult as ApplyResult, { kind: "accept" }),
    ).toBe(true);
  });

  it("never records ineligible sub-tool results (error, cancelled, incomplete, host)", () => {
    const page = readPage("src/i.js");
    const value = page.value;
    const content = page.content;
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["error", { name: "read", parent: { token: Symbol() } }, { isError: true, value, content }],
      [
        "incomplete",
        { name: "read", parent: { token: Symbol() } },
        { isError: false, value: { ...value, incomplete: "denied" }, content },
      ],
      [
        "failed status",
        { name: "read", parent: { token: Symbol() } },
        { isError: false, value: { ...value, status: "failed" }, content },
      ],
      [
        "cancelled",
        { name: "read", parent: { token: Symbol() } },
        { isError: false, value: { ...value, cancelled: true }, content },
      ],
      [
        "failure field",
        { name: "read", parent: { token: Symbol() } },
        { isError: false, value: { ...value, failure: "x" }, content },
      ],
      [
        "host parent",
        { name: "read", parent: { token: Symbol(), host: { id: "remote" } } },
        { isError: false, value, content },
      ],
      [
        "host exec",
        { name: "read", parent: { token: Symbol() }, host: { id: "remote" } },
        { isError: false, value, content },
      ],
      [
        "unsupported tool",
        { name: "ask_user_question", parent: { token: Symbol() } },
        { isError: false, value, content },
      ],
    ];
    for (const [label, exec, result] of cases) {
      expect(eligibleEchoResult(exec as ApplyExec, result as ApplyResult), label).toBe(false);
      const denoise = new OutputDenoise();
      expect(denoise.recordToolResult(exec as ApplyExec, result as ApplyResult), label).toBe(false);
    }
    const ok = { name: "read", parent: { token: Symbol() }, agent: {} };
    expect(eligibleEchoResult(ok as ApplyExec, { isError: false, value, content })).toBe(true);
  });
});

describe("display budget", () => {
  it("shares the 12 KiB display budget fairly and keeps every echo well formed", () => {
    const denoise = new OutputDenoise();
    const token = Symbol("budget");
    const echoes = Array.from({ length: 8 }, (_, index) => {
      const rows = Array.from(
        { length: 60 },
        (_, row) => `row ${row} ${String.fromCharCode(97 + index)} ` + "x".repeat(48),
      );
      return `file-${index}\n` + rows.join("\n") + "\n";
    });
    for (const body of echoes) {
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: {} },
          { isError: false, value: { text: body }, content: [{ type: "text", text: body }] },
        ),
      ).toBe(true);
    }
    const out = runRoot(denoise, { token, logs: echoes });
    expect(bytes(out.text) <= PROGRAM_OUTPUT_BUDGET).toBe(true);
    expect(
      (
        out.text.match(/bytes omitted; re-read with offset\/limit or inspect selected fields\]/g) ??
        []
      ).length,
    ).toBe(8);
    for (let index = 0; index < 8; index += 1)
      expect(out.text.includes(`file-${index}\n`)).toBe(true);
    expect(out.text.isWellFormed()).toBe(true);
    const single = readPage("src/single.js", 100, 60);
    const one = new OutputDenoise();
    const oneToken = Symbol("one");
    one.recordToolResult(
      { name: "read", parent: { token: oneToken }, agent: {} },
      { isError: false, value: single.value, content: single.content },
    );
    const oneOut = runRoot(one, { token: oneToken, logs: [single.text + "\n"] });
    const omitted = Number((oneOut.text.match(/\[compact-batching: (\d+) bytes omitted/) ?? [])[1]);
    expect(omitted).toBe(bytes(single.text) - EXCERPT_KEEP_BYTES);
    expect(bytes(oneOut.text) < 2400).toBe(true);
    const utf = "中文数据".repeat(2000);
    const clipped = excerptText(utf, EXCERPT_KEEP_BYTES);
    expect(clipped.isWellFormed()).toBe(true);
    expect(bytes(clipped) < bytes(utf)).toBe(true);
    expect(clipped).toMatch(/\[compact-batching: \d+ bytes omitted;/);
  });
});

describe("registration limits", () => {
  it("bounds unique echo forms and their bytes", () => {
    const limited = new ProgramOutput({ maxForms: 2, minRegisteredBytes: 1 });
    limited.recordResult("rg", { matches: [{ path: "a", lineNumber: 1, line: "x".repeat(200) }] }, [
      { type: "text", text: "r".repeat(300) },
    ]);
    expect(limited.size <= 2).toBe(true);
    const capped = new ProgramOutput({ maxBytes: 450, minRegisteredBytes: 1 });
    capped.recordResult("read", { text: "t".repeat(300), warning: "w".repeat(200) }, [
      { type: "text", text: "t".repeat(300) },
    ]);
    expect(capped.bytes <= 450).toBe(true);
  });
});

describe("preview dedup", () => {
  it("folds identical whole previews, reappears on the third occurrence and resets at turn barriers", () => {
    const session: TestSession = { events: [] };
    const preview = Array.from({ length: 8 }, (_, i) => `preview row ${i} ` + "p".repeat(48)).join(
      "\n",
    );
    const value = { text: preview };
    const content = [{ type: "text", text: preview }];
    const denoise = new OutputDenoise();
    const publish = (blocks: Block[], extra: Record<string, unknown> = {}) =>
      session.events.push({
        type: "tool/result",
        data: { message: { role: "tool", content: blocks, ...extra } },
      });
    const program = () => {
      const token = Symbol("program");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value, content },
        ),
      ).toBe(true);
      return runRoot(denoise, { token, session, logs: [preview + "\n"] });
    };
    session.events.push({ type: "tool/call", data: { callId: "read-1", name: "read" } });
    publish([{ type: "text", text: preview }], { toolCallId: "read-1" });
    const first = program();
    expect(first.text).toBe(DEDUP_HINT + "\n");
    publish(decisionBlocks(first.returned));
    const second = program();
    expect(second.returned).toBe(second.accepted);
    expect(second.text).toBe(preview + "\n");
    publish(second.rootResult.content);
    const third = program();
    expect(third.text).toBe(DEDUP_HINT + "\n");
    session.events.push({ type: "turn/end" });
    const fourth = program();
    expect(fourth.returned).toBe(fourth.accepted);
    expect(fourth.text).toBe(preview + "\n");
  });

  it("skips nested dispatches, failed results, other tools, barriers and missing events", () => {
    const preview = Array.from({ length: 8 }, (_, i) => `preview row ${i} ` + "q".repeat(48)).join(
      "\n",
    );
    const value = { text: preview };
    const content = [{ type: "text", text: preview }];
    const denied = (events: TestEvent[], label: string) => {
      const session: TestSession = { events };
      const denoise = new OutputDenoise();
      const token = Symbol(label);
      denoise.recordToolResult(
        { name: "read", parent: { token }, agent: { session } },
        { isError: false, value, content },
      );
      const out = runRoot(denoise, { token, session, logs: [preview + "\n"] });
      expect(out.returned, label).toBe(out.accepted);
    };
    const allowed = (events: TestEvent[], label: string) => {
      const session: TestSession = { events };
      const denoise = new OutputDenoise();
      const token = Symbol(label);
      denoise.recordToolResult(
        { name: "read", parent: { token }, agent: { session } },
        { isError: false, value, content },
      );
      const out = runRoot(denoise, { token, session, logs: [preview + "\n"] });
      expect(out.text, label).toBe(DEDUP_HINT + "\n");
    };
    const resultEvent = (text: string, extra: Record<string, unknown> = {}): TestEvent => ({
      type: "tool/result",
      data: { message: { role: "tool", content: [{ type: "text", text }], ...extra } },
    });
    allowed([resultEvent(preview)], "bare result without call event is matched by text");
    denied(
      [
        {
          type: "tool/ptc-dispatch",
          data: { name: "read", content: [{ type: "text", text: preview }] },
        },
      ],
      "nested dispatch is not a publication",
    );
    denied([resultEvent(preview, { isError: true })], "failed result is skipped");
    denied(
      [
        { type: "tool/call", data: { callId: "bash-1", name: "msys_bash" } },
        resultEvent(preview, { toolCallId: "bash-1" }),
      ],
      "a different tool publication does not fold a read preview",
    );
    denied(
      [
        { type: "tool/call", data: { callId: "rg-1", name: "rg" } },
        resultEvent(preview, { toolCallId: "rg-1" }),
      ],
      "another preview tool does not fold a read preview",
    );
    const capped = [resultEvent(preview)];
    for (let i = 0; i < MAX_PUBLISHED_RESULTS; i += 1) capped.push(resultEvent("other " + i));
    denied(capped, "only the most recent 8 successful results are scanned");
    const within = [resultEvent(preview)];
    for (let i = 0; i < MAX_PUBLISHED_RESULTS - 1; i += 1) within.push(resultEvent("other " + i));
    allowed(within, "an earlier preview inside the 8-result window still matches");
    for (const barrier of [
      { type: "turn/end" },
      { type: "user/message", data: {} },
      { type: "compaction/summary", data: {} },
      { type: "compaction/prune", data: {} },
      { type: "context/pruned", data: {} },
    ])
      denied([resultEvent(preview), barrier], `barrier ${barrier.type}`);
    const noEvents = new OutputDenoise();
    const token = Symbol("no-events");
    noEvents.recordToolResult(
      { name: "read", parent: { token }, agent: {} },
      { isError: false, value, content },
    );
    expect(runRoot(noEvents, { token, logs: [preview + "\n"] }).returned.kind).toBe("accept");
    const emptySession = { events: "not-an-array" };
    const odd = new OutputDenoise();
    const oddToken = Symbol("odd");
    odd.recordToolResult(
      { name: "read", parent: { token: oddToken }, agent: { session: emptySession } },
      { isError: false, value, content },
    );
    const oddOut = runRoot(odd, { token: oddToken, session: emptySession, logs: [preview + "\n"] });
    expect(oddOut.returned).toBe(oddOut.accepted);
    expect(oddOut.text).toBe(preview + "\n");
    expect(scanPublishedPreviews(undefined)).toBeUndefined();
  });

  it("publishes an initially empty session, hints on the second identical preview and reappears on the third", () => {
    const session: TestSession = { events: [] };
    const preview = Array.from({ length: 8 }, (_, i) => `preview row ${i} ` + "p".repeat(48)).join(
      "\n",
    );
    const value = { text: preview };
    const content = [{ type: "text", text: preview }];
    const denoise = new OutputDenoise();
    const run = () => {
      const token = Symbol("program");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value, content },
        ),
      ).toBe(true);
      return runRoot(denoise, { token, session, logs: [preview] });
    };
    const first = run();
    expect(first.returned).toBe(first.accepted);
    session.events.push({
      type: "tool/result",
      data: { message: { role: "tool", content: first.rootResult.content } },
    });
    const second = run();
    expect(second.text).toBe(DEDUP_HINT);
    session.events.push({
      type: "tool/result",
      data: { message: { role: "tool", content: decisionBlocks(second.returned) } },
    });
    const third = run();
    expect(third.returned).toBe(third.accepted);
  });

  it("recognises a repeated large preview after its clipped display was published", () => {
    const session: TestSession = { events: [] };
    const page = readPage("src/large.js", 100, 60);
    const denoise = new OutputDenoise();
    const program = () => {
      const token = Symbol("program");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value: page.value, content: page.content },
        ),
      ).toBe(true);
      return runRoot(denoise, { token, session, logs: [page.text] });
    };
    const first = program();
    expect(first.text).toMatch(/bytes omitted/);
    session.events.push({ type: "tool/call", data: { callId: "prog-1", name: "run_code" } });
    session.events.push({
      type: "tool/result",
      data: {
        message: { role: "tool", toolCallId: "prog-1", content: decisionBlocks(first.returned) },
      },
    });
    const second = program();
    expect(second.text).toBe(DEDUP_HINT);
  });
});

describe("content rebuilding", () => {
  it("validates and rebuilds multi-block text content per block", () => {
    const page = readPage("src/multi.js");
    const denoise = new OutputDenoise();
    const token = Symbol("multi");
    expect(recordRead(denoise, token, page)).toBe(true);
    const tail = "final tail\n";
    const logs = [page.text, tail];
    const content: Block[] = [
      { type: "text", text: page.text, metadata: "first" },
      { type: "text", text: tail, metadata: "second" },
    ];
    const out = runRoot(denoise, { token, logs, content });
    const blocks = decisionBlocks(out.returned);
    expect(blocks.length).toBe(2);
    expect(blocks[0].text).toMatch(/bytes omitted/);
    expect(blocks[1].text).toBe(tail);
    expect(blocks[0].metadata).toBe("first");
    expect(blocks[1].metadata).toBe("second");
  });
});

describe("internal failures", () => {
  it("only warns and leaves the accepted decision unchanged", () => {
    const warnings: string[] = [];
    const denoise = new OutputDenoise();
    const decision = { kind: "accept" };
    const result = {
      isError: false,
      value: {
        logs: ["x"],
        get outputTruncated(): boolean {
          throw new Error("boom");
        },
      },
      content: [{ type: "text", text: "x" }],
    };
    const returned = denoise.applyPostExecute(
      { name: "run_code", token: Symbol(), signal: new AbortController().signal },
      result,
      decision,
      { warn: (message) => warnings.push(message) },
    );
    expect(returned).toBe(decision);
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/output denoise failed: Error: boom/);
    const recordWarnings: string[] = [];
    const badValue = {
      get text(): string {
        throw new Error("unreadable");
      },
    };
    const recorded = denoise.recordToolResult(
      { name: "read", parent: { token: Symbol() }, agent: {} },
      { isError: false, value: badValue, content: [{ type: "text", text: "x" }] },
      { warn: (message) => recordWarnings.push(message) },
    );
    expect(recorded).toBe(false);
    expect(recordWarnings[0]).toMatch(/output denoise record failed: Error: unreadable/);
  });
});

describe("splitRootContent", () => {
  it("finds the minimal log prefix and preserves trailing footer blocks", () => {
    const logs = ["line one\n", "line two\n"];
    const target = logs.join("");
    const logBlock = { type: "text", text: target, metadata: "log" };
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    expect(splitRootContent([logBlock, footer], logs)).toEqual({
      logBlocks: [logBlock],
      footerBlocks: [footer],
    });
    expect(splitRootContent([logBlock], logs)).toEqual({ logBlocks: [logBlock], footerBlocks: [] });
    const partA = { type: "text", text: "line one\n" };
    const partB = { type: "text", text: "line two\n" };
    const tail = { type: "text", text: "footer" };
    expect(splitRootContent([partA, partB, tail], logs)).toEqual({
      logBlocks: [partA, partB],
      footerBlocks: [tail],
    });
    const emptyBlock = { type: "text", text: "" };
    expect(splitRootContent([emptyBlock, footer], [])).toEqual({
      logBlocks: [emptyBlock],
      footerBlocks: [footer],
    });
    expect(splitRootContent([emptyBlock], [""])).toEqual({
      logBlocks: [emptyBlock],
      footerBlocks: [],
    });
    expect(splitRootContent([footer], [])).toBeUndefined();
    expect(splitRootContent([emptyBlock], ["x"])).toBeUndefined();
    expect(splitRootContent([{ type: "text", text: "line one\n" }], logs)).toBeUndefined();
    expect(splitRootContent([{ type: "text", text: target + "extra" }], logs)).toBeUndefined();
    expect(
      splitRootContent(
        [
          { type: "text", text: target },
          { type: "image", attachmentId: "x" },
        ],
        logs,
      ),
    ).toBeUndefined();
    expect(
      splitRootContent(
        [
          { type: "text", text: "line one\n" },
          { type: "text", text: "footer" },
        ],
        logs,
      ),
    ).toBeUndefined();
    expect(
      splitRootContent(
        [
          { type: "text", text: target.slice(0, 8) },
          { type: "text", text: "\nfooter" },
        ],
        logs,
      ),
    ).toBeUndefined();
    expect(splitRootContent([], logs)).toBeUndefined();
    expect(splitRootContent([logBlock], "not-an-array")).toBeUndefined();
  });
});

describe("host footer handling", () => {
  it("preserves host footer blocks while log content is compressed or folded", () => {
    const page = readPage("src/footer.js");
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    const denoise = new OutputDenoise();
    const token = Symbol("footer");
    expect(recordRead(denoise, token, page)).toBe(true);
    const logs = [page.text];
    const content: Block[] = [{ type: "text", text: page.text, metadata: "log" }, footer];
    const result = { isError: false, value: { logs }, content };
    const before = structuredClone(result);
    const decision = { kind: "accept" };
    const returned = denoise.applyPostExecute(
      { name: "run_code", token, signal: new AbortController().signal },
      result,
      decision,
    );
    expect(returned).not.toBe(decision);
    expect(returned.kind).toBe("accept");
    expect(Object.hasOwn(returned, "value")).toBe(false);
    const blocks = decisionBlocks(returned);
    expect(blocks.length).toBe(2);
    expect(blocks[1]).toBe(footer);
    expect(blocks[0].metadata).toBe("log");
    expect(blocks[0].text).toMatch(/bytes omitted/);
    expect(result).toEqual(before);
    const passLog = Array.from({ length: 14 }, (_, i) => `PASS case ${i}`).join("\n") + "\n";
    const foldDenoise = new OutputDenoise();
    const foldResult = {
      isError: false,
      value: { logs: [passLog] },
      content: [{ type: "text", text: passLog }, footer],
    };
    const foldDecision = { kind: "accept" };
    const folded = foldDenoise.applyPostExecute(
      { name: "run_code", token: Symbol("fold"), signal: new AbortController().signal },
      foldResult,
      foldDecision,
    );
    expect(folded).not.toBe(foldDecision);
    const foldedBlocks = decisionBlocks(folded);
    expect(foldedBlocks.length).toBe(2);
    expect(foldedBlocks[1]).toBe(footer);
    expect(foldedBlocks[0].text).toMatch(/\[compact-batching: 12 passing tests omitted\]/);
  });

  it("keeps the host footer when the second identical preview in one turn folds", () => {
    const session: TestSession = { events: [] };
    const page = readPage("src/t2.js", 100, 60);
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    const denoise = new OutputDenoise();
    const run = () => {
      const token = Symbol("t2");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value: page.value, content: page.content },
        ),
      ).toBe(true);
      const logs = [page.text];
      const content = [{ type: "text", text: page.text }, footer];
      const result = { isError: false, value: { logs }, content };
      const decision = { kind: "accept" };
      const returned = denoise.applyPostExecute(
        { name: "run_code", token, agent: { session }, signal: new AbortController().signal },
        result,
        decision,
      );
      return { returned, decision, content };
    };
    const first = run();
    expect(first.returned).not.toBe(first.decision);
    const firstBlocks = decisionBlocks(first.returned);
    expect(firstBlocks.length).toBe(2);
    expect(firstBlocks[1]).toBe(footer);
    expect(firstBlocks[0].text).toMatch(/bytes omitted/);
    session.events.push({ type: "tool/call", data: { callId: "t2-prog-1", name: "run_code" } });
    session.events.push({
      type: "tool/result",
      data: { message: { role: "tool", toolCallId: "t2-prog-1", content: firstBlocks } },
    });
    const second = run();
    expect(second.returned).not.toBe(second.decision);
    const secondBlocks = decisionBlocks(second.returned);
    expect(secondBlocks.length).toBe(2);
    expect(secondBlocks[0].text).toBe(DEDUP_HINT);
    expect(secondBlocks[1]).toBe(footer);
  });

  it("rejects non-text blocks, mismatched prefixes and footer-only empty logs", () => {
    const page = readPage("src/reject.js");
    const logs = [page.text];
    const footer = { type: "text", text: "footer" };
    const denoise = new OutputDenoise();
    const token = Symbol("reject");
    expect(recordRead(denoise, token, page)).toBe(true);
    const exec = { name: "run_code", token, signal: new AbortController().signal };
    const base = {
      isError: false,
      value: { logs },
      content: [{ type: "text", text: page.text }, footer],
    };
    expect(eligibleRootOutput(exec as ApplyExec, base as ApplyResult, { kind: "accept" })).toBe(
      true,
    );
    const cases: [string, Record<string, unknown>][] = [
      [
        "non-text footer",
        {
          ...base,
          content: [
            { type: "text", text: page.text },
            { type: "image", attachmentId: "x" },
          ],
        },
      ],
      [
        "prefix mismatch",
        { ...base, content: [{ type: "text", text: page.text.slice(0, -10) }, footer] },
      ],
      [
        "prefix has extra bytes",
        { ...base, content: [{ type: "text", text: page.text + "extra" }, footer] },
      ],
      [
        "short prefix plus wrong footer",
        {
          ...base,
          content: [
            { type: "text", text: page.text.slice(0, 20) },
            { type: "text", text: "not the rest of the log" },
          ],
        },
      ],
    ];
    for (const [label, result] of cases) {
      expect(
        eligibleRootOutput(exec as ApplyExec, result as ApplyResult, { kind: "accept" }),
        label,
      ).toBe(false);
      const decision = { kind: "accept" };
      expect(
        denoise.applyPostExecute(exec as ApplyExec, result as ApplyResult, decision),
        label,
      ).toBe(decision);
    }
    const emptyLog = {
      isError: false,
      value: { logs: [""] },
      content: [{ type: "text", text: "" }, footer],
    };
    expect(eligibleRootOutput(exec as ApplyExec, emptyLog as ApplyResult, { kind: "accept" })).toBe(
      true,
    );
    const footerOnly = { isError: false, value: { logs: [""] }, content: [footer] };
    expect(
      eligibleRootOutput(exec as ApplyExec, footerOnly as ApplyResult, { kind: "accept" }),
    ).toBe(false);
    const unchanged = {
      isError: false,
      value: { logs: ["hi\n"] },
      content: [{ type: "text", text: "hi\n" }, footer],
    };
    const decision = { kind: "accept" };
    expect(denoise.applyPostExecute(exec as ApplyExec, unchanged as ApplyResult, decision)).toBe(
      decision,
    );
  });
});

describe("consecutive programs", () => {
  it("records an uncompressed full preview for the second program", () => {
    const session: TestSession = { events: [{ type: "turn/start", data: { turn: 1 } }] };
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    const preview = Array.from({ length: 8 }, (_, i) => `preview line ${i} ` + "p".repeat(48)).join(
      "\n",
    );
    const denoise = new OutputDenoise();
    const run = () => {
      const token = Symbol("program");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value: { text: preview }, content: [{ type: "text", text: preview }] },
        ),
      ).toBe(true);
      const logs = [preview];
      const content = [{ type: "text", text: preview }, footer];
      const result = { isError: false, value: { logs }, content };
      const decision = { kind: "accept" };
      const returned = denoise.applyPostExecute(
        { name: "run_code", token, agent: { session }, signal: new AbortController().signal },
        result,
        decision,
      );
      return { returned, decision, content };
    };
    const first = run();
    expect(first.returned).toBe(first.decision);
    expect(first.content[0].text).toBe(preview);
    const second = run();
    expect(second.returned).not.toBe(second.decision);
    const secondBlocks = decisionBlocks(second.returned);
    expect(secondBlocks.length).toBe(2);
    expect(secondBlocks[0].text).toBe(DEDUP_HINT);
    expect(secondBlocks[1]).toBe(footer);
  });

  it("deduplicates compressed multi-echo output on the second program", () => {
    const session: TestSession = { events: [{ type: "turn/start", data: { turn: 1 } }] };
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    const pageA = readPage("src/t2-a.js", 60, 48);
    const pageB = readPage("src/t2-b.js", 60, 48);
    const denoise = new OutputDenoise();
    const run = () => {
      const token = Symbol("t2-multi");
      for (const page of [pageA, pageB]) {
        expect(
          denoise.recordToolResult(
            { name: "read", parent: { token }, agent: { session } },
            { isError: false, value: page.value, content: page.content },
          ),
        ).toBe(true);
      }
      const logs = [pageA.text, pageB.text];
      const content = [{ type: "text", text: logs.join("") }, footer];
      const result = { isError: false, value: { logs }, content };
      const decision = { kind: "accept" };
      const returned = denoise.applyPostExecute(
        { name: "run_code", token, agent: { session }, signal: new AbortController().signal },
        result,
        decision,
      );
      return { returned, decision, content };
    };
    const first = run();
    expect(first.returned).not.toBe(first.decision);
    const firstBlocks = decisionBlocks(first.returned);
    expect(firstBlocks.length).toBe(2);
    expect(firstBlocks[1]).toBe(footer);
    expect((firstBlocks[0].text.match(/bytes omitted; re-read/g) ?? []).length).toBe(2);
    expect(firstBlocks[0].text).not.toMatch(/identical to an earlier preview/);
    session.events.push({ type: "tool/call", data: { callId: "t2-1", name: "run_code" } });
    session.events.push({
      type: "tool/result",
      data: { message: { role: "tool", toolCallId: "t2-1", content: firstBlocks } },
    });
    const second = run();
    expect(second.returned).not.toBe(second.decision);
    const secondBlocks = decisionBlocks(second.returned);
    expect(secondBlocks.length).toBe(2);
    expect(
      (secondBlocks[0].text.match(/identical to an earlier preview in this turn/g) ?? []).length,
    ).toBe(2);
    expect(secondBlocks[0].text).not.toMatch(/bytes omitted/);
    expect(secondBlocks[1]).toBe(footer);
  });
});

describe("turn boundaries", () => {
  it("resets published previews and hint state on a new turn", () => {
    const session: TestSession = { events: [{ type: "turn/start", data: { turn: 1 } }] };
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    const preview = Array.from({ length: 8 }, (_, i) => `turn preview ${i} ` + "t".repeat(48)).join(
      "\n",
    );
    const denoise = new OutputDenoise();
    const run = () => {
      const token = Symbol("turn-program");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value: { text: preview }, content: [{ type: "text", text: preview }] },
        ),
      ).toBe(true);
      const logs = [preview];
      const content = [{ type: "text", text: preview }, footer];
      const result = { isError: false, value: { logs }, content };
      const decision = { kind: "accept" };
      const returned = denoise.applyPostExecute(
        { name: "run_code", token, agent: { session }, signal: new AbortController().signal },
        result,
        decision,
      );
      return { returned, decision, content };
    };
    const first = run();
    expect(first.returned).toBe(first.decision);
    session.events.push({ type: "tool/call", data: { callId: "turn-1", name: "run_code" } });
    session.events.push({
      type: "tool/result",
      data: { message: { role: "tool", toolCallId: "turn-1", content: first.content } },
    });
    const second = run();
    expect(decisionBlocks(second.returned)[0].text).toBe(DEDUP_HINT);
    session.events.push({ type: "turn/start", data: { turn: 2 } });
    const third = run();
    expect(third.returned).toBe(third.decision);
    expect(third.content[0].text).toBe(preview);
    expect(third.content[1]).toBe(footer);
    session.events.push({ type: "tool/call", data: { callId: "turn-2", name: "run_code" } });
    session.events.push({
      type: "tool/result",
      data: { message: { role: "tool", toolCallId: "turn-2", content: third.content } },
    });
    const fourth = run();
    expect(decisionBlocks(fourth.returned)[0].text).toBe(DEDUP_HINT);
  });

  it("resets session preview state when exec.turn changes", () => {
    const session: TestSession = { events: [] };
    const preview = Array.from({ length: 8 }, (_, i) => `exec preview ${i} ` + "e".repeat(48)).join(
      "\n",
    );
    const denoise = new OutputDenoise();
    const run = (turn: number) => {
      const token = Symbol("exec-turn");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value: { text: preview }, content: [{ type: "text", text: preview }] },
        ),
      ).toBe(true);
      const logs = [preview];
      const content = [{ type: "text", text: preview }];
      const result = { isError: false, value: { logs }, content };
      const decision = { kind: "accept" };
      const returned = denoise.applyPostExecute(
        { name: "run_code", token, agent: { session }, turn, signal: new AbortController().signal },
        result,
        decision,
      );
      return { returned, decision, content };
    };
    const first = run(1);
    expect(first.returned).toBe(first.decision);
    const second = run(1);
    expect(decisionBlocks(second.returned)[0].text).toBe(DEDUP_HINT);
    const third = run(2);
    expect(third.returned).toBe(third.decision);
    const fourth = run(2);
    expect(decisionBlocks(fourth.returned)[0].text).toBe(DEDUP_HINT);
  });

  it("reappears in full on the third identical preview and hints again on the fourth", () => {
    const session: TestSession = { events: [{ type: "turn/start", data: { turn: 1 } }] };
    const footer = { type: "text", text: "File sandbox enforcement is partial on this host." };
    const preview = Array.from(
      { length: 8 },
      (_, i) => `third preview ${i} ` + "r".repeat(48),
    ).join("\n");
    const denoise = new OutputDenoise();
    const run = () => {
      const token = Symbol("third-program");
      expect(
        denoise.recordToolResult(
          { name: "read", parent: { token }, agent: { session } },
          { isError: false, value: { text: preview }, content: [{ type: "text", text: preview }] },
        ),
      ).toBe(true);
      const logs = [preview];
      const content = [{ type: "text", text: preview }, footer];
      const result = { isError: false, value: { logs }, content };
      const decision = { kind: "accept" };
      const returned = denoise.applyPostExecute(
        { name: "run_code", token, agent: { session }, signal: new AbortController().signal },
        result,
        decision,
      );
      return { returned, decision, content };
    };
    const first = run();
    expect(first.returned).toBe(first.decision);
    const second = run();
    expect(decisionBlocks(second.returned)[0].text).toBe(DEDUP_HINT);
    expect(decisionBlocks(second.returned)[1]).toBe(footer);
    const third = run();
    expect(third.returned).toBe(third.decision);
    expect(third.content[0].text).toBe(preview);
    expect(third.content[1]).toBe(footer);
    const fourth = run();
    expect(decisionBlocks(fourth.returned)[0].text).toBe(DEDUP_HINT);
    expect(decisionBlocks(fourth.returned)[1]).toBe(footer);
  });
});

describe("tool coverage", () => {
  it("does not register non-preview tools for transparent reuse", () => {
    const big =
      Array.from({ length: 100 }, (_, i) => `row ${i} ` + "w".repeat(48)).join("\n") + "\n";
    const scenarios: {
      name: string;
      value: Record<string, unknown>;
      content: Block[];
      log: string;
    }[] = [
      {
        name: "edit",
        value: { content: [{ type: "text", text: big }], details: { path: "a.js" } },
        content: [{ type: "text", text: big }],
        log: big,
      },
      {
        name: "write",
        value: { path: "a.js", operation: "update", before: null, after: big },
        content: [{ type: "text", text: "Updated file" }],
        log: big,
      },
    ];
    for (const scenario of scenarios) {
      const session: TestSession = { events: [{ type: "turn/start", data: { turn: 1 } }] };
      const denoise = new OutputDenoise();
      const run = () => {
        const token = Symbol(scenario.name);
        expect(
          denoise.recordToolResult(
            { name: scenario.name, parent: { token }, agent: { session } },
            { isError: false, value: scenario.value, content: scenario.content },
          ),
        ).toBe(true);
        const logs = [scenario.log];
        const result = {
          isError: false,
          value: { logs },
          content: [{ type: "text", text: logs.join("") }],
        };
        const decision = { kind: "accept" };
        return denoise.applyPostExecute(
          { name: "run_code", token, agent: { session }, signal: new AbortController().signal },
          result,
          decision,
        );
      };
      const first = run();
      expect(decisionBlocks(first)[0].text, scenario.name).toMatch(/bytes omitted/);
      const second = run();
      expect(decisionBlocks(second)[0].text, scenario.name).toMatch(/bytes omitted/);
      expect(decisionBlocks(second)[0].text, scenario.name).not.toMatch(
        /identical to an earlier preview/,
      );
    }
  });
});

describe("outputDenoiseEnabled", () => {
  it("requires win32-x64, the compact-batching preset and enabled config", () => {
    const base = { config: {}, platform: "win32", arch: "x64", preset: true };
    expect(outputDenoiseEnabled(base)).toBe(true);
    expect(outputDenoiseEnabled({ ...base, config: { outputDenoise: true } })).toBe(true);
    expect(outputDenoiseEnabled({ ...base, config: { outputDenoise: false } })).toBe(false);
    expect(outputDenoiseEnabled({ ...base, config: { outputDenoise: null } })).toBe(false);
    expect(outputDenoiseEnabled({ ...base, config: { outputDenoise: "yes" } })).toBe(false);
    expect(outputDenoiseEnabled({ ...base, platform: "linux" })).toBe(false);
    expect(outputDenoiseEnabled({ ...base, platform: "darwin" })).toBe(false);
    expect(outputDenoiseEnabled({ ...base, arch: "arm64" })).toBe(false);
    expect(outputDenoiseEnabled({ ...base, preset: false })).toBe(false);
  });
});
