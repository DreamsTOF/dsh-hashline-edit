/**
 * The diagnostics source-view seam: turn each parsed diagnostic's location into
 * `HASH│content` rows served to the calling session.
 *
 * A toolchain prints a path and a line, never source, so unlike the codegraph view there is
 * no printed block to verify against. The seam therefore fails closed the other way: it
 * resolves the printed path to an existing file, decodes it through the read tool's governed
 * decode, serves the [line-context, line+context] window through that same seam, and checks
 * every served row against the decoded line before it is returned. A diagnostic whose file
 * cannot be resolved or decoded is skipped — a guessed anchor is worse than none.
 *
 * The rows stay byte-identical to a `read` page, so the row a diagnostic points at cannot be
 * marked inside them; the block's header line above the rows names it instead.
 *
 * @module dsh-hashline-edit/diagnostics/view
 */
import { dirname, isAbsolute } from "node:path";

import { reportDiagnostic } from "../../src/diagnostics.js";
import { HASH_SEP } from "../../src/hashline/hash-identity.js";
import { lineGutter } from "../../src/hashline/gutter.js";
import { toCwd } from "../../src/paths.js";
import type { ToolDependencies } from "../contracts.js";
import { decodeFileLines, serveFileLines } from "../tools/read.js";
import type { ParsedDiagnostic } from "./parse.js";

/** One view request: the selected diagnostics plus where their paths resolve. */
export interface DiagnosticsViewRequest {
  /** The selected diagnostics, in the order the toolchain printed them. */
  readonly diagnostics: readonly ParsedDiagnostic[];
  /** Absolute directory the toolchain ran in; relative printed paths resolve from it. */
  readonly cwd: string;
  /** Served lines above and below each diagnostic's own line. */
  readonly contextLines: number;
  /** Session identity that keys the served anchors. */
  readonly sessionKey: string;
  /** Caller cancellation. */
  readonly signal: AbortSignal | undefined;
  /** Execution passed through to the host observation channel. */
  readonly exec: object;
}

/** The served blocks plus what could not be served. */
export interface DiagnosticsViewResult {
  /** One block per served diagnostic: marker header, detail lines, anchored rows. */
  readonly blocks: readonly string[];
  /** How many diagnostics could not be served as rows. */
  readonly skipped: number;
  /** Absolute paths whose rows were served, ascending. */
  readonly servedFiles: readonly string[];
}

/** Per-call state shared by the block resolutions. */
interface ViewState {
  readonly deps: ToolDependencies;
  readonly cwd: string;
  readonly contextLines: number;
  readonly sessionKey: string;
  readonly signal: AbortSignal | undefined;
  readonly resolved: Map<string, Promise<string | undefined>>;
  readonly decoded: Map<string, Promise<string[] | undefined>>;
  readonly served: Set<string>;
}

/** The marker header above one block: level, code, message and the printed location. */
function headerOf(diagnostic: ParsedDiagnostic): string {
  const code = diagnostic.code === undefined ? "" : `[${diagnostic.code}]`;
  return `${diagnostic.level}${code} ${diagnostic.message} — ${diagnostic.file}:${diagnostic.line}:${diagnostic.column}`;
}

/** The label and continuation lines printed between a block's header and its rows. */
function detailOf(diagnostic: ParsedDiagnostic): string[] {
  const lines: string[] = [];
  if (diagnostic.label !== undefined) lines.push(`  ${diagnostic.label}`);
  for (const line of diagnostic.detail ?? []) lines.push(`  ${line.trim()}`);
  return lines;
}

/** A file's stat through the local IO seam, or undefined when it cannot be read. */
async function statOnce(state: ViewState, candidate: string): Promise<boolean> {
  try {
    const info = await state.deps.io.stat(candidate, state.signal);
    return info?.isFile === true;
  } catch {
    // WHY: an unreadable candidate is not evidence the file is absent; the caller tries the
    // WHY: next candidate and skips the diagnostic when none of them is a file.
    return false;
  }
}

/**
 * Resolve one printed path to the file on disk.
 *
 * Cargo prints paths relative to its workspace root, which may be the toolchain's own cwd or
 * any directory above it, so a relative path is tried against the cwd and then against each
 * ancestor — the same walk a shell would need, without spawning `cargo metadata`.
 */
