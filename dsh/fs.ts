/**
 * Local `node:fs` implementation of the dsh host {@link FileIO} seam.
 *
 * M1 uses local files only: the upstream core (`src/file-content`,
 * `src/mutation-engine`, `src/edit-tool`) is node:fs-bound, so a `ctx.fs`
 * bridge would be a false abstraction until the core accepts an injected IO
 * port. See `dsh/README.md` §ctx.fs deferral for the migration trigger.
 *
 * Every public entry point validates at the boundary: absolute paths, no null
 * bytes, and a legal POSIX access-mode bitmask. OS errors are not swallowed —
 * callers map them to the tool vocabulary they own.
 * @module dsh-hashline-edit/fs
 */
import { constants } from "node:fs";
import {
  access,
  readFile,
  readdir as readDirectory,
  stat as statPath,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { FileIO, FileStat } from "./contracts.js";

/** Stable codes for request-shape failures raised before any OS call. */
export type FileValidationCode =
  | "E_PATH_EMPTY"
  | "E_PATH_NULL_BYTE"
  | "E_PATH_NOT_ABSOLUTE"
  | "E_ACCESS_MODE";

/** A boundary-validation failure: the request never reached the filesystem. */
export class FileValidationError extends Error {
  constructor(
    readonly code: FileValidationCode,
    message: string,
  ) {
    super(message);
    this.name = "FileValidationError";
  }
}

/** The legal POSIX access bits (`F_OK` is the empty mask). */
const ACCESS_MODE_MASK = constants.R_OK | constants.W_OK | constants.X_OK;

/**
 * Reject a path containing a NUL byte before it crosses into the OS layer.
 * Node accepts the string but native calls truncate at NUL, which turns a
 * validation bug into an unrelated-file read/write.
 */
export function assertNoNullByte(path: string, label = "path"): void {
  if (path.includes("\0")) {
    throw new FileValidationError("E_PATH_NULL_BYTE", `${label} contains a null byte`);
  }
}

/**
 * Validate that a path is already absolute. Tool request paths are resolved
 * against the session cwd by {@link resolveRequestPath} first; everything
 * below that boundary must not silently depend on `process.cwd()`.
 */
export function assertAbsolutePath(path: string): string {
  if (path.length === 0) {
    throw new FileValidationError("E_PATH_EMPTY", "path must not be empty");
  }
  assertNoNullByte(path);
  if (!isAbsolute(path)) {
    throw new FileValidationError("E_PATH_NOT_ABSOLUTE", `path must be absolute: ${path}`);
  }
  return path;
}

/**
 * Resolve a model-supplied request path against the session working directory.
 * Absolute inputs pass through unchanged; relative inputs are normalized
 * against `cwd` (which the tool boundary guarantees is absolute).
 */
export function resolveRequestPath(requestPath: string, cwd: string): string {
  if (requestPath.length === 0) {
    throw new FileValidationError("E_PATH_EMPTY", "path must not be empty");
  }
  assertNoNullByte(requestPath);
  assertAbsolutePath(cwd);
  const resolved = isAbsolute(requestPath) ? requestPath : resolve(cwd, requestPath);
  return assertAbsolutePath(resolved);
}

/**
 * Validate a POSIX access-mode bitmask (`fs.constants.R_OK | W_OK | X_OK`).
 * `F_OK` (0) is legal; unknown bits or negative/non-integer values are not.
 */
export function assertAccessMode(mode: number): number {
  if (!Number.isInteger(mode) || mode < 0 || (mode & ~ACCESS_MODE_MASK) !== 0) {
    throw new FileValidationError(
      "E_ACCESS_MODE",
      `access mode must be a non-negative R_OK|W_OK|X_OK bitmask, got ${String(mode)}`,
    );
  }
  return mode;
}

/** Validate and `access(2)` one absolute path with an explicit mode. */
export async function accessPath(path: string, mode: number = constants.R_OK): Promise<void> {
  assertAbsolutePath(path);
  assertAccessMode(mode);
  await access(path, mode);
}

/**
 * `FileIO` over `node:fs/promises`.
 *
 * `write` is a direct whole-file replacement, not an atomic temp+rename: the
 * upstream core owns its transactional write path, and M1 exposes this seam
 * only to dsh host code/tests. A future ctx.fs bridge supplies atomicity from
 * the provider's `writeText`.
 */
export class LocalFileIO implements FileIO {
  async read(path: string, signal?: AbortSignal): Promise<Uint8Array> {
    assertAbsolutePath(path);
    signal?.throwIfAborted();
    const bytes = await readFile(path, signal === undefined ? undefined : { signal });
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  async write(path: string, data: Uint8Array | string, signal?: AbortSignal): Promise<void> {
    assertAbsolutePath(path);
    signal?.throwIfAborted();
    await writeFile(path, data, signal === undefined ? undefined : { signal });
  }

  async stat(path: string, signal?: AbortSignal): Promise<FileStat | undefined> {
    assertAbsolutePath(path);
    try {
      const info = await statPath(path);
      signal?.throwIfAborted();
      return {
        path,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async readdir(path: string, signal?: AbortSignal): Promise<string[]> {
    assertAbsolutePath(path);
    signal?.throwIfAborted();
    const entries = await readDirectory(path, { withFileTypes: true });
    signal?.throwIfAborted();
    return entries.map((entry) => entry.name).sort();
  }
}

/** Create the M1 local filesystem seam. */
export function createLocalFileIO(): FileIO {
  return new LocalFileIO();
}
