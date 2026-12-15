/**
 * Failure-first excerpting for long shell (bash/pwsh) output.
 *
 * A huge test or command log keeps its first and last lines under a naive head/tail
 * cut, but the failing assertion, panic, permission error or timeout that actually
 * matters usually sits in the middle and gets dropped. This module samples the
 * output so classified diagnostic lines are kept first (one example per class), then
 * the head and tail, and only then the remaining lines -- all inside one byte budget,
 * with explicit gap markers. A clean log with no diagnostics degrades to a plain
 * head/tail excerpt.
 *
 * Ported from dsh-infocus 0.1.1 (MIT) src/presentation.js shellSample/classify.
 * The recognizers are unchanged; splitting stdout/stderr and choosing the budget
 * stay in the shell rendering layer that calls this.
 *
 * @module dsh-hashline-edit/shell-output-compact
 */
import { stripVTControlCharacters } from "node:util";

/** The diagnostic classes a shell line can carry, in priority order. */
export type ShellLineKind = "failure" | "interruption" | "failureDetail" | "warning" | "status";

const failure =
  /\b(?:error\w*|fatal|failed|failures?|exception|panic|err|fail)\b|(?:Error|Exception)\b|错误|失败/i;
const warning = /\bwarn(?:ings?)?\b|警告/i;
const interruption =
  /\b(?:denied|unauthorized|forbidden|eacces|eperm|not permitted|incomplete|truncated|timed out|timeout|cancelled|canceled|aborted|interrupted|killed|skipped)\b|权限|拒绝|不完整|截断|超时|取消|跳过/i;
const failureDetail =
  /^\s*(?:not ok\b|[✖×❌]|(?:expected|received|actual|cause|location|left|right|assertion)\s*[:=]|traceback\b|E\s{2,}\S|--- FAIL:)|\bpanicked at\b/i;
