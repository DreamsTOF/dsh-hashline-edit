/**
 * The diagnostics surface's model-facing text: summary, notes and the guidance every
 * expected failure returns.
 *
 * WHY every expected failure is text rather than an error: a missing toolchain, a missing
 * tsconfig, a timeout or unparseable output is a normal state of an optional surface, and
 * an `isError` result would teach a model the toolset is broken instead of what to change.
 *
 * @module dsh-hashline-edit/diagnostics/messages
 */
import type { DiagnosticsRunResult, DiagnosticsTool } from "./cli.js";

/** The diagnostic counts one summary line reports. */
export interface DiagnosticsCounts {
  readonly total: number;
  readonly errors: number;
  readonly warnings: number;
}

/** How many raw output lines the unparseable fallback shows per stream. */
const TAIL_LINES = 40;

/** `1 error` / `2 errors`: the count and its noun, pluralized. */
function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** The last `max` non-empty-terminated lines of one stream, or the empty string. */
function tailLines(text: string, max: number): string {
  if (text.trim() === "") return "";
  const lines = text.replace(/\r\n/gu, "\n").replace(/\n+$/u, "").split("\n");
  return lines.slice(-max).join("\n");
}

/** The call's summary header: how much the toolchain reported, where, and from which one. */
export function summaryLine(tool: DiagnosticsTool, cwd: string, counts: DiagnosticsCounts): string {
  return `${plural(counts.total, "diagnostic")} (${plural(counts.errors, "error")}, ${plural(
    counts.warnings,
    "warning",
  )}) from ${tool} in ${cwd}`;
}

/** A note saying the call reported only part of what the toolchain found. */
export function showingNote(total: number, shown: number): string {
  return `_Showing the first ${shown} of ${plural(total, "diagnostic")}; raise \`maxDiagnostics\` for the rest._`;
}

/** A note naming how many diagnostics could not be served as rows. */
export function skippedNote(skipped: number): string {
  return (
    `_${plural(skipped, "diagnostic")} skipped: the file could not be served as rows ` +
    "(unreadable, not UTF-8, binary, or the reported line is outside the file)._"
  );
}

/** The clean result: the toolchain ran and reported nothing. */
export function cleanText(tool: DiagnosticsTool, cwd: string): string {
  return `${tool} reported no diagnostics in ${cwd}.`;
}

/** The toolchain is not installed or not locatable. */
export function missingToolchainText(tool: DiagnosticsTool, problem: string): string {
  const hint =
    tool === "tsc"
      ? "Install the project's TypeScript dependency so `node_modules/typescript/bin/tsc` resolves (for this repository: `pnpm install`), or put a `tsc` on PATH."
      : "Install the Rust toolchain (rustup) so `cargo` is on PATH, then retry from the project that holds `Cargo.toml`.";
  return [`${tool} is unavailable for this call: ${problem}.`, hint].join("\n\n");
}

/** `tsc` has no project to check: no tsconfig.json/jsconfig.json at or above the directory. */
export function missingTsconfigText(cwd: string): string {
  return [
    `No tsconfig.json or jsconfig.json was found at or above ${cwd}, so \`tsc\` would have no project to check.`,
    "Run this from (or pass `cwd`) the directory that holds the project's tsconfig.json.",
  ].join("\n\n");
}

/** The requested project directory is not a readable directory. */
export function unusableCwdText(cwd: string): string {
  return [
    `${cwd} is not a readable directory, so no toolchain could run there.`,
    "Pass `cwd` as the project root that holds Cargo.toml or tsconfig.json, or omit it to use the session working directory.",
  ].join("\n\n");
}

/** The toolchain ran past its deadline and was killed. */
export function timeoutText(tool: DiagnosticsTool, timeoutMs: number): string {
  return `${tool} did not finish within ${timeoutMs} ms and was stopped. Retry with a narrower \`cwd\` (one crate or package), or run the project's own check script instead.`;
}

/** The toolchain exited, but nothing in its output parsed into a diagnostic. */
export function rawOutputText(tool: DiagnosticsTool, result: DiagnosticsRunResult): string {
  const exit = result.code === null ? "stopped on a signal" : `exited with code ${result.code}`;
  const sections: string[] = [
    `${tool} ${exit} and printed no diagnostics this tool could parse.`,
    "That usually means the invocation does not match the project (run it from the project root, or pass `cwd`), or the toolchain printed a different output format.",
  ];
  const stdout = tailLines(result.stdout, TAIL_LINES);
  const stderr = tailLines(result.stderr, TAIL_LINES);
  if (stdout !== "") sections.push(`Last lines of stdout:\n\n${stdout}`);
  if (stderr !== "") sections.push(`Last lines of stderr:\n\n${stderr}`);
  if (stdout === "" && stderr === "") sections.push("It printed nothing at all.");
  return sections.join("\n\n");
}

/** The toolchain process could not be launched at all. */
export function launchFailureText(tool: DiagnosticsTool, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `${tool} could not be started: ${message}. Check that the toolchain executable can run in this session.`;
}
