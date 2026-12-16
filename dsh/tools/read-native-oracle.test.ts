/**
 * Oracle tests for the native-format read renderer.
 *
 * WHY an oracle: `dsh/tools/read-native.ts` exists so an `outputFormat: "native"` read is
 * byte-identical to the host's built-in `read` (`@deepseek-ai/dsh-tool-fs`). This suite copies the
 * upstream renderer — `buildWindow` and `formatReadOutput` plus their helpers, and the byte-cap
 * inference the upstream `read` tool applies in its `render` callback — from
 * `deepseek-harness/packages/fs/tool-fs/src/read-render.ts` and `.../src/read.ts` as an independent
 * reference, then compares `renderNativeReadPage` against it byte for byte over table-driven edge
 * cases and deterministic pseudo-random inputs. A mismatch means the plugin's native page drifted
 * from the format it promises to reproduce.
 *
 * Source: D:/dsh-pulgn/deepseek-harness/packages/fs/tool-fs/src/read-render.ts
 *         D:/dsh-pulgn/deepseek-harness/packages/fs/tool-fs/src/read.ts (truncatedByBytes inference)
 *
 * @module dsh-hashline-edit/dsh/tools/read-native-oracle.test
 */
import { describe, expect, it } from "vitest";

import {
  NATIVE_READ_MAX_BYTES,
  NATIVE_READ_MAX_LINE_LENGTH,
  NATIVE_READ_MAX_LINES,
  renderNativeReadPage,
  type NativeReadLine,
  type NativeReadPage,
  type NativeReadWindow,
  type NativeWindowResult,
} from "./read-native.js";

// ---------------------------------------------------------------------------
// Upstream oracle — copied from @deepseek-ai/dsh-tool-fs/src/read-render.ts.
// Keep this section a faithful copy: do not "fix" it to match read-native.ts.
// The only edit is that `FsError` (an upstream-only import) is a plain `Error`.
// ---------------------------------------------------------------------------
const READ_MAX_LINE_LENGTH = 2000;
const READ_MAX_BYTES = 50 * 1024;
const READ_LIMIT = 2000;

interface ReadWindow {
  offset: number;
  limit: number;
  maxLineLength: number;
  maxBytes: number;
}

interface FileTextLine {
  number: number;
  text: string;
}

interface WindowResult {
  lines: FileTextLine[];
  totalLines: number;
  truncatedByBytes: boolean;
}

interface FileReadOutcome {
  offset: number;
  lines: FileTextLine[];
  totalLines: number;
  truncatedByBytes?: true;
}

interface WindowAccumulator {
  lines: FileTextLine[];
  totalLines: number;
  outputBytes: number;
  truncatedByBytes: boolean;
}

function newAccumulator(): WindowAccumulator {
  return { lines: [], totalLines: 0, outputBytes: 0, truncatedByBytes: false };
}

function truncateLine(line: string, maxLineLength: number): string {
  return line.length > maxLineLength
    ? `${line.substring(0, maxLineLength)}... (line truncated to ${maxLineLength} chars)`
    : line;
}

function lineByteSize(line: string, currentLineCount: number): number {
  return Buffer.byteLength(line, "utf8") + (currentLineCount > 0 ? 1 : 0);
}

function wantsNextLine(acc: WindowAccumulator, request: ReadWindow): boolean {
  return (
    !acc.truncatedByBytes &&
    acc.totalLines + 1 >= request.offset &&
    acc.lines.length < request.limit
  );
}

function consumeLine(acc: WindowAccumulator, rawLine: string, request: ReadWindow): void {
  const wanted = wantsNextLine(acc, request);
  acc.totalLines += 1;
  if (!wanted) return;

  const text = truncateLine(rawLine, request.maxLineLength);
  const bytes = lineByteSize(text, acc.lines.length);
  if (acc.outputBytes + bytes > request.maxBytes) {
    acc.truncatedByBytes = true;
    return;
  }
  acc.outputBytes += bytes;
  acc.lines.push({ number: acc.totalLines, text });
}

function stripCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function finish(acc: WindowAccumulator, request: ReadWindow, displayPath: string): WindowResult {
  if (
    !acc.truncatedByBytes &&
    request.offset > acc.totalLines &&
    !(acc.totalLines === 0 && request.offset === 1)
  ) {
    throw new Error(
      `offset ${request.offset} is out of range for "${displayPath}" (${acc.totalLines} lines)`,
    );
  }
  return { lines: acc.lines, totalLines: acc.totalLines, truncatedByBytes: acc.truncatedByBytes };
}

async function buildWindow(
  chunks: AsyncIterable<string> | Iterable<string>,
  request: ReadWindow,
  displayPath: string,
): Promise<WindowResult> {
  const acc = newAccumulator();
  // Two chars past the truncation point still prove a line overflows after a trailing `\r` is stripped.
  const lineBufferCap = request.maxLineLength + 2;
  let lineBuffer = "";
  let lineHasText = false;
  let lineHasSlice = false;

  // Only lines the window still wants are collected, up to the truncation point.
  function appendToLineBuffer(chunk: string, start: number, end: number): void {
    const stop = Math.min(end, start + lineBufferCap - lineBuffer.length);
    if (stop <= start || !wantsNextLine(acc, request)) return;
    if (start === 0 && stop === chunk.length) {
      lineBuffer += chunk;
    } else {
      lineBuffer += chunk.slice(start, stop);
      lineHasSlice = true;
    }
  }

  function flushLine(): void {
    // A slice keeps its whole chunk alive, and kept lines outlive the read, so a line built from a
    // slice is copied once; a UTF-16LE round trip keeps lone surrogates.
    const line = lineHasSlice ? Buffer.from(lineBuffer, "utf16le").toString("utf16le") : lineBuffer;
    consumeLine(acc, stripCarriageReturn(line), request);
    lineBuffer = "";
    lineHasSlice = false;
  }

  for await (const chunk of chunks) {
    let startPos = 0;
    let newlinePos: number;
    while ((newlinePos = chunk.indexOf("\n", startPos)) !== -1) {
      appendToLineBuffer(chunk, startPos, newlinePos);
      flushLine();
      lineHasText = false;
      startPos = newlinePos + 1;
    }
    appendToLineBuffer(chunk, startPos, chunk.length);
    if (startPos < chunk.length) lineHasText = true;
  }
  if (lineHasText) flushLine();
  return finish(acc, request, displayPath);
}