const statusLine =
  /\b(?:tests|suites|cases|passed|failed|failures?|skipped|cancelled|todo)\s*[:=]?\s*\d+\b|^(?:#|ℹ)\s*(?:pass|fail)\s+\d+\b|\b\d+\s+(?:tests?|passed|failed|skipped)\b|\bbuild (?:succeeded|completed|finished)\b/i;
const zeroCounts =
  /\b(?:0|no)\s+(?:errors?|failed|failures?|warnings?)\b|\b(?:errors?|failed|failures?|warnings?)\s*[:=]\s*0\b|(?<!\d)0\s*个?\s*(?:错误|失败|警告)/gi;

const priorities: ReadonlyArray<readonly [ShellLineKind, RegExp]> = [
  ["failure", failure],
  ["interruption", interruption],
  ["failureDetail", failureDetail],
  ["warning", warning],
  ["status", statusLine],
];

/** Map one class back to the regex that produced it (for diagnostic-centered truncation). */
function patternOf(kind: ShellLineKind): RegExp {
  switch (kind) {
    case "failure":
      return failure;
    case "interruption":
      return interruption;
    case "failureDetail":
      return failureDetail;
    case "warning":
      return warning;
    case "status":
      return statusLine;
  }
}

/** True for a control character a shell log should never carry (tab and newline are kept). */
function isControl(codePoint: number): boolean {
  return (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a) || codePoint === 0x7f;
}

/** Strip VT escapes, normalize CRLF to LF, and drop other control characters. */
function clean(line: string): string {
  const normalized = stripVTControlCharacters(line).replace(/\r\n?/g, "\n");
  let out = "";
  for (const character of normalized) {
    if (!isControl(character.codePointAt(0) ?? 0)) out += character;
  }
  return out;
}

/** Blank out "0 errors" / "no failures" so a clean summary never reads as a failure. */
function diagnosticSignal(plain: string): string {
  return plain.replace(zeroCounts, (match) => " ".repeat(match.length));
}

/** The highest-priority diagnostic class of one shell line, or undefined when it is clean. */
export function classifyShellLine(line: string): ShellLineKind | undefined {
  const signal = diagnosticSignal(clean(line));
  for (const [kind, pattern] of priorities) if (pattern.test(signal)) return kind;
  return undefined;
}

/** Truncate to at most `bytes` UTF-8 bytes, appending an ellipsis and never splitting a code point. */
function prefix(text: string, bytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  let end = bytes - Buffer.byteLength("…");
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buffer.toString("utf8", 0, Math.max(0, end)) + "…";
}

/** Re-center a long diagnostic line on its match, keeping at most 48 leading characters. */
function around(line: string, position: number): string {
  return position <= 48 ? line : "…" + line.slice(position - 48);
}

/** Keep the diagnostic token of a too-long line visible instead of truncating from the left. */
function diagnosticFragment(line: string, pattern: RegExp): string {
  const match = pattern.exec(diagnosticSignal(clean(line)));
  if (match === null) return line;
  return around(line, match.index);
}

/** Yield items coarsely first (ends, middle), then progressively finer -- a stable spread sample. */
function* spread<T>(items: readonly T[]): Generator<T> {
  if (items.length === 0) return;
  yield items[0] as T;
  if (items.length > 1) yield items[items.length - 1] as T;
  const ranges: Array<[number, number]> = [[0, items.length - 1]];
  for (const [left, right] of ranges) {
    if (right - left < 2) continue;
    const middle = Math.floor((left + right) / 2);
    yield items[middle] as T;
    ranges.push([left, middle], [middle, right]);
  }
}

/** Render the selected line excerpts back in file order, with a gap marker wherever lines were skipped. */
function renderSample(selected: Map<number, string>, length: number, gap: string): string {
  const result: string[] = [];
  let next = 0;
  for (const index of [...selected.keys()].sort((left, right) => left - right)) {
    if (index > next) result.push(gap);
    result.push(selected.get(index) as string);
    next = index + 1;
  }
  if (next < length) result.push(gap);
  return result.join("\n");
}

/**
 * Sample a long shell output down to about `availableBytes`, keeping diagnostic
 * lines first. Output already within budget is returned unchanged.
 * @param text - the captured stdout or stderr text.
 * @param availableBytes - the byte budget for the excerpt (gap markers included).
 * @returns the excerpted text, always valid UTF-8, in original line order.
 */
export function sampleShellText(text: string, availableBytes: number): string {
  if (Buffer.byteLength(text) <= availableBytes) return text;
  const lines = text.split("\n");
  const groups = new Map<ShellLineKind, Map<string, number>>();
  for (const [kind] of priorities) groups.set(kind, new Map<string, number>());
  for (const [index, line] of lines.entries()) {
    const kind = classifyShellLine(line);
    if (kind !== undefined) groups.get(kind)?.set(line, index);
  }
  const buckets: number[][] = [];
  for (const [, group] of groups) buckets.push([...spread([...group.values()])]);
  const diagnostics = buckets.flat();
  const last = lines.length - 1;
  const candidates: number[] = [];
  for (const group of buckets) {
    const first = group[0];
    if (first !== undefined) candidates.push(first);
  }
  candidates.push(last, last - 1, 0, ...diagnostics);
  for (const index of diagnostics) candidates.push(index - 1, index + 1);
  for (let index = 0; index < lines.length; index += 1) candidates.push(last - index, index);
  const selected = new Map<number, string>();
  const seen = new Set<string>();
  const gap = "[shell output: lines omitted]";
  let remaining = availableBytes - Buffer.byteLength(gap) - 1;
  for (const index of candidates) {
    const line = lines[index];
    if (line === undefined || seen.has(line)) continue;
    seen.add(line);
    const newGaps = 1 - Number(selected.has(index - 1)) - Number(selected.has(index + 1));
    const space = remaining - newGaps * (Buffer.byteLength(gap) + 1) - 1;
    if (space < 64 && Buffer.byteLength(line) > space) continue;
    let excerpt = line;
    const limit = Math.min(space, Math.max(512, Math.floor(availableBytes / 4)));
    if (Buffer.byteLength(line) > limit) {
      const kind = classifyShellLine(line);
      excerpt = prefix(
        kind === undefined ? line : diagnosticFragment(line, patternOf(kind)),
        limit,
      );
    }
    selected.set(index, excerpt);
    remaining = space - Buffer.byteLength(excerpt);
  }
  return renderSample(selected, lines.length, gap);
}
