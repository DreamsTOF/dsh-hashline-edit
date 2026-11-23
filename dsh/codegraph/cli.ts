/**
 * The codegraph CLI seam: locate the installed executable and run one query.
 *
 * WHY a subprocess and not codegraph's own library: `explore`, `node` and `context`
 * print exactly the rendering the codegraph MCP server returns, so a spawned CLI
 * keeps this plugin's output identical to the MCP surface without importing
 * another package's worker pool, daemon and file watchers into the host process.
 *
 * @module dsh-hashline-edit/codegraph/cli
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";

/** The command prefix one codegraph call starts with. */
export interface CodegraphInvocation {
  /** Executable to spawn. */
  readonly command: string;
  /** Arguments that always precede the subcommand: a bundled node runtime and its script. */
  readonly prefixArgs: readonly string[];
  /** The entry point that was found, for refusal text and diagnostics. */
  readonly source: string;
}

/** A located CLI, or the reason none could be located. */
export type CodegraphResolution =
  | { readonly ok: true; readonly invocation: CodegraphInvocation }
  | { readonly ok: false; readonly problem: string };

/** Inputs of {@link resolveCodegraphInvocation}; every ambient fact is injectable for tests. */
export interface ResolveCodegraphOptions {
  /** The plugin's `codegraphPath` config; an empty or absent value falls back to `PATH`. */
  readonly explicitPath?: string | undefined;
  /** The `PATH` value to scan; defaults to `process.env.PATH`. */
  readonly pathValue?: string | undefined;
  /** Target platform; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Existence oracle; defaults to `existsSync`. */
  readonly exists?: ((candidate: string) => boolean) | undefined;
}

/** The script inside an npm install of codegraph (`@colbymchenry/codegraph`). */
const PACKAGE_SCRIPT = join(
  "node_modules",
  "@colbymchenry",
  "codegraph",
  "dist",
  "bin",
  "codegraph.js",
);

/** The script inside the codegraph installer's own layout (`<root>/lib/dist/bin`). */
const BUNDLED_SCRIPT = join("lib", "dist", "bin", "codegraph.js");

/** Executable names to look for on a Windows `PATH`, in precedence order. */
const WINDOWS_SHIM_NAMES: readonly string[] = [
  "codegraph.cmd",
  "codegraph.exe",
  "codegraph.bat",
  "codegraph",
];

/** Executable names to look for on a POSIX `PATH`. */
const POSIX_SHIM_NAMES: readonly string[] = ["codegraph"];

/** True for a JavaScript entry point, which runs under the host node runtime. */
function isScript(entry: string): boolean {
  const ext = extname(entry).toLowerCase();
  return ext === ".js" || ext === ".mjs" || ext === ".cjs";
}

