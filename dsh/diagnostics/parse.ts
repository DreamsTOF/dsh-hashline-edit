/**
 * The compiler-output parsers: one structured diagnostic per reported error or warning.
 *
 * Cargo and clippy print one JSON object per line (`reason: "compiler-message"`), so a
 * diagnostic's level, code and primary span are read structurally. `tsc --pretty false`
 * prints `file(line,col): error TSxxxx: message` plus indented continuation lines, so its
 * parser consumes a matched line together with the lines indented under it.
 *
 * Anything that does not parse is skipped rather than guessed over, and a run whose whole
 * output is unparsed is reported by the caller as raw guidance text.
 *
 * @module dsh-hashline-edit/diagnostics/parse
 */
import type { DiagnosticsTool } from "./cli.js";

/** One parsed compiler diagnostic, already resolved to an editable location. */
export interface ParsedDiagnostic {
  /** Severity as the toolchain printed it (`error`, `warning`, `note`, …). */
  readonly level: string;
  /** The toolchain's own code, e.g. `E0308` (cargo) or `TS2322` (tsc), when it printed one. */
  readonly code?: string | undefined;
  /** The diagnostic's headline message. */
  readonly message: string;
  /** The file as the toolchain printed it: relative to its own root, or absolute. */
  readonly file: string;
  /** 1-based line the primary span starts at. */
  readonly line: number;
  /** 1-based column the primary span starts at. */
  readonly column: number;
  /** The primary span's own label, which names what is wrong at that line. */
  readonly label?: string | undefined;
  /** Indented continuation lines the toolchain printed under the diagnostic (tsc's detail). */
  readonly detail?: readonly string[] | undefined;
}

/** A JSON object view of an unknown value, for the cargo record shape. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A non-empty string, when the value is one. */
function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A 1-based integer position, when the value is one. */
function positionOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** One primary span of a cargo compiler message. */
interface CargoSpan {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly label: string | undefined;
}

/** The primary span of one cargo message, or undefined when it names no file. */
function primarySpanOf(message: Record<string, unknown>): CargoSpan | undefined {
  const spans = message.spans;
  if (!Array.isArray(spans)) return undefined;
  for (const candidate of spans) {
    const span = recordOf(candidate);
    if (span === undefined || span.is_primary !== true) continue;
    const file = textOf(span.file_name);
    const line = positionOf(span.line_start);
    if (file === undefined || line === undefined) continue;
    return {
      file,
      line,
      column: positionOf(span.column_start) ?? 1,
      label: textOf(span.label),
    };
  }
  return undefined;
}

/** One parsed `cargo --message-format=json` line, or undefined when it is not a diagnostic. */
function parseCargoLine(line: string): ParsedDiagnostic | undefined {
  if (!line.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // WHY: cargo interleaves non-JSON lines (build-script output) with its records; an
    // WHY: unparsed line is skipped, never repaired.
    return undefined;
  }
  const record = recordOf(parsed);
  if (record === undefined || record.reason !== "compiler-message") return undefined;
  const message = recordOf(record.message);
  if (message === undefined) return undefined;
  const level = textOf(message.level);
  const headline = textOf(message.message);
  if (level === undefined || headline === undefined) return undefined;
  const span = primarySpanOf(message);
  if (span === undefined) return undefined;
  const code = textOf(recordOf(message.code)?.code);
  return {
    level,
    ...(code === undefined ? {} : { code }),
    message: headline,
    file: span.file,
    line: span.line,
    column: span.column,
    ...(span.label === undefined ? {} : { label: span.label }),
  };
}

/** One `file(line,col): error TSxxxx: message` line. */
const TSC_DIAGNOSTIC = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/u;

/** An indented line, which `tsc --pretty false` prints as a diagnostic's detail. */
const TSC_CONTINUATION = /^\s+\S/u;

/** Parse cargo/clippy's JSON-lines output. */
export function parseCargoOutput(stdout: string): readonly ParsedDiagnostic[] {
  const diagnostics: ParsedDiagnostic[] = [];
  for (const line of stdout.replace(/\r\n/gu, "\n").split("\n")) {
    const diagnostic = parseCargoLine(line);
    if (diagnostic !== undefined) diagnostics.push(diagnostic);
  }
  return diagnostics;
}

/** Parse `tsc --pretty false` output, folding each diagnostic's indented detail into it. */
export function parseTscOutput(stdout: string): readonly ParsedDiagnostic[] {
  const lines = stdout.replace(/\r\n/gu, "\n").split("\n");
  const diagnostics: ParsedDiagnostic[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const match = TSC_DIAGNOSTIC.exec(line);
    if (match === null) {
      index += 1;
      continue;
    }
    const file = textOf(match[1]);
    const lineNumber = positionOf(Number(match[2]));
    const level = textOf(match[4]);
    const message = textOf(match[6]);
    if (
      file === undefined ||
      lineNumber === undefined ||
      level === undefined ||
      message === undefined
    ) {
      index += 1;
      continue;
    }
    const detail: string[] = [];
    let next = index + 1;
    while (next < lines.length && TSC_CONTINUATION.test(lines[next] ?? "")) {
      detail.push((lines[next] ?? "").trimEnd());
      next += 1;
    }
    const column = positionOf(Number(match[3])) ?? 1;
    diagnostics.push({
      level,
      code: match[5] ?? "TS0000",
      message,
      file,
      line: lineNumber,
      column,
      ...(detail.length === 0 ? {} : { detail }),
    });
    index = next;
  }
  return diagnostics;
}

/** Parse one toolchain's captured stdout into structured diagnostics. */
export function parseDiagnostics(
  tool: DiagnosticsTool,
  stdout: string,
): readonly ParsedDiagnostic[] {
  return tool === "tsc" ? parseTscOutput(stdout) : parseCargoOutput(stdout);
}
