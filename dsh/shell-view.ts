/**
 * The pwsh shell-view seam: turns a whitelisted read-only file command's stdout
 * into anchored rows for the same file on disk, so shell output is editable.
 *
 * Three steps, each fail-closed:
 * - {@link parse} admits only commands whose output is the file's own lines
 * - {@link parse} admits only commands whose output is the file's own lines
 *   (`Get-Content`/`type`/`cat`, a `Select-Object -First|-Last|-Skip` bound or
 *   the `-Skip N -First M` window, `Select-String`, `rg` and `grep` over one explicit file,
 *   and `head`/`tail` over one explicit file);
 * - {@link align} maps the stdout lines back to disk lines with a monotonic
 *   match that must be unique — duplicate content without a unique position is
 *   ambiguous and refuses;
 * - {@link plan} serves the aligned lines through the read tool's seam (governed
 *   decode, stat adoption, snapshot materialization, leases), prints the shared
 *   `[Bash view: …]` page header naming the served range, and returns
 *   `HASH│content` rows.
 *
 * Anything unmodelled — an unknown pipe, redirection, a wildcard path, formatted
 * output, a truncated capture — makes {@link plan} return `undefined`, and the
 * host passes the raw output through. The shell view must never guess.
 * @module dsh-hashline-edit/shell-view
 */

import { BASH_VIEW_LABEL, bashBanner } from "../src/bash-view-banner.js";
import { BASH_SEARCH_MAX_FILES } from "../src/constants.js";
import { reportDiagnostic } from "../src/diagnostics.js";
import { formatPageHeader } from "../src/file-content/served-header.js";
import { HASH_SEP } from "../src/hashline/hash-identity.js";
import { lineGutter } from "../src/hashline/gutter.js";
import type { ToolDependencies } from "./contracts.js";
import { decodeFileLines, serveFileLines } from "./tools/read.js";

/** A parsed whitelisted command: one file and the transform its output is. */
export type ParsedShellCommand =
  | { readonly kind: "full"; readonly path: string }
  | {
      /** One `Select-Object` bound. */
      readonly kind: "first" | "last" | "skip";
      readonly path: string;
      /** The `-First`/`-Last`/`-Skip` argument. */
      readonly count: number;
    }
  | {
      /** `Select-Object -Skip N -First M`: disk lines N+1 through N+M. */
      readonly kind: "window";
      readonly path: string;
      readonly skip: number;
      readonly count: number;
    }
  | {
      /** Matched lines without a line number (`grep <pattern> <file>`): content alignment only. */
      readonly kind: "bare";
      readonly path: string;
    }
  | { readonly kind: "search"; readonly path: string };

/** One command's facts plus the captured stdout and the session to serve to. */
export interface ShellViewRequest {
  readonly command: string;
  /** The captured stdout, split into lines (trailing newline already removed). */
  readonly stdoutLines: readonly string[];
  readonly cwd: string;
  /** The session whose served anchors the following `edit` will use. */
  readonly sessionKey: string;
  readonly signal: AbortSignal | undefined;
}

/** The plan the host renders instead of the raw shell output. */
export interface ShellViewPlan {
  /** The path exactly as the command named it. */
  readonly path: string;
  readonly cwd: string;
  /** 1-based disk line numbers, ascending. */
  readonly lineNumbers: number[];
  /** The shared `[Bash view: …]` page header naming the served range. */
  readonly header: string;
  /** `HASH│content` rows for those lines, in line order. */
  readonly rows: string[];
}

/** Lower-case equality for command names, flags and Windows paths. */
function eq(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/** The last segment of a Windows or POSIX path. */
function baseName(value: string): string {
  const parts = value.split(/[\\/]/u);
  return parts[parts.length - 1] ?? "";
}

/**
 * The one file a token may name. WHY wildcard characters refuse the command:
 * `Get-Content *.txt` reads an unknown number of files, so there is no single
 * file whose lines stdout belongs to.
 */
function usablePath(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const path = value.trim();
  if (path.length === 0 || path.startsWith("-")) return undefined;
  // WHY: a variable is not a path this seam can resolve; refusing it at parse time keeps the
  // WHY: pass-through decision here instead of a doomed file read that fails later.
  if (path.startsWith("$")) return undefined;
  if (/[*?[\]]/u.test(path)) return undefined;
  return path;
}

/**
 * Split a command into tokens, respecting quotes and emitting `|` as its own
 * token. Redirection (`>`/`<`) and statement separators (`;`) refuse the whole
 * command: their output is not the file's lines.
 */
function tokenize(command: string): string[] | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  const flush = (): void => {
    if (current !== "") {
      tokens.push(current);
      current = "";
    }
  };
  for (const char of command) {
    if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "|") {
      flush();
      tokens.push("|");
      continue;
    }
    if (char === ">" || char === "<" || char === ";") return undefined;
    if (char === " " || char === "\t" || char === "\r" || char === "\n") {
      flush();
      continue;
    }
    current += char;
  }
  if (quote !== undefined) return undefined;
  flush();
  return tokens.length === 0 ? undefined : tokens;
}

