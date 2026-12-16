/**
 * Native-format read rendering: the page `outputFormat: "native"` returns.
 *
 * WHY this mirrors the host's own renderer: the format exists so a native-format read is
 * indistinguishable from the built-in `read` (`@deepseek-ai/dsh-tool-fs`, `read-render.ts`).
 * The envelope, `N: text` rows, 2000-character line truncation, 50 KB numbered-line cap and
 * the three footer sentences are therefore copied from that module rather than redesigned.
 * What differs is only the input: the plugin's own strict-UTF-8 admission (BOM stripped,
 * CRLF→LF) supplies the text, and `windows` renders one native page per requested range
 * under one shared 2000-line / 50 KB budget.
 *
 * @module dsh-hashline-edit/tools/read-native
 */
import { visLines } from "../../src/utils.js";

/** Default and maximum number of lines one native page renders (`READ_LIMIT` upstream). */
export const NATIVE_READ_MAX_LINES = 2000;
/** Maximum characters one rendered line carries before truncation (`READ_MAX_LINE_LENGTH`). */
export const NATIVE_READ_MAX_LINE_LENGTH = 2000;
/** Maximum bytes the numbered lines of one page carry (`READ_MAX_BYTES`). */
export const NATIVE_READ_MAX_BYTES = 50 * 1024;

/** One numbered line of a native page. */
export interface NativeReadLine {
  readonly number: number;
  readonly text: string;
}

/** One requested 1-based offset/limit window. */
export interface NativeReadWindow {
  readonly offset: number;
  readonly limit: number;
}

/** What one requested window became. */
export interface NativeWindowResult {
  readonly window: NativeReadWindow;
  readonly lines: readonly NativeReadLine[];
  /** Last rendered file line; `offset - 1` when the window rendered none. */
  readonly endLine: number;
  readonly footer: string;
  /** The model-facing block: a native envelope, or the out-of-range message. */
  readonly text: string;
  readonly outOfRange: boolean;
  readonly budgetExhausted: boolean;
  readonly truncatedByBytes: boolean;
  readonly truncatedByLines: boolean;
  readonly complete: boolean;
  readonly nextOffset?: number;
}

/** One rendered native page: the model-facing text plus its structured projection. */
export interface NativeReadPage {
  readonly text: string;
  readonly totalLines: number;
  readonly offset: number;
  readonly shownRange?: { readonly startLine: number; readonly endLine: number };
  readonly nextOffset?: number;
  readonly truncatedBy?: "lines" | "bytes";
  readonly complete: boolean;
  /** Every line rendered across the page's windows, in window order. */
  readonly lines: readonly NativeReadLine[];
  readonly windows: readonly NativeWindowResult[];
}

/** Truncate one over-long line exactly as the host read does. */
function truncateLine(line: string, maxLineLength: number): string {
  return line.length > maxLineLength
    ? `${line.substring(0, maxLineLength)}... (line truncated to ${maxLineLength} chars)`
    : line;
}

/** Byte size of one rendered line, including the newline that joins it to the previous line. */
function lineByteSize(line: string, currentLineCount: number): number {
  return Buffer.byteLength(line, "utf8") + (currentLineCount > 0 ? 1 : 0);
}

/** The footer the host read prints for one window's shown range. */
function nativeFooter(
  offset: number,
  endLine: number,
  totalLines: number,
  truncatedByBytes: boolean,
): string {
  if (truncatedByBytes) {
    return `(Output capped. Showing lines ${offset}-${endLine}. Use offset=${endLine + 1} to continue.)`;
  }
  if (endLine < totalLines) {
    return `(Showing lines ${offset}-${endLine} of ${totalLines}. Use offset=${endLine + 1} to continue.)`;
  }
  return `(End of file - total ${totalLines} lines)`;
}

/** One native envelope: `<path>`, `<type>`, `<content>` around the numbered lines and footer. */
function nativeEnvelope(
  displayPath: string,
  lines: readonly NativeReadLine[],
  footer: string,
): string {
  const body =
    lines.length > 0
      ? `${lines.map((line) => `${line.number}: ${line.text}`).join("\n")}\n\n${footer}`
      : footer;
  return `<path>${displayPath}</path>\n<type>file</type>\n<content>\n${body}\n</content>`;
}

/** The out-of-range message a window past EOF renders (the wording served/verbatim pages use). */
function outOfRangeText(offset: number, totalLines: number): string {
  if (totalLines === 0) {
    return `Offset ${offset} is beyond end of file (0 lines total). The file is empty. Use edit to insert content.`;
  }
  return `Offset ${offset} is beyond end of file (${totalLines} lines total). Use offset=1 to read from the start, or offset=${totalLines} to read the last line.`;
}

const BUDGET_EXHAUSTED_BODY =
  "[Read budget exhausted; this window is not shown. Re-read it on its own.]";

