/**
 * The diagnostics toolchain seam: locate one compiler or linter and run it once.
 *
 * WHY a subprocess and not a compiler API: every toolchain this surface supports already
 * prints machine-readable diagnostics (`cargo --message-format=json`, `tsc --pretty false`),
 * so one spawned process reports exactly what the user's own build reports while keeping a
 * Rust and a TypeScript toolchain out of the host bundle.
 *
 * @module dsh-hashline-edit/diagnostics/cli
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";

/** Every toolchain this surface can run, in enum order. */
export const DIAGNOSTICS_TOOL_NAMES = ["cargo-check", "cargo-clippy", "tsc"] as const;

/** One supported toolchain identifier. */
export type DiagnosticsTool = (typeof DIAGNOSTICS_TOOL_NAMES)[number];

/** One located executable plus the arguments that always precede the toolchain arguments. */
export interface DiagnosticsInvocation {
  /** Executable to spawn. */
  readonly command: string;
  /** Arguments that always precede the toolchain arguments: a node runtime and its script. */
  readonly prefixArgs: readonly string[];
  /** The entry point that was found, for refusal text and diagnostics. */
  readonly source: string;
}

/** A located toolchain, or the reason none could be located. */
export type DiagnosticsResolution =
  | { readonly ok: true; readonly invocation: DiagnosticsInvocation }
  | { readonly ok: false; readonly problem: string };

/** Inputs of the resolvers; every ambient fact is injectable for tests. */
export interface ResolveToolchainOptions {
  /** The `PATH` value to scan; defaults to `process.env.PATH`. */
  readonly pathValue?: string | undefined;
  /** Target platform; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Existence oracle; defaults to `existsSync`. */
  readonly exists?: ((candidate: string) => boolean) | undefined;
}

/** The TypeScript compiler script inside an npm layout. */
const TSC_SCRIPT = join("node_modules", "typescript", "bin", "tsc");

/** Executable names to look for on a Windows `PATH`, in precedence order. */
const WINDOWS_CARGO_NAMES: readonly string[] = ["cargo.exe", "cargo.cmd", "cargo.bat", "cargo"];

/** Executable names to look for on a POSIX `PATH`. */
const POSIX_CARGO_NAMES: readonly string[] = ["cargo"];

/** TypeScript shim names to look for on a Windows `PATH`, in precedence order. */
const WINDOWS_TSC_NAMES: readonly string[] = ["tsc.cmd", "tsc.exe", "tsc.bat", "tsc"];

/** TypeScript entry names to look for on a POSIX `PATH`. */
const POSIX_TSC_NAMES: readonly string[] = ["tsc"];

/** True for this surface's toolchain identifiers. */
export function isDiagnosticsTool(value: unknown): value is DiagnosticsTool {
  return typeof value === "string" && (DIAGNOSTICS_TOOL_NAMES as readonly string[]).includes(value);
}

/** The toolchain arguments one call adds to its located executable, spelled once per toolchain. */
const PLANNED_ARGS: Readonly<Record<DiagnosticsTool, readonly string[]>> = {
  "cargo-check": ["check", "--message-format=json", "--quiet"],
  "cargo-clippy": ["clippy", "--message-format=json", "--quiet"],
  tsc: ["--noEmit", "--pretty", "false"],
};

/** The toolchain arguments one call adds to its located executable. */
export function planDiagnosticsArgs(tool: DiagnosticsTool): readonly string[] {
  return PLANNED_ARGS[tool];
}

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

/** The `PATH` directories to scan, in order, with empty entries dropped. */
function pathDirectories(pathValue: string, platform: NodeJS.Platform): string[] {
  const separator = platform === "win32" ? ";" : ":";
  return pathValue.split(separator).filter((directory) => directory !== "");
}

/**
 * Turn one on-disk entry point into a runnable invocation, or refuse it.
 *
 * WHY the plain-entry rule: a `.js` entry always runs under the host node runtime, an
 * `.exe` (or a POSIX script with a shebang) is directly spawnable, and an extensionless
 * file on Windows is the shell script npm writes beside `tsc.cmd` — not runnable there.
 */
function runnableEntry(
  entry: string,
  platform: NodeJS.Platform,
): DiagnosticsInvocation | undefined {
  if (isScript(entry)) return { command: process.execPath, prefixArgs: [entry], source: entry };
  if (isCommandShim(entry)) return undefined;
  const ext = extname(entry).toLowerCase();
  if (ext === "" && platform === "win32") return undefined;
  return { command: entry, prefixArgs: [], source: entry };
}