/** `Get-Content [-Path|-LiteralPath] <file>`; every other switch is unmodelled. */
function getContentPath(stage: readonly string[]): string | undefined {
  let path: string | undefined;
  for (let index = 1; index < stage.length; index += 1) {
    const token = stage[index];
    if (token === undefined) return undefined;
    if (eq(token, "-path") || eq(token, "-literalpath")) {
      if (path !== undefined) return undefined;
      path = usablePath(stage[index + 1]);
      index += 1;
      if (path === undefined) return undefined;
      continue;
    }
    if (token.startsWith("-") || path !== undefined) return undefined;
    path = usablePath(token);
    if (path === undefined) return undefined;
  }
  return path;
}

/** `type <file>` / `cat <file>`: an alias with exactly one path and no switches. */
function aliasPath(stage: readonly string[]): string | undefined {
  if (stage.length !== 2) return undefined;
  return usablePath(stage[1]);
}

/** `Select-Object` bounds admitted by the whitelist. */
interface SelectObjectBounds {
  readonly skip?: number;
  readonly first?: number;
  readonly last?: number;
}

/**
 * `Select-Object -First|-Last|-Skip <n>`: exactly one bound, or `-Skip N` paired with
 * `-First M` in either order. Nothing else is admitted.
 *
 * WHY the pair is allowed: `-Skip N -First M` names an exact window (disk lines N+1
 * through N+M), so stdout length and the first aligned line both stay checkable.
 * WHY `-Last` refuses pairing: skip-then-last does not name a window this seam can prove.
 */
function selectObjectBounds(stage: readonly string[]): SelectObjectBounds | undefined {
  if (stage[0] === undefined || !eq(stage[0], "select-object")) return undefined;
  const seen: { skip?: number; first?: number; last?: number } = {};
  for (let index = 1; index < stage.length; index += 1) {
    const token = stage[index];
    if (token === undefined) return undefined;
    const lower = token.toLowerCase();
    let key: "first" | "last" | "skip";
    if (lower === "-first") key = "first";
    else if (lower === "-last") key = "last";
    else if (lower === "-skip") key = "skip";
    else return undefined;
    const raw = stage[index + 1];
    index += 1;
    if (raw === undefined || !/^\d+$/u.test(raw)) return undefined;
    if (seen[key] !== undefined) return undefined;
    const count = Number(raw);
    if (!Number.isSafeInteger(count)) return undefined;
    seen[key] = count;
  }
  const skip = seen.skip;
  const firstBound = seen.first;
  const lastBound = seen.last;
  if (lastBound !== undefined && (skip !== undefined || firstBound !== undefined)) {
    return undefined;
  }
  if (skip !== undefined && firstBound !== undefined) return { skip, first: firstBound };
  if (skip !== undefined) return { skip };
  if (firstBound !== undefined) return { first: firstBound };
  if (lastBound !== undefined) return { last: lastBound };
  return undefined;
}

/**
 * `Select-String [-Pattern] <pattern> [-Path|-LiteralPath] <file>`. WHY the
 * positional binding is spelled out instead of taking "the last argument": a
 * single positional is a pattern that searches the whole directory, and a
 * second path would mean the output spans files this seam cannot name.
 */
function selectStringPath(stage: readonly string[]): string | undefined {
  if (stage[0] === undefined || !eq(stage[0], "select-string")) return undefined;
  const positionals: string[] = [];
  let patternSeen = false;
  let path: string | undefined;
  let pathFromFlag = false;
  for (let index = 1; index < stage.length; index += 1) {
    const token = stage[index];
    if (token === undefined) return undefined;
    const lower = token.toLowerCase();
    if (lower === "-path" || lower === "-literalpath") {
      if (pathFromFlag) return undefined;
      path = usablePath(stage[index + 1]);
      index += 1;
      pathFromFlag = true;
      if (path === undefined) return undefined;
      continue;
    }
    if (lower === "-pattern") {
      const value = stage[index + 1];
      index += 1;
      if (value === undefined || value === "|") return undefined;
      patternSeen = true;
      continue;
    }
    if (lower === "-simplematch" || lower === "-casesensitive" || lower === "-noemphasis") {
      continue;
    }
    if (token.startsWith("-")) return undefined;
    positionals.push(token);
  }
  if (pathFromFlag) {
    const expected = patternSeen ? 0 : 1;
    return positionals.length === expected ? path : undefined;
  }
  if (patternSeen) return positionals.length === 1 ? usablePath(positionals[0]) : undefined;
  return positionals.length === 2 ? usablePath(positionals[1]) : undefined;
}