function formatReadOutput(displayPath: string, outcome: FileReadOutcome): string {
  const endLine = outcome.lines.at(-1)?.number ?? Math.max(0, outcome.offset - 1);
  let footer: string;
  if (outcome.truncatedByBytes) {
    footer = `(Output capped. Showing lines ${outcome.offset}-${endLine}. Use offset=${endLine + 1} to continue.)`;
  } else if (endLine < outcome.totalLines) {
    footer = `(Showing lines ${outcome.offset}-${endLine} of ${outcome.totalLines}. Use offset=${endLine + 1} to continue.)`;
  } else {
    footer = `(End of file - total ${outcome.totalLines} lines)`;
  }
  const body =
    outcome.lines.length > 0
      ? `${outcome.lines.map((line) => `${line.number}: ${line.text}`).join("\n")}\n\n${footer}`
      : footer;
  return `<path>${displayPath}</path>
<type>file</type>
<content>
${body}
</content>`;
}

// ---------------------------------------------------------------------------
// Shared helpers and expectations.
// ---------------------------------------------------------------------------

/** The plugin's normalization contract before rendering: BOM stripped, CRLF/CR to LF. */
function normalizeLikeReadPipeline(raw: string): string {
  const withoutBom = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  return withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

/** Total visible lines, computed independently of the renderer under test. */
function lineCountOf(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split("\n");
  return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

/** Out-of-range wording the plugin's served/verbatim pages use (upstream throws FS_NOT_FOUND). */
function outOfRangeTextFor(offset: number, totalLines: number): string {
  if (totalLines === 0) {
    return `Offset ${offset} is beyond end of file (0 lines total). The file is empty. Use edit to insert content.`;
  }
  return `Offset ${offset} is beyond end of file (${totalLines} lines total). Use offset=1 to read from the start, or offset=${totalLines} to read the last line.`;
}

/** The plugin's envelope for a window the shared read budget left unshown. */
function budgetExhaustedEnvelope(displayPath: string): string {
  return `<path>${displayPath}</path>\n<type>file</type>\n<content>\n[Read budget exhausted; this window is not shown. Re-read it on its own.]\n</content>`;
}

const ENVELOPE = /^<path>[^\n]*<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>$/u;

function extractBody(text: string): string {
  const match = ENVELOPE.exec(text);
  if (match === null)
    throw new Error(`not a native envelope: ${JSON.stringify(text.slice(0, 80))}`);
  return match[1]!;
}

function extractFooter(body: string): string {
  const separator = body.indexOf("\n\n");
  return separator === -1 ? body : body.slice(separator + 2);
}

interface OracleSingle {
  readonly text: string;
  readonly lines: FileTextLine[];
  readonly totalLines: number;
  readonly endLine: number;
  readonly truncatedByBytes: boolean;
  readonly footer: string;
}

/**
 * The single-window reference: upstream `buildWindow` + `formatReadOutput` with the upstream `read`
 * tool's byte-cap inference. Whole-file reads use the upstream defaults (`offset=1`, `limit=2000`).
 */
async function oracleSingleWindow(
  displayPath: string,
  normalized: string,
  request: NativeReadWindow | undefined,
): Promise<OracleSingle> {
  const offset = request?.offset ?? 1;
  const limit = request === undefined ? READ_LIMIT : Math.min(request.limit, READ_LIMIT);
  const outcome = await buildWindow(
    [normalized],
    { offset, limit, maxLineLength: READ_MAX_LINE_LENGTH, maxBytes: READ_MAX_BYTES },
    displayPath,
  );
  const endLine = outcome.lines.at(-1)?.number ?? Math.max(0, offset - 1);
  const truncatedByBytes = outcome.lines.length < limit && endLine < outcome.totalLines;
  const text = formatReadOutput(displayPath, {
    offset,
    lines: outcome.lines,
    totalLines: outcome.totalLines,
    ...(truncatedByBytes ? { truncatedByBytes: true as const } : {}),
  });
  const footer = extractFooter(extractBody(text));
  return {
    text,
    lines: outcome.lines,
    totalLines: outcome.totalLines,
    endLine,
    truncatedByBytes,
    footer,
  };
}

interface OracleWindow {
  readonly kind: "out-of-range" | "budget-exhausted" | "rendered";
  readonly text: string;
  readonly lines: FileTextLine[];
  readonly endLine: number;
  readonly footer: string;
  readonly truncatedByBytes: boolean;
  readonly truncatedByLines: boolean;
  readonly complete: boolean;
  readonly nextOffset: number | undefined;
}

/**
 * The multi-window reference: each window is rendered by the copied upstream renderer under the
 * plugin's documented shared 2000-line / 50 KB budget. The budget accounting is recomputed from the
 * oracle's returned lines, so it does not share any state with the module under test.
 */
async function oracleMultiWindow(
  displayPath: string,
  normalized: string,
  windows: readonly NativeReadWindow[],
): Promise<OracleWindow[]> {
  const totalLines = lineCountOf(normalized);
  let remainingLines = READ_LIMIT;
  let remainingBytes = READ_MAX_BYTES;
  const results: OracleWindow[] = [];

  for (const window of windows) {
    if (window.offset > totalLines && !(totalLines === 0 && window.offset === 1)) {
      results.push({
        kind: "out-of-range",
        text: outOfRangeTextFor(window.offset, totalLines),
        lines: [],
        endLine: window.offset - 1,
        footer: "",
        truncatedByBytes: false,
        truncatedByLines: false,
        complete: true,
        nextOffset: undefined,
      });
      continue;
    }
    if (remainingLines <= 0 || remainingBytes <= 0) {
      const cut = remainingLines <= 0 ? "lines" : "bytes";
      results.push({
        kind: "budget-exhausted",
        text: budgetExhaustedEnvelope(displayPath),
        lines: [],
        endLine: window.offset - 1,
        footer: "",
        truncatedByBytes: cut === "bytes",
        truncatedByLines: cut === "lines",
        complete: false,
        nextOffset: undefined,
      });
      continue;
    }
    const limit = Math.min(window.limit, remainingLines);
    const built = await buildWindow(
      [normalized],
      {
        offset: window.offset,
        limit,
        maxLineLength: READ_MAX_LINE_LENGTH,
        maxBytes: remainingBytes,
      },
      displayPath,
    );
    const endLine = built.lines.at(-1)?.number ?? Math.max(0, window.offset - 1);
    const truncatedByBytes = built.lines.length < limit && endLine < built.totalLines;
    const requestedCount = Math.min(window.limit, Math.max(0, totalLines - (window.offset - 1)));
    const truncatedByLines = !truncatedByBytes && built.lines.length < requestedCount;
    const text = formatReadOutput(displayPath, {
      offset: window.offset,
      lines: built.lines,
      totalLines: built.totalLines,
      ...(truncatedByBytes ? { truncatedByBytes: true as const } : {}),
    });
    const footer = extractFooter(extractBody(text));
    const bytesUsed = built.lines.reduce(
      (sum, line, index) => sum + lineByteSize(line.text, index),
      0,
    );
    remainingLines -= built.lines.length;
    remainingBytes -= bytesUsed;
    results.push({
      kind: "rendered",
      text,
      lines: built.lines,
      endLine,
      footer,
      truncatedByBytes,
      truncatedByLines,
      complete: !truncatedByBytes && !truncatedByLines,
      nextOffset: endLine < totalLines ? endLine + 1 : undefined,
    });
  }
  return results;
}

function expectedWindowResult(window: NativeReadWindow, oracle: OracleWindow): NativeWindowResult {
  return {
    window,
    lines: oracle.lines,
    endLine: oracle.endLine,
    footer: oracle.footer,
    text: oracle.text,
    outOfRange: oracle.kind === "out-of-range",
    budgetExhausted: oracle.kind === "budget-exhausted",
    truncatedByBytes: oracle.truncatedByBytes,
    truncatedByLines: oracle.truncatedByLines,
    complete: oracle.complete,
    ...(oracle.nextOffset === undefined ? {} : { nextOffset: oracle.nextOffset }),
  };
}

/** Structural invariants every page obeys, independent of the oracle's rendering. */
function expectPageInvariants(
  page: NativeReadPage,
  requested: readonly NativeReadWindow[],
  normalized: string,
  displayPath: string,
): void {
  const totalLines = lineCountOf(normalized);
  expect(page.totalLines).toBe(totalLines);
  expect(page.windows).toHaveLength(requested.length);
  const pageLines: readonly NativeReadLine[] = page.lines;
  expect(pageLines).toEqual(page.windows.flatMap((result) => [...result.lines]));
  expect(pageLines.length).toBeLessThanOrEqual(NATIVE_READ_MAX_LINES);

  const multi = requested.length > 1;
  const firstOffset = requested[0]!.offset;
  const single = requested.length === 1 ? page.windows[0] : undefined;
  const shownRange =
    !multi && single !== undefined && single.lines.length > 0
      ? { startLine: single.window.offset, endLine: single.endLine }
      : undefined;
  expect(page.shownRange).toEqual(shownRange);
  expect(page.offset).toBe(multi ? firstOffset : (shownRange?.startLine ?? firstOffset));
  const nextOffset =
    !multi && single !== undefined && single.endLine < totalLines ? single.endLine + 1 : undefined;
  expect(page.nextOffset).toBe(nextOffset);
  expect(page.complete).toBe(page.windows.every((result) => result.complete));

  let totalWindowBytes = 0;
  for (const [index, result] of page.windows.entries()) {
    expect(result.window).toEqual(requested[index]);
    expect(result.endLine).toBe(
      result.lines.length > 0
        ? result.window.offset + result.lines.length - 1
        : result.window.offset - 1,
    );
    result.lines.forEach((line, lineIndex) => {
      expect(line.number).toBe(result.window.offset + lineIndex);
      expect(line.text.length).toBeLessThanOrEqual(
        NATIVE_READ_MAX_LINE_LENGTH + "... (line truncated to 2000 chars)".length,
      );
    });
    expect(result.complete).toBe(!result.truncatedByBytes && !result.truncatedByLines);
    const windowBytes = result.lines.reduce(
      (sum, line, lineIndex) => sum + lineByteSize(line.text, lineIndex),
      0,
    );
    expect(windowBytes).toBeLessThanOrEqual(NATIVE_READ_MAX_BYTES);
    totalWindowBytes += windowBytes;

    if (result.outOfRange || result.budgetExhausted) {
      expect(result.lines).toEqual([]);
      expect(result.nextOffset).toBeUndefined();
      expect(result.footer).toBe("");
    } else {
      expect(result.nextOffset).toBe(result.endLine < totalLines ? result.endLine + 1 : undefined);
    }
    if (result.outOfRange) {
      expect(result.budgetExhausted).toBe(false);
      expect(result.truncatedByBytes).toBe(false);
      expect(result.truncatedByLines).toBe(false);
      expect(result.complete).toBe(true);
      expect(result.text).toBe(outOfRangeTextFor(result.window.offset, totalLines));
    }
    if (result.budgetExhausted) {
      expect(result.outOfRange).toBe(false);
      expect(result.complete).toBe(false);
      expect(result.text).toBe(budgetExhaustedEnvelope(displayPath));
    }
  }
  expect(totalWindowBytes).toBeLessThanOrEqual(NATIVE_READ_MAX_BYTES);

  const firstCut = page.windows.find(
    (result) => result.truncatedByBytes || result.truncatedByLines,
  );
  expect(page.truncatedBy).toBe(
    firstCut === undefined ? undefined : firstCut.truncatedByBytes ? "bytes" : "lines",
  );
  expect(page.truncatedBy === undefined).toBe(page.complete);
}

// ---------------------------------------------------------------------------
// Case shapes and the three comparisons.
// ---------------------------------------------------------------------------
interface SingleCase {
  readonly name: string;
  readonly raw: string;
  readonly windows?: NativeReadWindow[];
}

interface MultiCase {
  readonly name: string;
  readonly raw: string;
  readonly windows: readonly NativeReadWindow[];
}

async function checkSingleCase(spec: SingleCase): Promise<void> {
  const normalized = normalizeLikeReadPipeline(spec.raw);
  const displayPath = `D:/fixture/${spec.name}.txt`;
  const totalLines = lineCountOf(normalized);
  const windows = spec.windows;
  const explicit = windows !== undefined && windows.length > 0;
  const requested: readonly NativeReadWindow[] = explicit
    ? windows
    : [{ offset: 1, limit: totalLines }];
  expect(requested).toHaveLength(1);
  const request = requested[0]!;
  // Out-of-range is a plugin-side rendering choice (upstream throws FS_NOT_FOUND); dedicated
  // tests cover it, so this oracle comparison only sees in-range windows.
  if (request.offset > totalLines && !(totalLines === 0 && request.offset === 1)) {
    throw new Error(`case ${spec.name} is out of range; use checkOutOfRangeCase`);
  }

  const oracle = await oracleSingleWindow(displayPath, normalized, explicit ? request : undefined);
  const page = renderNativeReadPage(displayPath, normalized, windows);

  expect(
    page.text,
    `${spec.name}: page text must be byte-identical to upstream formatReadOutput`,
  ).toBe(oracle.text);
  expect(page.totalLines).toBe(oracle.totalLines);
  expect(page.totalLines).toBe(totalLines);

  const requestedCount = explicit
    ? Math.min(request.limit, Math.max(0, totalLines - (request.offset - 1)))
    : totalLines;
  const truncatedByLines = !oracle.truncatedByBytes && oracle.lines.length < requestedCount;
  const expectedResult: NativeWindowResult = {
    window: request,
    lines: oracle.lines,
    endLine: oracle.endLine,
    footer: oracle.footer,
    text: oracle.text,
    outOfRange: false,
    budgetExhausted: false,
    truncatedByBytes: oracle.truncatedByBytes,
    truncatedByLines,
    complete: !oracle.truncatedByBytes && !truncatedByLines,
    ...(oracle.endLine < totalLines ? { nextOffset: oracle.endLine + 1 } : {}),
  };
  expect(page.windows).toHaveLength(1);
  expect(page.windows[0]).toEqual(expectedResult);

  const shownRange =
    oracle.lines.length > 0 ? { startLine: request.offset, endLine: oracle.endLine } : undefined;
  expect(page.shownRange).toEqual(shownRange);
  expect(page.offset).toBe(shownRange?.startLine ?? request.offset);
  expect(page.nextOffset).toBe(oracle.endLine < totalLines ? oracle.endLine + 1 : undefined);
  expect(page.lines).toEqual(oracle.lines);
  const expectedCut = oracle.truncatedByBytes ? "bytes" : truncatedByLines ? "lines" : undefined;
  expect(page.truncatedBy).toBe(expectedCut);
  expect(page.complete).toBe(expectedCut === undefined);
  expectPageInvariants(page, requested, normalized, displayPath);
}

function checkOutOfRangeCase(spec: SingleCase): void {
  const normalized = normalizeLikeReadPipeline(spec.raw);
  const displayPath = `D:/fixture/${spec.name}.txt`;
  const totalLines = lineCountOf(normalized);
  const windows = spec.windows!;
  expect(windows).toHaveLength(1);
  const request = windows[0]!;
  const expectedText = outOfRangeTextFor(request.offset, totalLines);
  const page = renderNativeReadPage(displayPath, normalized, windows);

  expect(page.text).toBe(expectedText);
  expect(page.totalLines).toBe(totalLines);
  expect(page.offset).toBe(request.offset);
  expect(page.shownRange).toBeUndefined();
  expect(page.nextOffset).toBeUndefined();
  expect(page.truncatedBy).toBeUndefined();
  expect(page.complete).toBe(true);
  expect(page.lines).toEqual([]);
  expect(page.windows).toEqual([
    {
      window: request,
      lines: [],
      endLine: request.offset - 1,
      footer: "",
      text: expectedText,
      outOfRange: true,
      budgetExhausted: false,
      truncatedByBytes: false,
      truncatedByLines: false,
      complete: true,
    },
  ]);
  expectPageInvariants(page, windows, normalized, displayPath);
}

async function checkMultiCase(spec: MultiCase): Promise<void> {
  const normalized = normalizeLikeReadPipeline(spec.raw);
  const displayPath = `D:/fixture/${spec.name}.txt`;
  const page = renderNativeReadPage(displayPath, normalized, spec.windows);
  const oracleWindows = await oracleMultiWindow(displayPath, normalized, spec.windows);

  expect(page.text, `${spec.name}: page text must equal the joined oracle blocks`).toBe(
    oracleWindows.map((oracle) => oracle.text).join("\n\n"),
  );
  expect(page.windows).toEqual(
    spec.windows.map((window, index) => expectedWindowResult(window, oracleWindows[index]!)),
  );
  expect(page.lines).toEqual(oracleWindows.flatMap((oracle) => [...oracle.lines]));
  expectPageInvariants(page, spec.windows, normalized, displayPath);
}

// ---------------------------------------------------------------------------
// Table-driven edge cases.
// ---------------------------------------------------------------------------
const THREE_LINES = "alpha\nbeta\ngamma\n";
const BIG_BYTES_TEXT = `${`0123456789`.repeat(10)}\n`.repeat(1000);
const BIG_LINES_TEXT = "row\n".repeat(2500);
const MIXED_BYTES_TEXT = `${`中文🚀`.repeat(20)}\n`.repeat(300);
const LONG_LINES_TEXT = `${`x`.repeat(2001)}\nshort\n${`z`.repeat(5000)}\n`;
const HUNDRED_TEXT =
  Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const TEN_TEXT = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const EXACT_BYTES_LINE = `c`.repeat(2000);
// 25 lines of 2000 chars + a 1175-char tail: 25*2000 + 1175 + 25 newlines = 51200 bytes exactly.
const EXACT_BYTES_TEXT = `${`${EXACT_BYTES_LINE}\n`.repeat(25)}${`d`.repeat(1175)}`;
const EXACT_BYTES_WITH_TAIL_TEXT = `${EXACT_BYTES_TEXT}\nthird`;
const MIXED_SHORT_TAIL_TEXT = `${`p`.repeat(100)}\n`.repeat(600) + `${`q`.repeat(10)}\n`.repeat(20);

const WHOLE_FILE_CASES: readonly SingleCase[] = [
  { name: "empty", raw: "" },
  { name: "single-line-no-newline", raw: "only line" },
  { name: "single-line-trailing-newline", raw: "only line\n" },
  { name: "three-lines-trailing-newline", raw: "alpha\nbeta\ngamma\n" },
  { name: "three-lines-no-trailing-newline", raw: "alpha\nbeta\ngamma" },
  { name: "leading-blank-lines", raw: "\n\nalpha\n" },
  { name: "consecutive-blank-lines", raw: "a\n\n\nb\n\nc\n" },
  { name: "only-blank-lines", raw: "\n\n\n" },
  { name: "trailing-blank-line", raw: "a\n\n" },
  { name: "crlf-raw-normalized", raw: "\uFEFFalpha\r\nbeta\r\n\r\ngamma\r\n" },
  { name: "lone-cr-raw-normalized", raw: "a\rb\r\r\nc" },
  { name: "line-exactly-2000-chars", raw: `${`y`.repeat(2000)}\nsecond\n` },
  { name: "line-2001-chars", raw: `${`x`.repeat(2001)}\nsecond\n` },
  { name: "line-5000-chars-no-newline", raw: `z`.repeat(5000) },
  { name: "long-lines-mixed", raw: LONG_LINES_TEXT },
  { name: "long-emoji-line", raw: `${`🚀`.repeat(1001)}\n` },
  { name: "big-bytes-1000-lines", raw: BIG_BYTES_TEXT },
  { name: "big-lines-2500", raw: BIG_LINES_TEXT },
  { name: "exactly-2000-lines", raw: "row\n".repeat(2000) },
  { name: "exactly-2001-lines", raw: "row\n".repeat(2001) },
  { name: "multibyte-300-lines", raw: MIXED_BYTES_TEXT },
  { name: "byte-cap-exact-51200-two-lines", raw: EXACT_BYTES_TEXT },
  { name: "byte-cap-exact-51200-plus-third-line", raw: EXACT_BYTES_WITH_TAIL_TEXT },
  { name: "single-line-60000-chars-truncated-then-fits", raw: `a`.repeat(60000) },
  { name: "empty-windows-array", raw: "alpha\nbeta\n", windows: [] },
];

const SINGLE_WINDOW_CASES: readonly SingleCase[] = [
  { name: "empty-offset-1-limit-1", raw: "", windows: [{ offset: 1, limit: 1 }] },
  { name: "empty-offset-1-limit-5", raw: "", windows: [{ offset: 1, limit: 5 }] },
  { name: "empty-offset-1-limit-2000", raw: "", windows: [{ offset: 1, limit: 2000 }] },
  { name: "empty-windows-empty", raw: "", windows: [] },
  { name: "single-line-limit-1", raw: "only line", windows: [{ offset: 1, limit: 1 }] },
  { name: "single-line-limit-5", raw: "only line", windows: [{ offset: 1, limit: 5 }] },
  { name: "three-lines-first-line", raw: THREE_LINES, windows: [{ offset: 1, limit: 1 }] },
  { name: "three-lines-middle", raw: THREE_LINES, windows: [{ offset: 2, limit: 1 }] },
  { name: "three-lines-last", raw: THREE_LINES, windows: [{ offset: 3, limit: 1 }] },
  { name: "three-lines-extends-past-eof", raw: THREE_LINES, windows: [{ offset: 3, limit: 10 }] },
  { name: "three-lines-whole-range", raw: THREE_LINES, windows: [{ offset: 1, limit: 3 }] },
  { name: "three-lines-wide-limit", raw: THREE_LINES, windows: [{ offset: 1, limit: 2000 }] },
  { name: "three-lines-windows-empty", raw: THREE_LINES, windows: [] },
  { name: "long-mixed-line-1", raw: LONG_LINES_TEXT, windows: [{ offset: 1, limit: 1 }] },
  { name: "long-mixed-line-2", raw: LONG_LINES_TEXT, windows: [{ offset: 2, limit: 1 }] },
  { name: "long-mixed-line-3", raw: LONG_LINES_TEXT, windows: [{ offset: 3, limit: 1 }] },
  { name: "long-mixed-line-2-3", raw: LONG_LINES_TEXT, windows: [{ offset: 2, limit: 2 }] },
  { name: "long-single-5000", raw: `z`.repeat(5000), windows: [{ offset: 1, limit: 1 }] },
  {
    name: "exact-2000-char-line",
    raw: `${`y`.repeat(2000)}\nsecond\n`,
    windows: [{ offset: 1, limit: 1 }],
  },
  { name: "big-bytes-window-10", raw: BIG_BYTES_TEXT, windows: [{ offset: 1, limit: 10 }] },
  { name: "big-bytes-window-1000", raw: BIG_BYTES_TEXT, windows: [{ offset: 1, limit: 1000 }] },
  { name: "big-bytes-window-2000", raw: BIG_BYTES_TEXT, windows: [{ offset: 1, limit: 2000 }] },
  { name: "big-bytes-window-2001", raw: BIG_BYTES_TEXT, windows: [{ offset: 1, limit: 2001 }] },
  { name: "big-bytes-offset-500", raw: BIG_BYTES_TEXT, windows: [{ offset: 500, limit: 1000 }] },
  { name: "big-bytes-offset-507", raw: BIG_BYTES_TEXT, windows: [{ offset: 507, limit: 10 }] },
  { name: "big-bytes-offset-900", raw: BIG_BYTES_TEXT, windows: [{ offset: 900, limit: 2000 }] },
  { name: "big-bytes-last-line", raw: BIG_BYTES_TEXT, windows: [{ offset: 1000, limit: 1 }] },
  { name: "big-lines-window-2000", raw: BIG_LINES_TEXT, windows: [{ offset: 1, limit: 2000 }] },
  { name: "big-lines-window-2500", raw: BIG_LINES_TEXT, windows: [{ offset: 1, limit: 2500 }] },
  { name: "big-lines-window-1999", raw: BIG_LINES_TEXT, windows: [{ offset: 1, limit: 1999 }] },
  {
    name: "big-lines-offset-2-limit-1999",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 2, limit: 1999 }],
  },
  {
    name: "big-lines-offset-2-limit-2000",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 2, limit: 2000 }],
  },
  {
    name: "big-lines-offset-100-limit-50",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 100, limit: 50 }],
  },
  {
    name: "big-lines-offset-600-limit-2000",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 600, limit: 2000 }],
  },
  {
    name: "big-lines-offset-600-limit-2500",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 600, limit: 2500 }],
  },
  {
    name: "big-lines-offset-1000-limit-1500",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 1000, limit: 1500 }],
  },
  {
    name: "big-lines-offset-2001-limit-100",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 2001, limit: 100 }],
  },
  {
    name: "big-lines-offset-2001-limit-2000",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 2001, limit: 2000 }],
  },
  {
    name: "big-lines-offset-2499-limit-5",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 2499, limit: 5 }],
  },
  {
    name: "big-lines-offset-2500-limit-10",
    raw: BIG_LINES_TEXT,
    windows: [{ offset: 2500, limit: 10 }],
  },
  { name: "big-lines-first-line-only", raw: BIG_LINES_TEXT, windows: [{ offset: 1, limit: 1 }] },
  { name: "mixed-bytes-window-1000", raw: MIXED_BYTES_TEXT, windows: [{ offset: 1, limit: 1000 }] },
  { name: "mixed-bytes-window-2000", raw: MIXED_BYTES_TEXT, windows: [{ offset: 1, limit: 2000 }] },
  { name: "mixed-bytes-offset-100", raw: MIXED_BYTES_TEXT, windows: [{ offset: 100, limit: 50 }] },
  { name: "mixed-bytes-offset-200", raw: MIXED_BYTES_TEXT, windows: [{ offset: 200, limit: 200 }] },
  {
    name: "exactly-2000-lines-window",
    raw: "row\n".repeat(2000),
    windows: [{ offset: 1, limit: 2000 }],
  },
  {
    name: "exactly-2000-lines-last-line",
    raw: "row\n".repeat(2000),
    windows: [{ offset: 2000, limit: 1 }],
  },
  {
    name: "exactly-2001-lines-window",
    raw: "row\n".repeat(2001),
    windows: [{ offset: 1, limit: 2000 }],
  },
  {
    name: "exactly-2001-lines-last-line",
    raw: "row\n".repeat(2001),
    windows: [{ offset: 2001, limit: 1 }],
  },
  { name: "exact-bytes-window-2", raw: EXACT_BYTES_TEXT, windows: [{ offset: 1, limit: 2 }] },
  { name: "exact-bytes-window-1", raw: EXACT_BYTES_TEXT, windows: [{ offset: 1, limit: 1 }] },
  { name: "exact-bytes-line-2", raw: EXACT_BYTES_TEXT, windows: [{ offset: 2, limit: 1 }] },
  { name: "exact-bytes-window-3", raw: EXACT_BYTES_TEXT, windows: [{ offset: 1, limit: 3 }] },
  {
    name: "exact-bytes-tail-window-2",
    raw: EXACT_BYTES_WITH_TAIL_TEXT,
    windows: [{ offset: 1, limit: 2 }],
  },
  {
    name: "exact-bytes-tail-line-3",
    raw: EXACT_BYTES_WITH_TAIL_TEXT,
    windows: [{ offset: 3, limit: 1 }],
  },
  {
    name: "single-line-60000-chars-window",
    raw: `a`.repeat(60000),
    windows: [{ offset: 1, limit: 1 }],
  },
];