/** True for a Windows command shim, which cannot be spawned without a shell. */
function isCommandShim(entry: string): boolean {
  const lower = entry.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

/**
 * Turn one on-disk entry point into a runnable invocation.
 *
 * WHY the shim branch exists: a `.cmd`/`.bat` cannot be spawned without a shell on
 * Windows, and a shell would re-quote the query text this plugin passes through. The
 * codegraph installer ships its own `node.exe` next to `lib/`, and an npm install ships
 * the same script under `node_modules/`, so either layout runs the script directly.
 */
function invocationOf(
  entry: string,
  platform: NodeJS.Platform,
  exists: (candidate: string) => boolean,
): CodegraphInvocation | undefined {
  if (isScript(entry)) return { command: process.execPath, prefixArgs: [entry], source: entry };
  if (!isCommandShim(entry)) {
    if (platform === "win32" && !entry.toLowerCase().endsWith(".exe")) return undefined;
    return { command: entry, prefixArgs: [], source: entry };
  }
  const binDir = dirname(entry);
  const installRoot = dirname(binDir);
  const candidates: ReadonlyArray<{ readonly command: string; readonly script: string }> = [
    { command: join(installRoot, "node.exe"), script: join(installRoot, BUNDLED_SCRIPT) },
    { command: process.execPath, script: join(binDir, PACKAGE_SCRIPT) },
    { command: process.execPath, script: join(installRoot, PACKAGE_SCRIPT) },
  ];
  for (const candidate of candidates) {
    if (!exists(candidate.script)) continue;
    if (candidate.command !== process.execPath && !exists(candidate.command)) continue;
    return { command: candidate.command, prefixArgs: [candidate.script], source: entry };
  }
  return undefined;
}

/**
 * Locate the codegraph CLI: an explicit `codegraphPath` wins, then the first runnable
 * `codegraph` entry on `PATH`.
 */
export function resolveCodegraphInvocation(
  options: ResolveCodegraphOptions = {},
): CodegraphResolution {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const explicit = options.explicitPath?.trim() ?? "";
  if (explicit !== "") {
    if (!exists(explicit)) {
      return { ok: false, problem: `codegraphPath points at "${explicit}", which does not exist` };
    }
    const invocation = invocationOf(explicit, platform, exists);
    if (invocation === undefined) {
      return {
        ok: false,
        problem: `codegraphPath "${explicit}" is not a runnable codegraph entry point`,
      };
    }
    return { ok: true, invocation };
  }
  const pathValue = options.pathValue ?? process.env.PATH ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? WINDOWS_SHIM_NAMES : POSIX_SHIM_NAMES;
  for (const directory of pathValue.split(separator)) {
    if (directory === "") continue;
    for (const name of names) {
      const entry = join(directory, name);
      if (!exists(entry)) continue;
      const invocation = invocationOf(entry, platform, exists);
      if (invocation !== undefined) return { ok: true, invocation };
    }
  }
  return { ok: false, problem: "no codegraph executable was found on PATH" };
}

/** Default wall clock one codegraph query may take before it is killed. */
export const CODEGRAPH_TIMEOUT_MS = 120_000;

/**
 * WHY: cap the capture. A query over a large repository can print a lot, and a
 * run that somehow loops must not grow the host process without bound; the tool
 * result is spilled or truncated by the host policy long before this ceiling.
 */
const MAX_CAPTURE_CHARS = 2_000_000;

/** One query's process facts. */
export interface CodegraphRunOptions {
  /** Working directory the CLI runs in (the session's live directory). */
  readonly cwd: string;
  /** Caller cancellation; aborts the child and rejects with the abort reason. */
  readonly signal: AbortSignal | undefined;
  /** Wall clock budget; defaults to {@link CODEGRAPH_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
  /** Extra environment entries layered over the host environment. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** A finished query: both streams, the exit code and whether the deadline killed it. */
export interface CodegraphRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly timedOut: boolean;
}

/**
 * Run one codegraph subcommand and capture its output.
 *
 * The promise resolves for every outcome the caller can report — a non-zero exit,
 * a timeout, a missing executable — and rejects only for cancellation, so a query
 * failure never becomes an opaque tool error.
 */
export function runCodegraph(
  invocation: CodegraphInvocation,
  args: readonly string[],
  options: CodegraphRunOptions,
): Promise<CodegraphRunResult> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? CODEGRAPH_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // WHY: the CLI is a machine surface here; ANSI color would corrupt anchored rows.
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    ...options.env,
  };
  return new Promise<CodegraphRunResult>((resolve, reject) => {
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd: options.cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const capture = (current: string, chunk: string): string =>
      current.length >= MAX_CAPTURE_CHARS ? current : (current + chunk).slice(0, MAX_CAPTURE_CHARS);
    const stop = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      child.kill();
      stop();
      reject(options.signal?.reason ?? new Error("codegraph call aborted"));
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = capture(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = capture(stderr, chunk);
    });
    child.on("error", (error) => {
      stop();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      stop();
      resolve({ stdout, stderr, code, timedOut });
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