/**
 * `rg <pattern> <file>`. WHY no switches: an option can change the output
 * shape (line numbers, context, headings), and this seam only models the plain
 * `LINE:TEXT` form for one explicit file.
 */
/**
 * Long `rg` switches this seam admits: they change what matches, never the `LINE:TEXT`
 * shape of the output, so alignment stays valid.
 */
const RG_SAFE_LONG = new Set([
  "ignore-case",
  "fixed-strings",
  "word-regexp",
  "smart-case",
  "line-number",
]);

/** Short `rg` switches with the same guarantee. */
const RG_SAFE_SHORT = new Set(["i", "F", "w", "S", "n"]);

/**
 * `rg [-i|-F|-w|-S|-n] <pattern> <file>`. WHY an option allow-list instead of no
 * options: a matching switch cannot change the output shape this seam reads, while an
 * output switch (`-c`, `-o`, `-A/-B/-C`, `--vimgrep`, `-N`) can — and those stay refused.
 */
function rgPath(stage: readonly string[]): string | undefined {
  if (stage[0] === undefined || !eq(stage[0], "rg")) return undefined;
  const positionals: string[] = [];
  for (const token of stage.slice(1)) {
    if (token.startsWith("--")) {
      const name = token.slice(2);
      if (name.includes("=") || !RG_SAFE_LONG.has(name)) return undefined;
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      for (const flag of token.slice(1)) if (!RG_SAFE_SHORT.has(flag)) return undefined;
      continue;
    }
    positionals.push(token);
  }
  return positionals.length === 2 ? usablePath(positionals[1]) : undefined;
}

/**
 * Long `grep` switches this seam admits: matching-only, like the `rg` set above.
 * `line-number` is the one that decides which alignment this seam uses.
 */
const GREP_SAFE_LONG = new Set([
  "line-number",
  "ignore-case",
  "fixed-strings",
  "word-regexp",
  "extended-regexp",
  "basic-regexp",
  "no-messages",
  "no-color",
]);

/** Short `grep` switches with the same guarantee. */
const GREP_SAFE_SHORT = new Set(["n", "i", "F", "w", "E", "G", "s"]);

/**
 * `grep [-n|-i|-F|-w|-E|-G|-s] <pattern> <file>`.
 *
 * WHY `-n` matters: with it the output is `LINE:TEXT` and the tool's own line numbers are
 * evidence; without it the output is bare matched content, which this seam still aligns by
 * content (monotonic and unique) and refuses when that is ambiguous. An output-shaping switch
 * (`-c`, `-o`, `-v`, `-l`, `-A/-B/-C`, `-r`) is refused: its output is not this file's lines.
 */
function grepView(stage: readonly string[]): { path: string; numbered: boolean } | undefined {
  if (stage[0] === undefined || !eq(stage[0], "grep")) return undefined;
  const positionals: string[] = [];
  let numbered = false;
  let optionsDone = false;
  for (const token of stage.slice(1)) {
    if (!optionsDone && token === "--") {
      optionsDone = true;
      continue;
    }
    if (!optionsDone && token.startsWith("--")) {
      const name = token.slice(2);
      if (name.includes("=") || !GREP_SAFE_LONG.has(name)) return undefined;
      if (name === "line-number") numbered = true;
      continue;
    }
    if (!optionsDone && token.startsWith("-") && token.length > 1) {
      for (const flag of token.slice(1)) {
        if (!GREP_SAFE_SHORT.has(flag)) return undefined;
        if (flag === "n") numbered = true;
      }
      continue;
    }
    positionals.push(token);
  }
  if (positionals.length !== 2) return undefined;
  const path = usablePath(positionals[1]);
  return path === undefined ? undefined : { path, numbered };
}

/**
 * `head|tail [-n N | -N] <file>` — the same bounded view `Select-Object` gives, which is why
 * it maps onto the existing `first`/`last` transforms instead of a shape of its own.
 * WHY `tail +N`, `-c` and `-f` refuse: their output is not a bounded head or tail of the file.
 */