const OUT_OF_RANGE_CASES: readonly SingleCase[] = [
  { name: "nonempty-offset-past-eof-by-one", raw: THREE_LINES, windows: [{ offset: 4, limit: 5 }] },
  { name: "nonempty-offset-far-past-eof", raw: THREE_LINES, windows: [{ offset: 100, limit: 5 }] },
  { name: "one-line-offset-2", raw: "only line", windows: [{ offset: 2, limit: 1 }] },
  { name: "empty-offset-2", raw: "", windows: [{ offset: 2, limit: 5 }] },
  { name: "empty-offset-100", raw: "", windows: [{ offset: 100, limit: 1 }] },
];

const MULTI_WINDOW_CASES: readonly MultiCase[] = [
  {
    name: "two-windows-within-budget",
    raw: TEN_TEXT,
    windows: [
      { offset: 1, limit: 2 },
      { offset: 8, limit: 3 },
    ],
  },
  {
    name: "windows-unsorted",
    raw: TEN_TEXT,
    windows: [
      { offset: 8, limit: 2 },
      { offset: 1, limit: 3 },
    ],
  },
  {
    name: "window-extends-past-eof",
    raw: TEN_TEXT,
    windows: [
      { offset: 1, limit: 8 },
      { offset: 8, limit: 10 },
    ],
  },
  {
    name: "overlapping-windows",
    raw: TEN_TEXT,
    windows: [
      { offset: 1, limit: 5 },
      { offset: 3, limit: 5 },
    ],
  },
  {
    name: "duplicate-windows",
    raw: TEN_TEXT,
    windows: [
      { offset: 2, limit: 3 },
      { offset: 2, limit: 3 },
    ],
  },
  {
    name: "out-of-range-second-window",
    raw: TEN_TEXT,
    windows: [
      { offset: 1, limit: 5 },
      { offset: 100, limit: 5 },
    ],
  },
  {
    name: "out-of-range-first-window",
    raw: TEN_TEXT,
    windows: [
      { offset: 50, limit: 5 },
      { offset: 2, limit: 3 },
    ],
  },
  {
    name: "all-windows-out-of-range",
    raw: TEN_TEXT,
    windows: [
      { offset: 20, limit: 5 },
      { offset: 30, limit: 5 },
    ],
  },
  {
    name: "empty-file-two-windows",
    raw: "",
    windows: [
      { offset: 1, limit: 5 },
      { offset: 1, limit: 5 },
    ],
  },
  {
    name: "empty-file-then-out-of-range",
    raw: "",
    windows: [
      { offset: 1, limit: 5 },
      { offset: 2, limit: 5 },
    ],
  },
  {
    name: "line-budget-cut-second-window",
    raw: BIG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 1500 },
      { offset: 1501, limit: 1000 },
    ],
  },
  {
    name: "budget-exhausted-second-window",
    raw: BIG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 2000 },
      { offset: 2001, limit: 10 },
    ],
  },
  {
    name: "budget-exhausted-three-windows",
    raw: BIG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 2000 },
      { offset: 2001, limit: 10 },
      { offset: 1, limit: 1 },
    ],
  },
  {
    name: "first-window-over-limit-cap",
    raw: BIG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 2500 },
      { offset: 1, limit: 5 },
    ],
  },
  {
    name: "out-of-range-precedence-over-exhausted-budget",
    raw: BIG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 2000 },
      { offset: 2501, limit: 5 },
    ],
  },
  {
    name: "out-of-range-then-exhausted-in-range-window",
    raw: BIG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 2000 },
      { offset: 2501, limit: 5 },
      { offset: 1, limit: 1 },
    ],
  },
  {
    name: "sixteen-windows",
    raw: HUNDRED_TEXT,
    windows: Array.from({ length: 16 }, (_, index) => ({ offset: index * 5 + 1, limit: 3 })),
  },
  {
    name: "sixteen-windows-shared-budget",
    raw: BIG_LINES_TEXT,
    windows: Array.from({ length: 16 }, (_, index) => ({ offset: index * 200 + 1, limit: 200 })),
  },
  {
    name: "byte-budget-cut-second-window",
    raw: BIG_BYTES_TEXT,
    windows: [
      { offset: 1, limit: 600 },
      { offset: 700, limit: 100 },
    ],
  },
  {
    name: "byte-budget-repeated-zero-line",
    raw: BIG_BYTES_TEXT,
    windows: [
      { offset: 1, limit: 600 },
      { offset: 700, limit: 10 },
      { offset: 800, limit: 10 },
    ],
  },
  {
    name: "byte-budget-exact-then-exhausted",
    raw: EXACT_BYTES_WITH_TAIL_TEXT,
    windows: [
      { offset: 1, limit: 2 },
      { offset: 3, limit: 1 },
    ],
  },
  {
    name: "byte-budget-zero-line-then-recover",
    raw: MIXED_SHORT_TAIL_TEXT,
    windows: [
      { offset: 1, limit: 600 },
      { offset: 600, limit: 10 },
      { offset: 601, limit: 5 },
      { offset: 606, limit: 20 },
    ],
  },
  {
    name: "long-lines-across-windows",
    raw: LONG_LINES_TEXT,
    windows: [
      { offset: 1, limit: 2 },
      { offset: 3, limit: 2 },
    ],
  },
];