/** The first existing candidate while walking `start` upward, or undefined at the filesystem root. */
function findUpward(
  start: string,
  candidate: (directory: string) => string,
  exists: (candidate: string) => boolean,
): string | undefined {
  let directory = start;
  for (;;) {
    const entry = candidate(directory);
    if (exists(entry)) return entry;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * Locate the Rust `cargo` executable on `PATH`.
 *
 * A `.cmd`/`.bat` shim is refused rather than run through a shell (a shell would re-quote
 * the arguments this plugin passes), unless a real `cargo.exe` sits in the same directory —
 * the layout a rustup install has.
 */
export function resolveCargoInvocation(
  options: ResolveToolchainOptions = {},
): DiagnosticsResolution {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const names = platform === "win32" ? WINDOWS_CARGO_NAMES : POSIX_CARGO_NAMES;
  let shim: string | undefined;
  for (const directory of pathDirectories(options.pathValue ?? process.env.PATH ?? "", platform)) {
    for (const name of names) {
      const entry = join(directory, name);
      if (!exists(entry)) continue;
      if (isCommandShim(entry)) {
        const sibling = join(directory, "cargo.exe");
        if (!exists(sibling)) {
          shim ??= entry;
          continue;
        }
        return { ok: true, invocation: { command: sibling, prefixArgs: [], source: sibling } };
      }
      const invocation = runnableEntry(entry, platform);
      if (invocation !== undefined) return { ok: true, invocation };
    }
  }
  if (shim !== undefined) {
    return {
      ok: false,
      problem: `only a shell shim was found at "${shim}", which cannot run without a shell; put the real cargo.exe on PATH`,
    };
  }
  return { ok: false, problem: "no cargo executable was found on PATH" };
}

/**
 * Locate the TypeScript compiler: the project's own `node_modules/typescript/bin/tsc`
 * first (it is the version the project compiles with), then a `tsc` on `PATH`, whose
 * npm shim resolves to the same script so no shell is involved.
 */
export function resolveTscInvocation(
  cwd: string,
  options: ResolveToolchainOptions = {},
): DiagnosticsResolution {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const local = findUpward(cwd, (directory) => join(directory, TSC_SCRIPT), exists);
  if (local !== undefined) {
    return {
      ok: true,
      invocation: { command: process.execPath, prefixArgs: [local], source: local },
    };
  }
  const names = platform === "win32" ? WINDOWS_TSC_NAMES : POSIX_TSC_NAMES;
  let shim: string | undefined;
  for (const directory of pathDirectories(options.pathValue ?? process.env.PATH ?? "", platform)) {
    for (const name of names) {
      const entry = join(directory, name);
      if (!exists(entry)) continue;
      if (isCommandShim(entry)) {
        const binDir = dirname(entry);
        for (const root of [binDir, dirname(binDir)]) {
          const script = join(root, TSC_SCRIPT);
          if (!exists(script)) continue;
          return {
            ok: true,
            invocation: { command: process.execPath, prefixArgs: [script], source: script },
          };
        }
        shim ??= entry;
        continue;
      }
      const invocation = runnableEntry(entry, platform);
      if (invocation !== undefined) return { ok: true, invocation };
    }
  }
  if (shim !== undefined) {
    return {
      ok: false,
      problem: `only a shell shim was found at "${shim}", which cannot run without a shell; put the real tsc script on PATH`,
    };
  }
  return {
    ok: false,
    problem: `no TypeScript compiler was found: ${cwd} has no ${TSC_SCRIPT} at or above it, and no tsc is on PATH`,
  };
}

/** Default wall clock one toolchain run may take before it is killed. */
export const DIAGNOSTICS_TIMEOUT_MS = 120_000;

/**
 * WHY: cap the capture. A check over a large workspace can print a lot, and a run that
 * somehow loops must not grow the host process without bound; the tool result is spilled or
 * truncated by the host policy long before this ceiling.
 */
const MAX_CAPTURE_CHARS = 2_000_000;

/** One toolchain run's process facts. */
export interface DiagnosticsRunOptions {
  /** Working directory the toolchain runs in (the project directory). */
  readonly cwd: string;
  /** Caller cancellation; aborts the child and rejects with the abort reason. */
  readonly signal: AbortSignal | undefined;
  /** Wall clock budget; defaults to {@link DIAGNOSTICS_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
  /** Extra environment entries layered over the host environment. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** A finished run: both streams, the exit code and whether the deadline killed it. */
export interface DiagnosticsRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly timedOut: boolean;
}

/**
 * Run one toolchain command and capture its output.
 *
 * The promise resolves for every outcome the caller can report — a non-zero exit, a
 * timeout, a missing executable — and rejects only for cancellation, so a build failure
 * never becomes an opaque tool error.
 */
export function runDiagnosticsCommand(
  invocation: DiagnosticsInvocation,
  args: readonly string[],
  options: DiagnosticsRunOptions,
): Promise<DiagnosticsRunResult> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? DIAGNOSTICS_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // WHY: the diagnostics are a machine surface; a colour escape would corrupt the parsed
    // WHY: text and the anchored rows served from it.
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    CARGO_TERM_COLOR: "never",
    ...options.env,
  };
  return new Promise<DiagnosticsRunResult>((resolve, reject) => {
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
      reject(options.signal?.reason ?? new Error("diagnostics run aborted"));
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