function headTailView(stage: readonly string[]): ParsedShellCommand | undefined {
  const head = stage[0];
  if (head === undefined) return undefined;
  const kind = eq(head, "head") ? "first" : eq(head, "tail") ? "last" : undefined;
  if (kind === undefined) return undefined;
  let count: number | undefined;
  const positionals: string[] = [];
  for (let index = 1; index < stage.length; index += 1) {
    const token = stage[index];
    if (token === undefined) return undefined;
    if (token.startsWith("--lines=")) {
      const raw = token.slice("--lines=".length);
      if (!/^\d+$/u.test(raw)) return undefined;
      count = Number(raw);
      continue;
    }
    if (token === "--lines") {
      const raw = stage[index + 1];
      index += 1;
      if (raw === undefined || !/^\d+$/u.test(raw)) return undefined;
      count = Number(raw);
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const flag = token.slice(1);
      if (flag === "n") {
        const raw = stage[index + 1];
        index += 1;
        if (raw === undefined || !/^\d+$/u.test(raw)) return undefined;
        count = Number(raw);
        continue;
      }
      if (/^\d+$/u.test(flag)) {
        count = Number(flag);
        continue;
      }
      return undefined;
    }
    if (token.startsWith("+")) return undefined;
    positionals.push(token);
  }
  if (positionals.length !== 1) return undefined;
  const path = usablePath(positionals[0]);
  if (path === undefined) return undefined;
  return { kind, path, count: count ?? 10 };
}

/**
 * Parse one command against the file-view whitelist.
 * @param command - the raw pwsh command line.
 * @returns the parsed command, or `undefined` when the output is not a plain
 *   view of exactly one file.
 */
export function parse(command: string): ParsedShellCommand | undefined {
  const tokens = tokenize(command);
  if (tokens === undefined) return undefined;
  const stages: string[][] = [[]];
  for (const token of tokens) {
    if (token === "|") {
      const current = stages[stages.length - 1];
      if (current === undefined || current.length === 0) return undefined;
      stages.push([]);
      continue;
    }
    stages[stages.length - 1]?.push(token);
  }
  if (stages.some((stage) => stage.length === 0)) return undefined;
  const head = stages[0]?.[0];
  if (head === undefined) return undefined;
  const first = stages[0];
  if (first === undefined) return undefined;

  if (stages.length === 1) {
    if (eq(head, "get-content")) {
      const path = getContentPath(first);
      return path === undefined ? undefined : { kind: "full", path };
    }
    if (eq(head, "type") || eq(head, "cat")) {
      const path = aliasPath(first);
      return path === undefined ? undefined : { kind: "full", path };
    }
    if (eq(head, "select-string")) {
      const path = selectStringPath(first);
      return path === undefined ? undefined : { kind: "search", path };
    }
    if (eq(head, "rg")) {
      const path = rgPath(first);
      return path === undefined ? undefined : { kind: "search", path };
    }
    if (eq(head, "grep")) {
      const view = grepView(first);
      if (view === undefined) return undefined;
      return { kind: view.numbered ? "search" : "bare", path: view.path };
    }
    if (eq(head, "head") || eq(head, "tail")) return headTailView(first);
    return undefined;
  }

  const second = stages[1];
  if (stages.length !== 2 || second === undefined || !eq(head, "get-content")) return undefined;
  const path = getContentPath(first);
  const bounds = selectObjectBounds(second);
  if (path === undefined || bounds === undefined) return undefined;
  const firstBound = bounds.first;
  const lastBound = bounds.last;
  if (bounds.skip !== undefined && firstBound !== undefined) {
    return { kind: "window", path, skip: bounds.skip, count: firstBound };
  }
  if (bounds.skip !== undefined && firstBound === undefined && lastBound === undefined) {
    return { kind: "skip", path, count: bounds.skip };
  }
  if (firstBound !== undefined && bounds.skip === undefined && lastBound === undefined) {
    return { kind: "first", path, count: firstBound };
  }
  if (lastBound !== undefined && bounds.skip === undefined && firstBound === undefined) {
    return { kind: "last", path, count: lastBound };
  }
  return undefined;
}

/** First index in `sorted` strictly greater than `after`, or undefined. */
function firstGreater(sorted: readonly number[], after: number): number | undefined {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? -1) <= after) low = middle + 1;
    else high = middle;
  }
  return sorted[low];
}

