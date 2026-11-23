/**
 * Pure ripgrep arguments and `--json` parsing for the `rg` tool.
 *
 * WHY a JSON transport instead of parsing `rg -n` rows: a match's path may itself contain a colon
 * (a Windows drive letter, a `:name` directory) and its text may contain anything, so a
 * `path:line:text` row cannot be split without guessing. `rg --json` frames each match as its own
 * record — path, 1-based line number and line text arrive as separate fields, exactly what the
 * grep view needs to prove a row against the file on disk before it is served.
 *
 * WHY the same `pattern`/`path`/`include` contract as the host's built-in grep: a model that used that
 * tool once gets the same three arguments here, and the ripgrep extras are strictly opt-in flags.
 *
 * @module dsh-hashline-edit/rg/command
 */
import { isAbsolute, relative } from "node:path";

/** One matched line as ripgrep reported it, before display-path normalization. */
export interface RgMatch {
  /** The path ripgrep printed for the match (relative to its working directory, or as given). */
  readonly path: string;
  /** 1-based line number of the match inside that file. */
  readonly lineNumber: number;
  /** The matched line's text, without its line terminator. */
  readonly line: string;
}

/** Validated `grep` arguments. */
export interface RgInput {
  /** The ripgrep regular expression (or literal text when {@link RgInput.fixedStrings}). */
  readonly pattern: string;
  /** File or directory to search; absent searches the working directory. */
  readonly path?: string;
  /** One positive glob filter for which files to search. */
  readonly include?: string;
  /** Force a case-insensitive search (`-i`); absent keeps ripgrep's smart case. */
  readonly ignoreCase?: boolean;
  /** Treat the pattern as literal text (`-F`) instead of a regular expression. */
  readonly fixedStrings?: boolean;
  /** Only match whole words (`-w`). */
  readonly wordMatch?: boolean;
  /** Also search hidden files and directories (`--hidden`). */
  readonly hidden?: boolean;
  /** Ignore `.gitignore`/`.ignore` rules and search every file (`--no-ignore`). */
  readonly noIgnore?: boolean;
}

/**
 * Reject an `include` that is not ONE positive glob filter: blank strings, negated patterns
 * (`!…`) and comma-separated lists. A comma inside a brace group is fine — `*.{ts,tsx}` is one
 * glob with alternation, not a list.
 *
 * WHY the same rule as the host grep: `include` is the one argument both tools take, so a value
 * accepted by one and refused by the other would make a re-aimed call unpredictable.
 */
