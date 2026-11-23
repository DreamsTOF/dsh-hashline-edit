/**
 * The system-ripgrep seam: locate one `rg` executable and run it once.
 *
 * WHY the executable on `PATH` and not the `@vscode/ripgrep` binary the host's built-in grep
 * ships: this plugin is personal tooling for machines where ripgrep is already installed, and the
 * system binary is the one the user keeps current, honours their `ripgreprc` (`RIPGREP_CONFIG_PATH`)
 * and reads the files their own `rg` reads. Nothing is imported and no shell is involved: one
 * spawn, a plain argv vector, both streams captured.
 *
 * @module dsh-hashline-edit/rg/cli
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/** One located executable plus the arguments that always precede the call's own arguments. */
export interface RgInvocation {
  /** Executable to spawn. */
  readonly command: string;
  /** Arguments that always precede the call arguments (unused today; a script layout would fill it). */
  readonly prefixArgs: readonly string[];
  /** The entry point that was found, for refusal text and diagnostics. */
  readonly source: string;
}

/** A located ripgrep, or the reason none could be located. */
export type RgResolution =
  | { readonly ok: true; readonly invocation: RgInvocation }
  | { readonly ok: false; readonly problem: string };

/** Inputs of {@link resolveRgInvocation}; every ambient fact is injectable for tests. */
export interface ResolveRgOptions {
  /** The plugin's `rgPath` config; an empty or absent value falls back to `PATH`. */
  readonly explicitPath?: string | undefined;
  /** The `PATH` value to scan; defaults to `process.env.PATH`. */
  readonly pathValue?: string | undefined;
  /** Target platform; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Existence oracle; defaults to `existsSync`. */
  readonly exists?: ((candidate: string) => boolean) | undefined;
}

/** Executable names to look for on a Windows `PATH`, in precedence order. */
// WHY: a `.cmd`/`.bat` on PATH must be *found* so the refusal can name it instead of silently
// WHY: falling through to "no rg executable"; such an entry is never spawned.
const WINDOWS_RG_NAMES: readonly string[] = ["rg.exe", "rg", "rg.cmd", "rg.bat"];

/** Executable names to look for on a POSIX `PATH`. */
const POSIX_RG_NAMES: readonly string[] = ["rg"];

/** True for a Windows command shim, which cannot be spawned without a shell. */
function isCommandShim(entry: string): boolean {
  const lower = entry.toLowerCase();
  return lower.endsWith(".cmd") || lower.endsWith(".bat");
}

/**
 * Locate the ripgrep executable: an explicit `rgPath` wins, then the first `rg` entry on `PATH`.
 *
 * A `.cmd`/`.bat` shim is refused rather than run through a shell — a shell would re-quote the
 * pattern and target this plugin passes as plain argv.
 */
export function resolveRgInvocation(options: ResolveRgOptions = {}): RgResolution {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const explicit = options.explicitPath?.trim() ?? "";
  if (explicit !== "") {
    if (!exists(explicit)) {
      return { ok: false, problem: `rgPath points at "${explicit}", which does not exist` };
    }
    if (isCommandShim(explicit)) {
      return {
        ok: false,
        problem: `rgPath "${explicit}" is a shell shim; point it at rg.exe instead`,
      };
    }
    return { ok: true, invocation: { command: explicit, prefixArgs: [], source: explicit } };
  }
  const pathValue = options.pathValue ?? process.env.PATH ?? "";
  const separator = platform === "win32" ? ";" : ":";
  const names = platform === "win32" ? WINDOWS_RG_NAMES : POSIX_RG_NAMES;
  let shim: string | undefined;
  for (const directory of pathValue.split(separator)) {
    if (directory === "") continue;
    for (const name of names) {
      const entry = join(directory, name);
      if (!exists(entry)) continue;
      if (isCommandShim(entry)) {
        shim ??= entry;
        continue;
      }
      return { ok: true, invocation: { command: entry, prefixArgs: [], source: entry } };
    }
  }
  if (shim !== undefined) {
    return {
      ok: false,
      problem: `only a shell shim was found at "${shim}"; put the real rg.exe on PATH`,
    };
  }
  return { ok: false, problem: "no rg executable was found on PATH" };
}

/** Default wall clock one search may take before it is killed. */
export const RG_TIMEOUT_MS = 30_000;

/**
 * WHY: cap the capture. A broad pattern over a large tree can print a lot, and a run that somehow
 * loops must not grow the host process without bound; the tool reports a capture overflow as call
 * text instead of parsing a truncated JSON stream (a cut record would parse as malformed).
 */
const MAX_CAPTURE_CHARS = 8_000_000;

/** One search's process facts. */
export interface RgRunOptions {
  /** Working directory the search runs in (the live session directory). */
  readonly cwd: string;
  /** Caller cancellation; aborts the child and rejects with the abort reason. */
  readonly signal: AbortSignal | undefined;
  /** Wall clock budget; defaults to {@link RG_TIMEOUT_MS}. */
  readonly timeoutMs?: number | undefined;
  /** Extra environment entries layered over the host environment. */
  readonly env?: NodeJS.ProcessEnv | undefined;
}

/** A finished search: both streams, the exit code, and how it ended. */
export interface RgRunResult {
  readonly stdout: string;
  readonly stderr: string;
  /** Ripgrep's exit code: `0` matches found, `1` none, `2` an error (bad pattern, unreadable target). */
  readonly code: number | null;
  /** Whether the deadline killed it. */
  readonly timedOut: boolean;
  /** Whether the capture ceiling was reached (the stdout is then incomplete). */
  readonly overflow: boolean;
}

/**
 * Run one ripgrep command and capture its output.
 *
 * The promise resolves for every outcome the caller can report — a non-zero exit, a timeout, a
 * capture overflow — and rejects only for cancellation, so a failed search never becomes an
 * opaque tool error.
 */
export function runRg(
  invocation: RgInvocation,
  args: readonly string[],
  options: RgRunOptions,
): Promise<RgRunResult> {
  options.signal?.throwIfAborted();
  const timeoutMs = options.timeoutMs ?? RG_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // WHY: the transport is machine-read JSON; a colour escape would corrupt a parsed line.
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    ...options.env,
  };
  return new Promise<RgRunResult>((resolve, reject) => {
    const child = spawn(invocation.command, [...invocation.prefixArgs, ...args], {
      cwd: options.cwd,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let overflow = false;
    let settled = false;
    const capture = (current: string, chunk: string): string => {
      if (current.length >= MAX_CAPTURE_CHARS) {
        overflow = true;
        return current;
      }
      const next = current + chunk;
      if (next.length > MAX_CAPTURE_CHARS) {
        overflow = true;
        return next.slice(0, MAX_CAPTURE_CHARS);
      }
      return next;
    };
    const stop = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = (): void => {
      child.kill();
      stop();
      reject(options.signal?.reason ?? new Error("grep run aborted"));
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
      resolve({ stdout, stderr, code, timedOut, overflow });
    });
    options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