/** Last index in `sorted` strictly less than `before`, or undefined. */
function lastLess(sorted: readonly number[], before: number): number | undefined {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? -1) < before) low = middle + 1;
    else high = middle;
  }
  return low === 0 ? undefined : sorted[low - 1];
}

/**
 * Map stdout lines back to 1-based disk line numbers with a strictly increasing
 * (monotonic) match.
 *
 * WHY uniqueness is required: an anchor served for the wrong occurrence of a
 * duplicated line would edit the wrong line. The match is unique exactly when,
 * for every output line, the earliest and the latest feasible disk position are
 * the same — so duplicates may only resolve when their monotonic position is
 * forced. `lineHints` pins a search tool's own line numbers, which is stronger
 * evidence than content alone.
 *
 * @param stdoutLines - the captured output lines, in order.
 * @param fileLines - the file's decoded visible lines.
 * @param lineHints - optional 1-based line numbers the output names.
 * @returns ascending 1-based line numbers, or `undefined` when no unique match exists.
 */
export function align(
  stdoutLines: readonly string[],
  fileLines: readonly string[],
  lineHints?: readonly number[],
): number[] | undefined {
  if (stdoutLines.length === 0 || stdoutLines.length > fileLines.length) return undefined;
  if (lineHints !== undefined && lineHints.length !== stdoutLines.length) return undefined;

  const needsContentLookup =
    lineHints === undefined || lineHints.some((hint) => hint === undefined);
  const candidates: number[][] = [];
  if (!needsContentLookup) {
    for (let index = 0; index < stdoutLines.length; index += 1) {
      const raw = lineHints?.[index];
      if (raw === undefined || !Number.isSafeInteger(raw) || raw < 1 || raw > fileLines.length) {
        return undefined;
      }
      if (fileLines[raw - 1] !== stdoutLines[index]) return undefined;
      candidates.push([raw - 1]);
    }
  } else {
    const wanted = new Set(stdoutLines);
    const positionsByText = new Map<string, number[]>();
    for (let index = 0; index < fileLines.length; index += 1) {
      const text = fileLines[index];
      if (text === undefined || !wanted.has(text)) continue;
      const bucket = positionsByText.get(text);
      if (bucket === undefined) positionsByText.set(text, [index]);
      else bucket.push(index);
    }
    for (let index = 0; index < stdoutLines.length; index += 1) {
      const hint = lineHints?.[index];
      if (hint !== undefined) {
        if (!Number.isSafeInteger(hint) || hint < 1 || hint > fileLines.length) return undefined;
        if (fileLines[hint - 1] !== stdoutLines[index]) return undefined;
        candidates.push([hint - 1]);
        continue;
      }
      const bucket = positionsByText.get(stdoutLines[index] ?? "");
      if (bucket === undefined) return undefined;
      candidates.push(bucket);
    }
  }

  const earliest: number[] = Array.from({ length: stdoutLines.length }, () => 0);
  let cursor = -1;
  for (let index = 0; index < candidates.length; index += 1) {
    const bucket = candidates[index];
    if (bucket === undefined) return undefined;
    const next = firstGreater(bucket, cursor);
    if (next === undefined) return undefined;
    earliest[index] = next;
    cursor = next;
  }

  const latest: number[] = Array.from({ length: stdoutLines.length }, () => 0);
  cursor = fileLines.length;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const bucket = candidates[index];
    if (bucket === undefined) return undefined;
    const previous = lastLess(bucket, cursor);
    if (previous === undefined) return undefined;
    latest[index] = previous;
    cursor = previous;
  }

  const lines: number[] = [];
  for (let index = 0; index < stdoutLines.length; index += 1) {
    const only = earliest[index];
    if (only === undefined || only !== latest[index]) return undefined;
    lines.push(only + 1);
  }
  return lines;
}

/** The line-number/content pairs a search tool's formatted output names. */
interface ExtractedSearchLines {
  readonly contents: string[];
  readonly lineNumbers: number[];
}

/**
 * Extract `LINE:TEXT` / `PATH:LINE:TEXT` lines from `Select-String`/`rg` output.
 * WHY the label check: a capture that names another file cannot be served from
 * this one, even if a line happens to match.
 */