// ---------------------------------------------------------------------------
// Deterministic pseudo-random fuzzing.
// ---------------------------------------------------------------------------
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[randInt(rng, 0, values.length - 1)]!;
}

function randomShortLine(rng: () => number, index: number): string {
  const kind = randInt(rng, 0, 6);
  if (kind === 0) return "";
  if (kind === 1) return `line ${index + 1}`;
  if (kind === 2) return `x`.repeat(randInt(rng, 40, 120));
  if (kind === 3) return `中文🚀`.repeat(randInt(rng, 1, 40));
  if (kind === 4) return `a`.repeat(randInt(rng, 1, 20));
  if (kind === 5) return ` `.repeat(randInt(rng, 1, 8));
  return `row-${index + 1}-${`0123456789`.repeat(randInt(rng, 0, 3))}`;
}

function randomLongLine(rng: () => number, index: number): string {
  const kind = randInt(rng, 0, 4);
  if (kind === 0) return randomShortLine(rng, index);
  if (kind === 1) return `y`.repeat(1998 + randInt(rng, 0, 4));
  if (kind === 2) return `x`.repeat(2001 + randInt(rng, 0, 500));
  if (kind === 3) return `z`.repeat(randInt(rng, 4000, 6000));
  return `🚀`.repeat(randInt(rng, 900, 1001));
}

