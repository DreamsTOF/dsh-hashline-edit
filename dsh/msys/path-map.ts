/**
 * POSIX↔Windows path mapping for the msys_bash command adapter.
 *
 * The MSYS2 runtime runs with MSYS_NO_PATHCONV=1, so a Windows-native child
 * receives `/d/...` verbatim and resolves it against the current drive
 * (`D:\d\...`). This module converts only the paths the adapter decides to
 * convert, using the prepared MSYS prefix as the authority for `/tmp`, `/home`,
 * `/usr`, `/etc` and `/var`.
 *
 * @module dsh-hashline-edit/msys/path-map
 */
import { existsSync, statSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";

/** Paths and mounts that decide POSIX↔Windows conversion for one prepared payload. */
export interface PathContext {
  /** The prepared `<prefix>/usr` tree. */
  readonly root: string;
  /** The unpack prefix that MSYS mounts at `/`. */
  readonly prefix: string;
  /** The child's TMPDIR (the unpack prefix's `tmp` directory). */
  readonly tmpDir: string;
  /** The user's real profile directory. */
  readonly home: string;
  /** The DSH home that receives the shim directory. */
  readonly dshHome: string;
  /** Present drive letters (uppercase), e.g. `C`, `D`. */
  readonly drives: ReadonlySet<string>;
}

const WINDOWS_DRIVE = /^([A-Za-z]):(?:[\\/](.*))?$/;
const POSIX_DRIVE = /^\/([A-Za-z])\/(.*)$/;
const CYGDRIVE = /^\/cygdrive\/([A-Za-z])(?:\/(.*))?$/;
const POSIX_ROOT = /^\/(tmp|home|usr|etc|var)(?:\/(.*))?$/;
const UNC_PATH = /^\\\\[^\\/]+[\\/][^\\/]+/;

/** Build a path context from the payload location and the real profile. */
export function createPathContext(options: {
  readonly root: string;
  readonly tmpDir: string;
  readonly home: string;
  readonly dshHome: string;
}): PathContext {
  const drives = new Set<string>();
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code);
    if (existsSync(`${letter}:/`)) drives.add(letter);
  }
  return {
    root: options.root,
    prefix: dirname(options.root),
    tmpDir: options.tmpDir,
    home: options.home,
    dshHome: options.dshHome,
    drives,
  };
}

/** Normalize a Windows path to forward slashes so quoting and JSON stay predictable. */
export function normalizeWindowsPath(value: string): string {
  return value.replaceAll("\\", "/");
}

/** Whether a value is already a Windows absolute path (drive letter or UNC). */
export function isWindowsAbsolute(value: string): boolean {
  return WINDOWS_DRIVE.test(value) || UNC_PATH.test(value);
}

/**
 * Whether an argument value names an absolute POSIX path that maps to a real
 * Windows location. `/F`, `/PID`, `/api/users` and URL paths are rejected:
 * a drive-style match needs the drive to exist, and a single-letter flag has no
 * trailing slash.
 */
export function isPosixPathArg(value: string, context: PathContext): boolean {
  if (value === "" || value.startsWith("//") || value.includes("://")) return false;
  const cygdrive = CYGDRIVE.exec(value);
  if (cygdrive !== null) return true;
  const drive = POSIX_DRIVE.exec(value);
  if (drive !== null) return context.drives.has((drive[1] ?? "").toUpperCase());
  return POSIX_ROOT.test(value);
}

/**
 * Convert one absolute POSIX path to its Windows form, or `undefined` when the
 * value is not a convertible POSIX path. Relative paths and Windows paths pass
 * through unchanged by the caller.
 */