function extractSearchLines(
  stdoutLines: readonly string[],
  path: string,
): ExtractedSearchLines | undefined {
  const contents: string[] = [];
  const lineNumbers: number[] = [];
  for (const raw of stdoutLines) {
    // WHY: PowerShell formats Select-String output with surrounding blank lines; they are
    // WHY: not result rows (an empty matched line still renders as `path:N:`), so they must
    // WHY: not defeat extraction.
    if (raw.trim() === "") continue;
    const match = /^(?:(.*?):)?(\d+):(.*)$/u.exec(raw);
    if (match === null) return undefined;
    const [, label, digits, content] = match;
    if (digits === undefined || content === undefined) return undefined;
    const line = Number(digits);
    if (!Number.isSafeInteger(line) || line < 1) return undefined;
    if (label !== undefined && label !== "") {
      const named = baseName(label);
      const target = baseName(path);
      if (named === "" || target === "" || !eq(named, target)) return undefined;
    }
    contents.push(content);
    lineNumbers.push(line);
  }
  return { contents, lineNumbers };
}

/**
 * Constrain one transform's alignment to the bounds the command itself implies.
 * WHY: `-First 3` can only have served the first three lines, so a match
 * elsewhere (or a short/long capture) means the output is not what the command
 * names — truncation and rewriting must pass through instead of serving anchors.
 */
function alignTransform(
  command: ParsedShellCommand,
  fileLines: readonly string[],
  stdoutLines: readonly string[],
): number[] | undefined {
  const aligned = align(stdoutLines, fileLines);
  if (aligned === undefined) return undefined;
  const total = fileLines.length;
  if (command.kind === "full") {
    return stdoutLines.length === total ? aligned : undefined;
  }
  if (command.kind === "search" || command.kind === "bare") return aligned;
  if (command.kind === "window") {
    const window = Math.min(command.count, Math.max(0, total - command.skip));
    if (stdoutLines.length !== window) return undefined;
    return aligned[0] === command.skip + 1 ? aligned : undefined;
  }
  const expected =
    command.kind === "skip" ? Math.max(0, total - command.count) : Math.min(command.count, total);
  if (stdoutLines.length !== expected) return undefined;
  if (command.kind === "first") return aligned[0] === 1 ? aligned : undefined;
  if (command.kind === "last") return aligned[aligned.length - 1] === total ? aligned : undefined;
  return aligned[0] === command.count + 1 ? aligned : undefined;
}

/**
 * Turn one whitelisted command's captured output into anchored rows for the
 * file on disk, serving (and leasing) exactly the aligned lines.
 *
 * @param deps - host seams; `deps.io` is the only filesystem access used.
 * @param request - the command, captured stdout, working directory and session.
 * @returns the plan, or `undefined` when the host must pass the output through.
 */
export async function plan(
  deps: ToolDependencies,
  request: ShellViewRequest,
): Promise<ShellViewPlan | undefined> {
  const command = parse(request.command);
  if (command === undefined || request.stdoutLines.length === 0) return undefined;
  try {
    // WHY: alignment only — the shell already decoded the bytes to text, and the
    // WHY: disk read is strict UTF-8, so a target this seam cannot read verbatim
    // WHY: leaves the raw shell output intact (the catch below). Every aligned line
    // WHY: is re-verified against the file, so a mismatch cannot serve an anchor.
    const fileLines = await decodeFileLines(deps, {
      path: command.path,
      cwd: request.cwd,
      signal: request.signal,
    });
    let lineNumbers: number[] | undefined;
    if (command.kind === "search") {
      const extracted = extractSearchLines(request.stdoutLines, command.path);
      if (extracted === undefined) return undefined;
      lineNumbers = align(extracted.contents, fileLines, extracted.lineNumbers);
    } else {
      lineNumbers = alignTransform(command, fileLines, request.stdoutLines);
    }
    if (lineNumbers === undefined) return undefined;

    const served = await serveFileLines(deps, {
      path: command.path,
      cwd: request.cwd,
      sessionKey: request.sessionKey,
      signal: request.signal,
      lineNumbers,
    });
    if (served.length !== lineNumbers.length) return undefined;
    const byLine = new Map(served.map((row) => [row.line, row] as const));
    const rows: string[] = [];
    for (const line of lineNumbers) {
      const row = byLine.get(line);
      if (row === undefined) return undefined;
      rows.push(`${lineGutter(line)}${row.hash}${HASH_SEP}${row.text}`);
    }
    const startLine = lineNumbers[0];
    const endLine = lineNumbers[lineNumbers.length - 1];
    if (startLine === undefined || endLine === undefined) return undefined;
    const header = formatPageHeader({
      label: BASH_VIEW_LABEL,
      file: command.path,
      totalLines: fileLines.length,
      shownRange: { startLine, endLine },
    });
    return { path: command.path, cwd: request.cwd, lineNumbers, header, rows };
  } catch (error) {
    // WHY: a shell view is an optional convenience; an unreadable, oversized or
    // WHY: otherwise unservable target must leave the raw shell output intact.
    reportDiagnostic("shell-view", "Could not serve the shell view; passing through:", error);
    return undefined;
  }
}