function randomRawText(rng: () => number): string {
  const shape = randInt(rng, 0, 9);
  let lines: string[];
  if (shape === 0) {
    lines = [];
  } else if (shape <= 2) {
    const count = randInt(rng, 1, 12);
    lines = Array.from({ length: count }, (_, index) => randomLongLine(rng, index));
  } else if (shape <= 5) {
    const count = randInt(rng, 13, 120);
    lines = Array.from({ length: count }, (_, index) => randomShortLine(rng, index));
  } else if (shape <= 7) {
    const count = randInt(rng, 1500, 2100);
    lines = Array.from({ length: count }, (_, index) => `r${index + 1}`);
  } else {
    const count = randInt(rng, 2400, 2600);
    lines = Array.from({ length: count }, (_, index) => `row-${index + 1}`);
  }
  const trailing = lines.length > 0 && rng() < 0.5;
  let text = lines.join("\n") + (trailing ? "\n" : "");
  // Exercise the pipeline's normalization contract: raw CRLF, lone CR, and a leading BOM.
  const endingRoll = rng();
  if (endingRoll < 0.15) text = text.replace(/\n/g, "\r\n");
  else if (endingRoll < 0.25) text = text.replace(/\n/g, "\r");
  if (rng() < 0.1) text = `\uFEFF${text}`;
  return text;
}