function validateInclude(include: string): void {
  if (include.trim().length === 0) throw new Error("include must be a non-empty glob when given");
  if (include.startsWith("!"))
    throw new Error(
      'include must be a positive glob filter; negated patterns ("!…") are not supported',
    );
  let braceDepth = 0;
  for (const character of include) {
    if (character === "{") braceDepth += 1;
    else if (character === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (character === "," && braceDepth === 0) {
      throw new Error(
        "include must be one glob, not a comma-separated list (use {a,b} alternation instead)",
      );
    }
  }
}

/** Read one optional boolean flag, refusing a non-boolean value instead of coercing it. */
function booleanArg(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new Error(`${key} must be a boolean when given`);
  return value;
}

/**
 * Validate the raw tool arguments into {@link RgInput}.
 *
 * The parameter schema already refuses a wrong type; this admission keeps the contract explicit for
 * a direct (nested `run_code`) call and for the value constraints the schema cannot express: a
 * non-EMPTY `pattern` (whitespace is a legitimate regex), a non-blank `path` when given, and a
 * single positive `include` glob. An exact empty `include` is treated as omitted.
 *
 * @param raw - the tool call's raw arguments.
 * @returns the accepted input.
 */
export function parseRgArgs(raw: unknown): RgInput {
  const record = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const pattern = record.pattern;
  if (typeof pattern !== "string" || pattern.length === 0)
    throw new Error("pattern must be a non-empty string");
  const path = record.path;
  if (path !== undefined && (typeof path !== "string" || path.trim().length === 0)) {
    throw new Error("path must be a non-empty string when given");
  }
  const rawInclude = record.include;
  if (rawInclude !== undefined && typeof rawInclude !== "string")
    throw new Error("include must be a string when given");
  const include = rawInclude === "" ? undefined : rawInclude;
  if (include !== undefined) validateInclude(include);
  return {
    pattern,
    ...(path === undefined ? {} : { path: path as string }),
    ...(include === undefined ? {} : { include }),
    ...(booleanArg(record, "ignoreCase") === true ? { ignoreCase: true } : {}),
    ...(booleanArg(record, "fixedStrings") === true ? { fixedStrings: true } : {}),
    ...(booleanArg(record, "wordMatch") === true ? { wordMatch: true } : {}),
    ...(booleanArg(record, "hidden") === true ? { hidden: true } : {}),
    ...(booleanArg(record, "noIgnore") === true ? { noIgnore: true } : {}),
  };
}

/**
 * Build the fixed `rg --json` argv for one `grep` call.
 *
 * Every model-controlled value is a plain argv element — no shell layer exists, so no quoting
 * applies. The pattern rides in `--regexp=` form and the target behind `--`, so a leading-dash
 * value can never be parsed as a flag.
 *
 * @param input - the validated arguments.
 * @returns the complete ripgrep argument vector (excluding the binary itself).
 */
export function buildRgCommand(input: RgInput): string[] {
  const parts = ["--json", `--regexp=${input.pattern}`];
  if (input.include !== undefined) parts.push(`--glob=${input.include}`);
  if (input.ignoreCase === true) parts.push("--ignore-case");
  if (input.fixedStrings === true) parts.push("--fixed-strings");
  if (input.wordMatch === true) parts.push("--word-regexp");
  if (input.hidden === true) parts.push("--hidden");
  if (input.noIgnore === true) parts.push("--no-ignore");
  if (input.path !== undefined) parts.push("--", input.path);
  return parts;
}

/** The uniform malformed-output failure: raw `rg --json` is an internal transport, not a result. */
function malformedRecord(detail: string): Error {
  return new Error(`rg received malformed --json output (${detail})`);
}

/**
 * Parse one `rg --json` NDJSON line into a match, or `undefined` for the non-match record types
 * (`begin`/`end`/`context`/`summary`). A line that is not JSON, or a `match` record missing its
 * path / line number / line content, fails: the transport is internal, so a broken record means
 * the search cannot be proven, not that a partial answer is acceptable. A match whose line is not
 * valid UTF-8 (ripgrep sends base64 `bytes` instead of `text`) yields a placeholder rather than
 * failing the whole search.
 */
function parseRecord(line: string): RgMatch | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw malformedRecord("a line is not JSON");
  }
  if (typeof parsed !== "object" || parsed === null)
    throw malformedRecord("a record is not an object");
  const record = parsed as { type?: unknown; data?: unknown };
  if (record.type !== "match") return undefined;
  if (typeof record.data !== "object" || record.data === null)
    throw malformedRecord("a match record has no data");
  const data = record.data as { path?: unknown; line_number?: unknown; lines?: unknown };
  const pathText =
    typeof data.path === "object" && data.path !== null
      ? (data.path as { text?: unknown }).text
      : undefined;
  if (typeof pathText !== "string") throw malformedRecord("a match record has no path text");
  if (typeof data.line_number !== "number")
    throw malformedRecord("a match record has no line number");
  if (typeof data.lines !== "object" || data.lines === null)
    throw malformedRecord("a match record has no line content");
  const lines = data.lines as { text?: unknown; bytes?: unknown };
  if (typeof lines.text === "string") {
    return { path: pathText, lineNumber: data.line_number, line: lines.text.replace(/\r?\n$/, "") };
  }
  if (typeof lines.bytes === "string") {
    return { path: pathText, lineNumber: data.line_number, line: "(line is not valid UTF-8)" };
  }
  throw malformedRecord("a match record has neither line text nor bytes");
}

/**
 * Parse complete `rg --json` stdout into flat matches, in output order (ripgrep emits one file's
 * matches contiguously and in ascending line order, which the grep view relies on).
 *
 * @param stdout - the complete raw `rg --json` stdout.
 * @returns the flat matches; empty for output with no match records.
 */
export function parseRgOutput(stdout: string): RgMatch[] {
  const matches: RgMatch[] = [];
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    const match = parseRecord(line);
    if (match !== undefined) matches.push(match);
  }
  return matches;
}

/**
 * The model-facing path of one match: `./` stripped, and an absolute path inside the working
 * directory shown relative to it.
 *
 * WHY: ripgrep echoes the operand it was given, so `grep path: "."` would otherwise print
 * `./src/a.ts` and an absolute target would print the whole drive path. Neither is wrong, but the
 * grep view resolves matches back against the working directory and the model reads the shorter
 * form; a path outside the directory is kept absolute because relativizing it would invent `..`
 * segments the search never named.
 */
export function displayPath(rawPath: string, cwd: string): string {
  const stripped = rawPath.startsWith("./") ? rawPath.slice(2) : rawPath;
  if (!isAbsolute(stripped)) return stripped;
  const relativePath = relative(cwd, stripped);
  if (relativePath === "" || isAbsolute(relativePath) || relativePath.startsWith(".."))
    return stripped;
  return relativePath;
}