export function toWindowsPath(value: string, context: PathContext): string | undefined {
  if (value === "") return undefined;
  if (isWindowsAbsolute(value)) return normalizeWindowsPath(value);
  const cygdrive = CYGDRIVE.exec(value);
  if (cygdrive !== null) {
    const letter = (cygdrive[1] ?? "").toUpperCase();
    const rest = cygdrive[2] ?? "";
    return rest === "" ? `${letter}:/` : `${letter}:/${rest}`;
  }
  const drive = POSIX_DRIVE.exec(value);
  if (drive !== null) {
    const letter = (drive[1] ?? "").toUpperCase();
    const rest = drive[2] ?? "";
    return `${letter}:/${rest}`;
  }
  const root = POSIX_ROOT.exec(value);
  if (root !== null) {
    const base = normalizeWindowsPath(context.prefix);
    const rest = root[2] ?? "";
    return rest === "" ? `${base}/${root[1]}` : `${base}/${root[1]}/${rest}`;
  }
  if (value === "/") return `${normalizeWindowsPath(context.prefix)}/`;
  if (value === "~") return normalizeWindowsPath(context.home);
  if (value.startsWith("~/")) return `${normalizeWindowsPath(context.home)}/${value.slice(2)}`;
  return undefined;
}

/** Whether a workdir value is absolute without needing the session directory. */
export function isAbsoluteWorkdir(value: unknown, context: PathContext): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed === "") return false;
  if (isWindowsAbsolute(trimmed)) return true;
  if (trimmed === "~" || trimmed.startsWith("~/")) return true;
  if (trimmed.startsWith("//")) return true;
  if (trimmed.startsWith("/")) return toWindowsPath(trimmed, context) !== undefined;
  return false;
}

function assertDirectory(candidate: string, original: unknown): string {
  try {
    const stats = statSync(candidate);
    if (stats.isDirectory()) return candidate;
  } catch {
    // WHY: a missing or unreadable workdir is reported below with the accepted forms.
  }
  throw new Error(
    `INVALID_ARGS: workdir ${JSON.stringify(original)} is not a directory (resolved to ${candidate}); use "D:/path", "/d/path", "/tmp" or a path relative to the session workspace`,
  );
}

/**
 * Resolve a caller workdir to an existing Windows directory. Relative paths
 * resolve against the session directory; `/tmp`, `/home`, `/usr`, `/etc`, `/var`,
 * `/d/...` and `/cygdrive/d/...` map through the prepared MSYS prefix.
 */
export function resolveWorkdir(
  value: unknown,
  context: PathContext,
  basisCwd: string | undefined,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    if (typeof basisCwd !== "string" || basisCwd === "") {
      throw new Error("INVALID_ARGS: the session working directory is unavailable");
    }
    return assertDirectory(normalizeWindowsPath(basisCwd), value);
  }
  const trimmed = value.trim();
  if (isWindowsAbsolute(trimmed)) return assertDirectory(normalizeWindowsPath(trimmed), value);
  if (trimmed === "~" || trimmed.startsWith("~/")) {
    const mapped = toWindowsPath(trimmed, context);
    if (mapped !== undefined) return assertDirectory(mapped, value);
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return assertDirectory(normalizeWindowsPath(trimmed), value);
    const mapped = toWindowsPath(trimmed, context);
    if (mapped === undefined) {
      throw new Error(
        `INVALID_ARGS: ${JSON.stringify(value)} starts with "/" but names no drive; write it as "D:/path" or "/d/path"`,
      );
    }
    return assertDirectory(mapped, value);
  }
  if (typeof basisCwd !== "string" || basisCwd === "") {
    throw new Error("INVALID_ARGS: the session working directory is unavailable");
  }
  return assertDirectory(
    normalizeWindowsPath(resolvePath(normalizeWindowsPath(basisCwd), trimmed)),
    value,
  );
}

/** Convert one argument value that may carry an `=`-joined or flag-prefixed path. */
export function convertPathLikeValue(value: string, context: PathContext): string {
  if (!isPosixPathArg(value, context)) return value;
  return toWindowsPath(value, context) ?? value;
}

/** Convert a `;`-separated path list, converting only segments that are POSIX paths. */
export function convertPathList(value: string, context: PathContext): string {
  if (!value.includes(";")) return convertPathLikeValue(value, context);
  return value
    .split(";")
    .map((segment) => convertPathLikeValue(segment, context))
    .join(";");
}