// WHY: ---------------------------------------------------------------------------
// WHY: Grep view — the native grep's and this plugin's `rg` tool's matches become anchored rows
// WHY: ---------------------------------------------------------------------------

/** The native host search tool whose canonical value is `{ matches: [{ path, lineNumber, line }] }`. */
const GREP_TOOL_NAME = "grep";

/** This plugin's system-`rg` search tool: the same value shape under its own name. */
const RG_TOOL_NAME = "rg";

/** Every tool whose result this view serves — the native grep and this plugin's `rg`. */
export const GREP_TOOL_NAMES: readonly string[] = [GREP_TOOL_NAME, RG_TOOL_NAME];

/** The host `grepMaxMatches` default (`@deepseek-ai/dsh-tool-fs-search` `Config`). */
export const GREP_INLINE_MAX_MATCHES = 250;

/**
 * WHY: the host spill policy's own budget is `maxInlineTokens: 12500`
 * (`dsh-base/cordis.patch.yml`, `@deepseek-ai/dsh-spill-policy`), and grep is not
 * on its exemption list — only `read` is. A `post-execute` accept decision that
 * carries a `value` bypasses that policy (`Object.hasOwn(decision, "value")`), so
 * this seam must hold the same line itself, using the host's own price for one
 * text block: `ceil(chars / 4) + 4` (`@deepseek-ai/dsh-token-meter/estimate`).
 */
export const GREP_VIEW_MAX_INLINE_TOKENS = 12_500;
const TOKEN_CHARS_PER_UNIT = 4;
const TOKEN_BLOCK_OVERHEAD = 4;

/** The host estimator's price for one text block, so a self-check matches the policy's. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / TOKEN_CHARS_PER_UNIT) + TOKEN_BLOCK_OVERHEAD;
}

/** One match of the host `grep` value. */
export interface GrepViewMatch {
  readonly path: string;
  readonly lineNumber: number;
  readonly line: string;
}

/** The matches plus the session to serve them to. */
export interface GrepViewRequest {
  readonly matches: readonly GrepViewMatch[];
  readonly cwd: string;
  readonly sessionKey: string;
  readonly signal: AbortSignal | undefined;
}

/** The rewritten model-facing grep result. */
export interface GrepViewPlan {
  /** The shared search banner, one count header per file, and anchored `HASH│content` rows. */
  readonly text: string;
  /** The served anchors behind {@link GrepViewPlan.text}, one per matched line, in page order. */
  readonly rows: readonly GrepViewRow[];
  /** Total rows served (and leased) by this plan. */
  readonly servedLines: number;
  /** The served files, in first-seen match order. */
  readonly paths: readonly string[];
}

/** One served match row: its file, its 1-based line, its anchor and its text. */
export interface GrepViewRow {
  readonly path: string;
  readonly lineNumber: number;
  readonly hash: string;
  readonly text: string;
}

/**
 * One rendered grep page: the shared search banner over per-file count headers and
 * `HASH│content` rows, in first-seen file order.
 *
 * WHY rows and not pre-rendered strings: the same served set is projected into two channels —
 * this page (the native `grep` tool's model-facing text) and this plugin's own `rg` value,
 * where each match carries its anchor so a nested `run_code` caller can edit without a read.
 */
export function grepRowsPage(rows: readonly GrepViewRow[]): string {
  const groups = new Map<string, GrepViewRow[]>();
  for (const row of rows) {
    const group = groups.get(row.path);
    if (group === undefined) groups.set(row.path, [row]);
    else group.push(row);
  }
  const blocks = [...groups].map(([path, group]) => {
    const count = group.length;
    const noun = count === 1 ? "match" : "matches";
    const lines = group
      .map((row) => `${lineGutter(row.lineNumber)}${row.hash}${HASH_SEP}${row.text}`)
      .join("\n");
    return `[${path} (${count} ${noun})]\n${lines}`;
  });
  return `${bashBanner("search")}\n${blocks.join("\n")}`;
}

/**
 * Turn one built-in `grep` result into anchored rows for the files it matched,
 * serving (and leasing) exactly those lines.
 *
 * Fail-closed discipline mirrors the shell view: a result that is empty, over the
 * host's inline match cap, over the host's inline token budget, non-ascending per
 * file, or whose matched text does not byte-equal the file's governed decode leaves
 * the original result untouched and records no lease. The budget is checked BEFORE
 * the first serve, so an oversized view can never leave partial leases behind.
 *
 * @param deps - host seams; `deps.io` is the only filesystem access used.
 * @param request - the matches, working directory, session and cancellation signal.
 * @returns the plan, or `undefined` when the host must pass the result through.
 */