function randomWindow(rng: () => number, totalLines: number): NativeReadWindow {
  const roll = rng();
  const offset =
    roll < 0.1
      ? totalLines + randInt(rng, 1, 5)
      : roll < 0.2
        ? 1
        : randInt(rng, 1, Math.max(1, totalLines + 2));
  const limit = pick(rng, [1, 2, 5, 10, 50, 1999, 2000, 2001, 2500, randInt(rng, 1, 2500)]);
  return { offset, limit };
}

describe("native read renderer — upstream oracle equivalence", () => {
  it("keeps the upstream caps", () => {
    expect(NATIVE_READ_MAX_LINES).toBe(READ_LIMIT);
    expect(NATIVE_READ_MAX_LINE_LENGTH).toBe(READ_MAX_LINE_LENGTH);
    expect(NATIVE_READ_MAX_BYTES).toBe(READ_MAX_BYTES);
  });

  describe("whole-file reads", () => {
    for (const spec of WHOLE_FILE_CASES) {
      it(spec.name, async () => {
        await checkSingleCase(spec);
      });
    }
  });

  describe("explicit single windows", () => {
    for (const spec of SINGLE_WINDOW_CASES) {
      it(spec.name, async () => {
        await checkSingleCase(spec);
      });
    }
  });

  describe("out-of-range windows", () => {
    for (const spec of OUT_OF_RANGE_CASES) {
      it(spec.name, () => {
        checkOutOfRangeCase(spec);
      });
    }
  });

  describe("multi-window shared budget", () => {
    for (const spec of MULTI_WINDOW_CASES) {
      it(spec.name, async () => {
        await checkMultiCase(spec);
      });
    }
  });

  describe("deterministic random fuzz", () => {
    it("single-window and whole-file cases match the oracle", async () => {
      const rng = mulberry32(0x5eed);
      for (let index = 0; index < 100; index += 1) {
        const raw = randomRawText(rng);
        const normalized = normalizeLikeReadPipeline(raw);
        const totalLines = lineCountOf(normalized);
        const modeRoll = rng();
        const windows: NativeReadWindow[] | undefined =
          modeRoll < 0.3 ? undefined : modeRoll < 0.4 ? [] : [randomWindow(rng, totalLines)];
        const spec: SingleCase = {
          name: `random-single-${index}`,
          raw,
          ...(windows === undefined ? {} : { windows }),
        };
        const first = windows?.[0];
        if (
          first !== undefined &&
          first.offset > totalLines &&
          !(totalLines === 0 && first.offset === 1)
        ) {
          checkOutOfRangeCase(spec);
        } else {
          await checkSingleCase(spec);
        }
      }
    });

    it("multi-window cases match the composed oracle", async () => {
      const rng = mulberry32(0xfeed);
      for (let index = 0; index < 60; index += 1) {
        const raw = randomRawText(rng);
        const normalized = normalizeLikeReadPipeline(raw);
        const totalLines = lineCountOf(normalized);
        const count = randInt(rng, 2, 5);
        const windows =
          index % 3 === 0
            ? [
                { offset: 1, limit: pick(rng, [500, 1000, 1500, 2000]) },
                { offset: 1, limit: pick(rng, [500, 1000, 1500, 2000]) },
                { offset: 1, limit: pick(rng, [1, 10, 500]) },
              ]
            : Array.from({ length: count }, () => randomWindow(rng, totalLines));
        await checkMultiCase({ name: `random-multi-${index}`, raw, windows });
      }
    });
  });
  describe("explicit branch expectations (guards the oracle itself)", () => {
    const DISPLAY_PATH = "D:/fixture/branch.txt";

    it("caps a whole-file byte-overflow read at 506 lines of BIG_BYTES_TEXT", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, BIG_BYTES_TEXT, undefined);
      expect(page.lines).toHaveLength(506);
      expect(page.shownRange).toEqual({ startLine: 1, endLine: 506 });
      expect(page.nextOffset).toBe(507);
      expect(page.truncatedBy).toBe("bytes");
      expect(page.complete).toBe(false);
      expect(page.windows[0]!.footer).toBe(
        "(Output capped. Showing lines 1-506. Use offset=507 to continue.)",
      );
    });

    it("caps a whole-file 2500-line read at 2000 lines", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, BIG_LINES_TEXT, undefined);
      expect(page.lines).toHaveLength(2000);
      expect(page.shownRange).toEqual({ startLine: 1, endLine: 2000 });
      expect(page.nextOffset).toBe(2001);
      expect(page.truncatedBy).toBe("lines");
      expect(page.complete).toBe(false);
      expect(page.windows[0]!.footer).toBe(
        "(Showing lines 1-2000 of 2500. Use offset=2001 to continue.)",
      );
    });

    it("reports a byte-truncated zero-line window as capped at offset-1", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, BIG_BYTES_TEXT, [
        { offset: 1, limit: 600 },
        { offset: 700, limit: 1 },
      ]);
      expect(page.windows[0]!.lines).toHaveLength(506);
      expect(page.windows[1]!.lines).toEqual([]);
      expect(page.windows[1]!.truncatedByBytes).toBe(true);
      expect(page.windows[1]!.endLine).toBe(699);
      expect(page.windows[1]!.nextOffset).toBe(700);
      expect(page.windows[1]!.footer).toBe(
        "(Output capped. Showing lines 700-699. Use offset=700 to continue.)",
      );
      expect(page.shownRange).toBeUndefined();
      expect(page.nextOffset).toBeUndefined();
      expect(page.truncatedBy).toBe("bytes");
      expect(page.complete).toBe(false);
    });

    it("completes an explicit window that ends before EOF and names the continuation", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, TEN_TEXT, [{ offset: 2, limit: 3 }]);
      expect(page.shownRange).toEqual({ startLine: 2, endLine: 4 });
      expect(page.nextOffset).toBe(5);
      expect(page.truncatedBy).toBeUndefined();
      expect(page.complete).toBe(true);
      expect(page.windows[0]!.footer).toBe("(Showing lines 2-4 of 10. Use offset=5 to continue.)");
    });

    it("reports an empty whole-file read as complete with the end-of-file footer", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, "", undefined);
      expect(page.text).toBe(
        "<path>D:/fixture/branch.txt</path>\n<type>file</type>\n<content>\n(End of file - total 0 lines)\n</content>",
      );
      expect(page.totalLines).toBe(0);
      expect(page.offset).toBe(1);
      expect(page.shownRange).toBeUndefined();
      expect(page.nextOffset).toBeUndefined();
      expect(page.complete).toBe(true);
    });

    it("charges shared line budget across windows and leaves the tail unshown", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, BIG_LINES_TEXT, [
        { offset: 1, limit: 1500 },
        { offset: 1501, limit: 1000 },
      ]);
      expect(page.windows[0]!.lines).toHaveLength(1500);
      expect(page.windows[1]!.lines).toHaveLength(500);
      expect(page.windows[1]!.endLine).toBe(2000);
      expect(page.windows[1]!.truncatedByLines).toBe(true);
      expect(page.windows[1]!.complete).toBe(false);
      expect(page.windows[1]!.footer).toBe(
        "(Showing lines 1501-2000 of 2500. Use offset=2001 to continue.)",
      );
      expect(page.truncatedBy).toBe("lines");
      expect(page.complete).toBe(false);
      expect(page.shownRange).toBeUndefined();
      expect(page.nextOffset).toBeUndefined();
    });

    it("leaves windows after the line budget exhausted unshown", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, BIG_LINES_TEXT, [
        { offset: 1, limit: 2000 },
        { offset: 2001, limit: 10 },
      ]);
      expect(page.windows[0]!.lines).toHaveLength(2000);
      expect(page.windows[1]!.budgetExhausted).toBe(true);
      expect(page.windows[1]!.lines).toEqual([]);
      expect(page.windows[1]!.truncatedByLines).toBe(true);
      expect(page.windows[1]!.text).toBe(
        "<path>D:/fixture/branch.txt</path>\n<type>file</type>\n<content>\n[Read budget exhausted; this window is not shown. Re-read it on its own.]\n</content>",
      );
      expect(page.truncatedBy).toBe("lines");
      expect(page.complete).toBe(false);
    });

    it("reports an out-of-range window as out-of-range even when the budget is gone", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, BIG_LINES_TEXT, [
        { offset: 1, limit: 2000 },
        { offset: 2501, limit: 5 },
        { offset: 1, limit: 1 },
      ]);
      expect(page.windows[1]!.outOfRange).toBe(true);
      expect(page.windows[1]!.budgetExhausted).toBe(false);
      expect(page.windows[1]!.text).toBe(
        "Offset 2501 is beyond end of file (2500 lines total). Use offset=1 to read from the start, or offset=2500 to read the last line.",
      );
      expect(page.windows[2]!.budgetExhausted).toBe(true);
      expect(page.windows[2]!.truncatedByLines).toBe(true);
      expect(page.truncatedBy).toBe("lines");
      expect(page.complete).toBe(false);
    });

    it("charges shared byte budget across windows and recovers a short line after a zero-line cut", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, MIXED_SHORT_TAIL_TEXT, [
        { offset: 1, limit: 600 },
        { offset: 600, limit: 10 },
        { offset: 601, limit: 5 },
        { offset: 606, limit: 20 },
      ]);
      expect(page.windows[0]!.lines).toHaveLength(506);
      expect(page.windows[0]!.truncatedByBytes).toBe(true);
      expect(page.windows[1]!.lines).toEqual([]);
      expect(page.windows[1]!.truncatedByBytes).toBe(true);
      expect(page.windows[1]!.endLine).toBe(599);
      expect(page.windows[2]!.lines).toHaveLength(5);
      expect(page.windows[2]!.complete).toBe(true);
      expect(page.windows[3]!.lines).toHaveLength(3);
      expect(page.windows[3]!.endLine).toBe(608);
      expect(page.windows[3]!.truncatedByBytes).toBe(true);
      expect(page.windows[3]!.footer).toBe(
        "(Output capped. Showing lines 606-608. Use offset=609 to continue.)",
      );
      expect(page.truncatedBy).toBe("bytes");
      expect(page.complete).toBe(false);
    });

    it("reports the exact 50 KB boundary as complete and the next byte as capped", () => {
      const exact = renderNativeReadPage(DISPLAY_PATH, EXACT_BYTES_TEXT, undefined);
      expect(exact.totalLines).toBe(26);
      expect(exact.lines).toHaveLength(26);
      expect(exact.complete).toBe(true);
      expect(exact.truncatedBy).toBeUndefined();
      expect(exact.windows[0]!.footer).toBe("(End of file - total 26 lines)");

      const over = renderNativeReadPage(DISPLAY_PATH, EXACT_BYTES_WITH_TAIL_TEXT, undefined);
      expect(over.totalLines).toBe(27);
      expect(over.lines).toHaveLength(26);
      expect(over.complete).toBe(false);
      expect(over.truncatedBy).toBe("bytes");
      expect(over.nextOffset).toBe(27);
      expect(over.windows[0]!.footer).toBe(
        "(Output capped. Showing lines 1-26. Use offset=27 to continue.)",
      );
    });

    it("truncates an over-long line to 2000 chars before byte accounting", () => {
      const page = renderNativeReadPage(DISPLAY_PATH, `a`.repeat(60000), undefined);
      expect(page.lines).toHaveLength(1);
      expect(page.lines[0]!.text).toHaveLength(2034);
      expect(page.complete).toBe(true);
      expect(page.truncatedBy).toBeUndefined();
    });
  });
});
