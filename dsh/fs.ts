/**
 * Filesystem adapters for the dsh host layer: the local `node:fs` {@link FileIO}
 * seam, plus the M5 read-only `CoreReadIo` bridges (local and `ctx.fs`).
 *
 * Read calls take the `ctx.fs` provider when one is mounted and fall back to
 * local `node:fs`; mutation seams (`writeAtomic`, edit/undo) stay local-only
 * until the M6 target-keyed state and versioned-write work.
 *
 * Every public entry point validates at the boundary: absolute paths, no null
 * bytes, and a legal POSIX access-mode bitmask. OS errors are not swallowed —
 * callers map them to the tool vocabulary they own.
 * @module dsh-hashline-edit/fs
 */
import { constants } from "node:fs";
import {
  access,
  open,
  readFile,
  readdir as readDirectory,
  stat as statPath,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { FileIO, FileStat } from "./contracts.js";
import { FsError, type FileSystem, type FsTarget } from "@deepseek-ai/dsh-fs";
import { MAX_BYTES } from "../src/constants.js";
import { resolveTarget } from "../src/fs-write.js";
import type { CoreFileStat, CoreReadIo } from "../src/io-port.js";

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
function assertNoNullByte(path: string, label = "path"): void {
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
        ino: info.ino,
        ctimeMs: info.ctimeMs,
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

/**
 * Adapt the local {@link FileIO} seam to the core read port. This is the
 * fallback when no `ctx.fs` service is mounted; it reads through `node:fs`.
 */
export function createCoreReadIo(io: FileIO): CoreReadIo {
  return {
    resolve: (path) => {
      assertAbsolutePath(path);
      return resolveTarget(path);
    },
    async stat(path) {
      const info = await io.stat(path);
      if (info === undefined) throw enoent(path);
      const identity =
        info.ino === undefined || info.ctimeMs === undefined
          ? undefined
          : { ino: info.ino, ctimeMs: info.ctimeMs, mtimeMs: info.mtimeMs };
      return {
        size: info.size,
        ...(identity === undefined ? {} : { identity }),
        isFile: () => info.isFile,
        isDirectory: () => info.isDirectory,
      };
    },
    async readRange(path, offset, length, signal) {
      assertAbsolutePath(path);
      assertRange(offset, length);
      signal?.throwIfAborted();
      const handle = await open(path, "r");
      try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, offset);
        signal?.throwIfAborted();
        return new Uint8Array(buffer.buffer, buffer.byteOffset, bytesRead);
      } finally {
        await handle.close();
      }
    },
    readFile: (path, signal) => io.read(path, signal),
    access: (path, mode) => accessPath(path, mode),
  };
}

/**
 * Adapt a mounted `ctx.fs` provider to the core read port. Targets are cached
 * by path and opaque `targetKey`; `resolve` returns the backend's absolute
 * process path (the core's anchor namespace requires an absolute path) while
 * later `stat`/`readRange` calls settle on the cached target without a second
 * path round-trip. `FsInfo.version` stays opaque and is deliberately not turned
 * into a fake inode identity: ADR-0043 adoption is skipped for such targets and
 * the read path falls back to content hashing.
 */
export function createCtxFsCoreReadIo(fs: FileSystem): CoreReadIo {
  const targets = new Map<string, FsTarget>();
  // WHY: one read touches path, targetKey and processPath; a small bounded
  // WHY: cache keeps stat/read on the same target without retaining every path
  // WHY: an agent ever reads for the whole session.
  const remember = (key: string, target: FsTarget): void => {
    targets.set(key, target);
    if (targets.size > 32) {
      const oldest = targets.keys().next().value;
      if (oldest !== undefined) targets.delete(oldest);
    }
  };
  const targetFor = async (path: string): Promise<FsTarget> => {
    const cached = targets.get(path);
    if (cached !== undefined) return cached;
    try {
      assertAbsolutePath(path);
      const target = await fs.resolve(path);
      remember(path, target);
      remember(String(target.targetKey), target);
      return target;
    } catch (error) {
      throw ioError(error);
    }
  };

  const statFor = async (path: string): Promise<CoreFileStat> => {
    const target = await targetFor(path);
    const info = await fs.stat(target).catch((error: unknown) => {
      throw ioError(error);
    });
    if (info === undefined) throw enoent(path);
    return {
      ...(info.size === undefined ? {} : { size: info.size }),
      isFile: () => info.type === "file",
      isDirectory: () => info.type === "directory",
    };
  };

  return {
    async resolve(path) {
      const target = await targetFor(path);
      try {
        // WHY: the core's anchor namespace needs an absolute path, while the
        // WHY: backend target stays opaque. Use the backend's absolute process
        // WHY: path when it is host-absolute; otherwise keep the already-absolute
        // WHY: request path and let the target cache carry identity.
        const processPath = fs.processPath(target);
        const anchorPath = isAbsolute(processPath) ? processPath : path;
        remember(anchorPath, target);
        return anchorPath;
      } catch (error) {
        throw ioError(error);
      }
    },
    stat: statFor,
    async readRange(path, offset, length, signal) {
      assertRange(offset, length);
      const target = await targetFor(path);
      try {
        return await fs.readByteRange(target, { offset, length }, signal);
      } catch (error) {
        throw ioError(error);
      }
    },
    async readFile(path, signal) {
      const target = await targetFor(path);
      try {
        return await fs.readBytes(target, signal, MAX_BYTES);
      } catch (error) {
        throw ioError(error);
      }
    },
    async access(path, mode) {
      assertAccessMode(mode);
      const info = await statFor(path);
      // WHY: the read bridge has no write/execute capability; claiming either
      // WHY: would let a mutating caller proceed against a backend edit cannot reach.
      if ((mode & (constants.W_OK | constants.X_OK)) !== 0) throw accessDenied(path);
      if (!info.isFile() && !info.isDirectory() && mode !== constants.F_OK) {
        throw accessDenied(path);
      }
    },
  };
}

function enoent(path: string): NodeJS.ErrnoException {
  const error = new Error(
    `ENOENT: no such file or directory, stat '${path}'`,
  ) as NodeJS.ErrnoException;
  error.code = "ENOENT";
  return error;
}

function accessDenied(path: string): NodeJS.ErrnoException {
  const error = new Error(`EACCES: permission denied, access '${path}'`) as NodeJS.ErrnoException;
  error.code = "EACCES";
  return error;
}

/** Map `dsh-fs` errors onto the `errCode` vocabulary the core already maps. */
function ioError(error: unknown): Error {
  if (!(error instanceof FsError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  const code =
    error.code === "FS_NOT_FOUND"
      ? "ENOENT"
      : error.code === "FS_PERMISSION_DENIED" || error.code === "FS_SANDBOX_DENIED"
        ? "EACCES"
        : error.code === "FS_TOO_LARGE"
          ? "EFBIG"
          : "EIO";
  const mapped = new Error(error.message) as NodeJS.ErrnoException;
  mapped.code = code;
  return mapped;
}

function assertRange(offset: number, length: number): void {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) {
    throw new RangeError(`invalid read range: offset=${String(offset)} length=${String(length)}`);
  }
}