function resolveOnce(state: ViewState, printed: string): Promise<string | undefined> {
  const cached = state.resolved.get(printed);
  if (cached !== undefined) return cached;
  const pending = (async (): Promise<string | undefined> => {
    if (isAbsolute(printed)) return (await statOnce(state, printed)) ? printed : undefined;
    let directory = state.cwd;
    for (;;) {
      state.signal?.throwIfAborted();
      const candidate = toCwd(printed, directory);
      if (await statOnce(state, candidate)) return candidate;
      const parent = dirname(directory);
      if (parent === directory) return undefined;
      directory = parent;
    }
  })();
  state.resolved.set(printed, pending);
  return pending;
}

/** The file's visible lines through the read seam, cached per view. */
function decodeOnce(state: ViewState, file: string): Promise<string[] | undefined> {
  const cached = state.decoded.get(file);
  if (cached !== undefined) return cached;
  const pending = (async (): Promise<string[] | undefined> => {
    try {
      return await decodeFileLines(state.deps, {
        path: file,
        cwd: state.cwd,
        signal: state.signal,
      });
    } catch {
      // WHY: a binary or non-UTF-8 target cannot produce anchors, which is exactly the
      // WHY: skip condition; the diagnostic is counted as skipped by the caller.
      return undefined;
    }
  })();
  state.decoded.set(file, pending);
  return pending;
}

/** The 1-based line numbers of one closed window. */
function windowOf(start: number, end: number): number[] {
  const lines: number[] = [];
  for (let line = start; line <= end; line += 1) lines.push(line);
  return lines;
}

/** Serve one diagnostic's window as anchored rows, or undefined when it cannot be served. */
async function rowsOf(
  state: ViewState,
  diagnostic: ParsedDiagnostic,
): Promise<string[] | undefined> {
  const absolutePath = await resolveOnce(state, diagnostic.file);
  if (absolutePath === undefined) return undefined;
  const disk = await decodeOnce(state, absolutePath);
  if (disk === undefined || disk.length === 0) return undefined;
  if (diagnostic.line < 1 || diagnostic.line > disk.length) return undefined;
  const start = Math.max(1, diagnostic.line - state.contextLines);
  const end = Math.min(disk.length, diagnostic.line + state.contextLines);
  const lineNumbers = windowOf(start, end);
  try {
    const served = await serveFileLines(state.deps, {
      path: absolutePath,
      cwd: state.cwd,
      sessionKey: state.sessionKey,
      signal: state.signal,
      lineNumbers,
    });
    if (served.length !== lineNumbers.length) return undefined;
    const rows: string[] = [];
    for (const row of served) {
      if (disk[row.line - 1] !== row.text) return undefined;
      rows.push(`${lineGutter(row.line)}${row.hash}${HASH_SEP}${row.text}`);
    }
    state.served.add(absolutePath);
    return rows;
  } catch (error) {
    reportDiagnostic(
      "diagnostics-view",
      `Could not serve ${diagnostic.file}; skipping that diagnostic:`,
      error,
    );
    return undefined;
  }
}

/**
 * Serve every selected diagnostic's window and render one block per served diagnostic.
 * Diagnostics whose file cannot be served are counted, never guessed over.
 */
export async function anchorDiagnosticsView(
  deps: ToolDependencies,
  request: DiagnosticsViewRequest,
): Promise<DiagnosticsViewResult> {
  const state: ViewState = {
    deps,
    cwd: request.cwd,
    contextLines: request.contextLines,
    sessionKey: request.sessionKey,
    signal: request.signal,
    resolved: new Map(),
    decoded: new Map(),
    served: new Set(),
  };
  const blocks: string[] = [];
  let skipped = 0;
  for (const diagnostic of request.diagnostics) {
    request.signal?.throwIfAborted();
    const rows = await rowsOf(state, diagnostic);
    if (rows === undefined) {
      skipped += 1;
      continue;
    }
    blocks.push([headerOf(diagnostic), ...detailOf(diagnostic), ...rows].join("\n"));
  }
  for (const absolutePath of state.served) {
    await deps.observations?.publish(
      absolutePath,
      request.exec,
      request.signal === undefined ? undefined : { signal: request.signal },
    );
  }
  return { blocks, skipped, servedFiles: [...state.served].sort() };
}