/**
 * Render one native-format page.
 * @param displayPath - canonical path rendered inside `<path>` (the host read's `processPath`).
 * @param normalized - the file's decoded, BOM-stripped, LF-normalized text.
 * @param windows - requested offset/limit windows; absent (or empty) reads the whole file.
 */
export function renderNativeReadPage(
  displayPath: string,
  normalized: string,
  windows: readonly NativeReadWindow[] | undefined,
): NativeReadPage {
  const allLines = visLines(normalized);
  const totalLines = allLines.length;
  const wholeFile = windows === undefined || windows.length === 0;
  const requested: readonly NativeReadWindow[] = wholeFile
    ? [{ offset: 1, limit: totalLines }]
    : windows;
  let remainingLines = NATIVE_READ_MAX_LINES;
  let remainingBytes = NATIVE_READ_MAX_BYTES;
  let firstCut: "lines" | "bytes" | undefined;
  const results: NativeWindowResult[] = [];
  const renderedLines: NativeReadLine[] = [];

  for (const window of requested) {
    const { offset, limit } = window;
    if (offset > totalLines && !(totalLines === 0 && offset === 1)) {
      results.push({
        window,
        lines: [],
        endLine: offset - 1,
        footer: "",
        text: outOfRangeText(offset, totalLines),
        outOfRange: true,
        budgetExhausted: false,
        truncatedByBytes: false,
        truncatedByLines: false,
        complete: true,
      });
      continue;
    }
    if (remainingLines <= 0 || remainingBytes <= 0) {
      const cut = remainingLines <= 0 ? "lines" : "bytes";
      if (firstCut === undefined) firstCut = cut;
      results.push({
        window,
        lines: [],
        endLine: offset - 1,
        footer: "",
        text: nativeEnvelope(displayPath, [], BUDGET_EXHAUSTED_BODY),
        outOfRange: false,
        budgetExhausted: true,
        truncatedByBytes: cut === "bytes",
        truncatedByLines: cut === "lines",
        complete: false,
      });
      continue;
    }
    const requestedCount = wholeFile
      ? totalLines
      : Math.min(limit, Math.max(0, totalLines - (offset - 1)));
    const effectiveLimit = Math.min(requestedCount, remainingLines);
    const lines: NativeReadLine[] = [];
    let bytesUsed = 0;
    let truncatedByBytes = false;
    const endIndex = Math.min(offset - 1 + effectiveLimit, totalLines);
    for (let index = offset - 1; index < endIndex; index += 1) {
      const text = truncateLine(allLines[index] ?? "", NATIVE_READ_MAX_LINE_LENGTH);
      const bytes = lineByteSize(text, lines.length);
      if (bytesUsed + bytes > remainingBytes) {
        truncatedByBytes = true;
        break;
      }
      bytesUsed += bytes;
      lines.push({ number: index + 1, text });
    }
    const count = lines.length;
    const endLine = count > 0 ? offset + count - 1 : offset - 1;
    const truncatedByLines = !truncatedByBytes && count < requestedCount;
    if (truncatedByBytes && firstCut === undefined) firstCut = "bytes";
    if (truncatedByLines && firstCut === undefined) firstCut = "lines";
    const footer = nativeFooter(offset, endLine, totalLines, truncatedByBytes);
    const complete = !truncatedByBytes && !truncatedByLines;
    remainingLines -= count;
    remainingBytes -= bytesUsed;
    const nextOffset = endLine < totalLines ? endLine + 1 : undefined;
    results.push({
      window,
      lines,
      endLine,
      footer,
      text: nativeEnvelope(displayPath, lines, footer),
      outOfRange: false,
      budgetExhausted: false,
      truncatedByBytes,
      truncatedByLines,
      complete,
      ...(nextOffset === undefined ? {} : { nextOffset }),
    });
    renderedLines.push(...lines);
  }

  const multi = requested.length > 1;
  const firstOffset = requested[0]?.offset ?? 1;
  const single = results.length === 1 ? results[0] : undefined;
  const shownRange =
    !multi && single !== undefined && single.lines.length > 0
      ? { startLine: single.window.offset, endLine: single.endLine }
      : undefined;
  const complete = results.every((result) => result.complete);
  const nextOffset =
    !multi && single !== undefined && single.endLine < totalLines ? single.endLine + 1 : undefined;
  return {
    text: results.map((result) => result.text).join("\n\n"),
    totalLines,
    offset: multi ? firstOffset : (shownRange?.startLine ?? firstOffset),
    ...(shownRange === undefined ? {} : { shownRange }),
    ...(nextOffset === undefined ? {} : { nextOffset }),
    ...(firstCut === undefined ? {} : { truncatedBy: firstCut }),
    complete,
    lines: renderedLines,
    windows: results,
  };
}