export async function planGrepView(
  deps: ToolDependencies,
  request: GrepViewRequest,
): Promise<GrepViewPlan | undefined> {
  const matches = request.matches;
  if (matches.length === 0 || matches.length > GREP_INLINE_MAX_MATCHES) return undefined;

  const lineNumbersByPath = new Map<string, number[]>();
  const expectedByPath = new Map<string, Map<number, string>>();
  for (const match of matches) {
    if (typeof match.path !== "string" || match.path.trim() === "") return undefined;
    if (typeof match.line !== "string") return undefined;
    if (!Number.isSafeInteger(match.lineNumber) || match.lineNumber < 1) return undefined;
    const numbers = lineNumbersByPath.get(match.path) ?? [];
    const previous = numbers[numbers.length - 1];
    // WHY: ripgrep prints one file's matches in ascending line order; a repeated or
    // WHY: reordered coordinate means this value is not the shape alignment can prove.
    if (previous !== undefined && match.lineNumber <= previous) return undefined;
    numbers.push(match.lineNumber);
    lineNumbersByPath.set(match.path, numbers);
    const expected = expectedByPath.get(match.path) ?? new Map<number, string>();
    expected.set(match.lineNumber, match.line);
    expectedByPath.set(match.path, expected);
  }
  if (lineNumbersByPath.size === 0 || lineNumbersByPath.size > BASH_SEARCH_MAX_FILES) {
    return undefined;
  }

  try {
    const linesByPath = new Map<string, string[]>();
    for (const [path, lineNumbers] of lineNumbersByPath) {
      // WHY: strict UTF-8 (no code-page guess): ripgrep already decoded the file, so a
      // WHY: byte set it could not decode is not text this seam may anchor.
      const fileLines = await decodeFileLines(deps, {
        path,
        cwd: request.cwd,
        signal: request.signal,
      });
      const texts: string[] = [];
      for (const lineNumber of lineNumbers) {
        const diskLine = fileLines[lineNumber - 1];
        const matched = expectedByPath.get(path)?.get(lineNumber);
        // WHY: byte equality per matched row — a stale or forged grep line fails the
        // WHY: WHOLE serve, so no lease is recorded from evidence the file denies.
        if (diskLine === undefined || matched === undefined || diskLine !== matched) {
          return undefined;
        }
        texts.push(diskLine);
      }
      linesByPath.set(path, texts);
    }

    // SAFETY: the token budget is computed on a rendering whose anchors share the live width
    // SAFETY: placeholders — every real anchor has the same width, so the pre-serve
    // SAFETY: price equals the final text's price and no lease precedes the check.
    const previewRows: GrepViewRow[] = [];
    for (const [path, lineNumbers] of lineNumbersByPath) {
      const texts = linesByPath.get(path) ?? [];
      for (let index = 0; index < lineNumbers.length; index += 1) {
        previewRows.push({
          path,
          lineNumber: lineNumbers[index] ?? 0,
          hash: "0000",
          text: texts[index] ?? "",
        });
      }
    }
    if (estimateTextTokens(grepRowsPage(previewRows)) > GREP_VIEW_MAX_INLINE_TOKENS) {
      return undefined;
    }

    const servedRows: GrepViewRow[] = [];
    let servedLines = 0;
    for (const [path, lineNumbers] of lineNumbersByPath) {
      const served = await serveFileLines(deps, {
        path,
        cwd: request.cwd,
        sessionKey: request.sessionKey,
        signal: request.signal,
        lineNumbers,
      });
      if (served.length !== lineNumbers.length) return undefined;
      for (let index = 0; index < lineNumbers.length; index += 1) {
        const row = served[index];
        if (row === undefined || row.line !== lineNumbers[index]) return undefined;
        servedRows.push({ path, lineNumber: row.line, hash: row.hash, text: row.text });
      }
      servedLines += lineNumbers.length;
    }
    return {
      text: grepRowsPage(servedRows),
      rows: servedRows,
      servedLines,
      paths: [...lineNumbersByPath.keys()],
    };
  } catch (error) {
    // WHY: a grep view is an optional convenience; an unreadable, oversized or
    // WHY: otherwise unservable match set must leave the raw result intact.
    reportDiagnostic("grep-view", "Could not serve the grep view; passing through:", error);
    return undefined;
  }
}
