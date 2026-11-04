/**
 * Filesystem adapters for the dsh host layer: the local `node:fs` {@link FileIO}
 * seam, plus the M5 read-only `CoreReadIo` bridges (local and `ctx.fs`).
 *
 * Read calls take the `ctx.fs` provider when one is mounted and fall back to
 * local `node:fs`; mutation seams (`writeAtomic`, apply_patch/undo) stay local-only
 * until the M6 target-keyed state and versioned-write work.
 *
 * The `ctx.fs` bridge also carries the host observation channel
 * ({@link createCtxFsBridge}): the read bridge keeps the target and version each
 * `stat` reported, so a successful call can publish `fs/observed` — the state
 * the host's read-before-write guard is built from. Without a mounted provider
 * there is no channel at all: a consumer must never manufacture the provider's
 * own `FsTarget` or `FsVersion`.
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
import type { FileIO, FileStat, FsObservationChannel } from "./contracts.js";
import type { Context } from "@deepseek-ai/cordis";
import {
  FsError,
  type FileSystem,
  type FsObservation,
  type FsTarget,
  type FsVersion,
} from "@deepseek-ai/dsh-fs";
import { MAX_BYTES } from "../src/constants.js";
import { resolveTarget } from "../src/fs-write.js";
import { mkdirp, removeFile, renameFile } from "../src/fs-lifecycle.js";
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
  async remove(path: string, signal?: AbortSignal): Promise<void> {
    assertAbsolutePath(path);
    signal?.throwIfAborted();
    await removeFile(path, signal);
  }

  async rename(from: string, to: string, signal?: AbortSignal): Promise<void> {
    assertAbsolutePath(from);
    assertAbsolutePath(to);
    signal?.throwIfAborted();
    await renameFile(from, to, signal);
  }

  async mkdir(path: string, signal?: AbortSignal): Promise<void> {
    assertAbsolutePath(path);
    signal?.throwIfAborted();
    await mkdirp(path);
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
 * One successful `stat` through the `ctx.fs` bridge: the target it settled on
 * and the provider's opaque version token for it.
 */
export type CtxFsStatObserver = (target: FsTarget, version: FsVersion) => void;

/**
 * Adapt a mounted `ctx.fs` provider to the core read port. Targets are cached
 * by path and opaque `targetKey`; `resolve` returns the backend's absolute
 * process path (the core's anchor namespace requires an absolute path) while
 * later `stat`/`readRange` calls settle on the cached target without a second
 * path round-trip. `FsInfo.version` stays opaque and is deliberately not turned
 * into a fake inode identity: ADR-0043 adoption is skipped for such targets and
 * the read path falls back to content hashing.
 * @param fs - the mounted provider.
 * @param onStat - receives the target and provider version of every successful
 *   `stat`. `CoreFileStat` has no field for the version, so without this hook the
 *   freshness token the observation channel needs would be dropped.
 * @returns the read port the core consumes.
 */
export function createCtxFsCoreReadIo(fs: FileSystem, onStat?: CtxFsStatObserver): CoreReadIo {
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
    // WHY: here and not at the call site: this is the only place that holds both
    // WHY: the resolved target and the provider's version, and the version is a
    // WHY: branded token that cannot be reconstructed from the stat we return.
    onStat?.(target, info.version);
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

/** The read bridge plus the observation channel for one mounted `ctx.fs`. */
export interface CtxFsBridge {
  /** The read port the core consumes. */
  readonly io: CoreReadIo;
  /** The channel that publishes `fs/observed` and dispatches `fs/write-intent`. */
  readonly observations: FsObservationChannel;
}

/**
 * Bound on the version memo. WHY: an entry is only useful to the call that is
 * publishing right now, and a session reads far more files than a channel ever
 * needs to remember.
 */
const MAX_OBSERVED_TARGETS = 64;

/**
 * Build the read bridge and the observation channel over one `ctx.fs` provider.
 *
 * Both share one resolved-target cache, and the bridge reports every `stat` it
 * performs, so a successful read publishes the exact version it saw instead of
 * paying for a second provider round-trip.
 *
 * @param ctx - the context that owns the observed tool calls. Publishing from
 *   the agent's own scope keeps a scope-filtered host listener on that agent.
 * @param fs - the mounted provider.
 * @param warn - host diagnostic sink for a publication that could not complete.
 * @returns the bridge and its channel.
 */
export function createCtxFsBridge(
  ctx: Context,
  fs: FileSystem,
  warn: (message: string) => void,
): CtxFsBridge {
  // WHY: keyed by targetKey rather than by path spelling: the read path may stat
  // WHY: the backend's process path while the tool publishes the request path, and
  // WHY: both name the same file.
  const versions = new Map<string, FsVersion>();
  const remember = (target: FsTarget, version: FsVersion): void => {
    const key = String(target.targetKey);
    versions.delete(key);
    versions.set(key, version);
    while (versions.size > MAX_OBSERVED_TARGETS) {
      const oldest = versions.keys().next().value;
      if (oldest === undefined) break;
      versions.delete(oldest);
    }
  };
  return {
    io: createCtxFsCoreReadIo(fs, remember),
    observations: createCtxFsObservations(ctx, fs, versions, warn),
  };
}

/** True for the provider's "no such target" signal, whichever way it is reported. */
function isNotFound(error: unknown): boolean {
  return error instanceof FsError && error.code === "FS_NOT_FOUND";
}

/** Resolve through the provider; `undefined` when this backend cannot name the path at all. */
async function resolveQuietly(
  fs: FileSystem,
  path: string,
  signal: AbortSignal | undefined,
): Promise<FsTarget | undefined> {
  try {
    return await fs.resolve(path, signal === undefined ? {} : { signal });
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/**
 * The channel behind {@link createCtxFsBridge}.
 *
 * Publishing is best-effort by contract: the host treats a throwing `fs/observed`
 * listener as a failed tool call, but this plugin is a guest in that pipeline — a
 * policy fault must not turn a working read or edit into a model-facing error, so
 * every failure is reported through `warn` and the tool result stays untouched.
 */
function createCtxFsObservations(
  ctx: Context,
  fs: FileSystem,
  versions: Map<string, FsVersion>,
  warn: (message: string) => void,
): FsObservationChannel {
  // WHY: one call can reach the same target twice — a write plus its re-encode,
  // WHY: a read plus the write hook's auto-read — and the host's policy state is
  // WHY: keyed by target, so a repeat only inflates its bookkeeping. Publish at
  // WHY: most once per call and file.
  const published = new WeakMap<object, Set<string>>();

  const firstTime = (exec: object | undefined, path: string): boolean => {
    if (exec === undefined) return true;
    const seen = published.get(exec);
    if (seen === undefined) {
      published.set(exec, new Set([path]));
      return true;
    }
    if (seen.has(path)) return false;
    seen.add(path);
    return true;
  };

  /** What the provider says about the target now, reusing an in-flight stat when allowed. */
  const observationFor = async (
    target: FsTarget,
    fresh: boolean,
    signal: AbortSignal | undefined,
  ): Promise<FsObservation> => {
    const key = String(target.targetKey);
    const known = versions.get(key);
    versions.delete(key);
    if (!fresh && known !== undefined) {
      // WHY: consume instead of read: an entry is trustworthy only while the stat
      // WHY: that produced it is still the one publishing — the read that just
      // WHY: returned. Keeping it would let a later publish report a version this
      // WHY: call never observed.
      return { kind: "present", version: known };
    }
    const info = await fs.stat(target, signal).catch((error: unknown) => {
      if (isNotFound(error)) return undefined;
      throw error;
    });
    return info === undefined ? { kind: "absent" } : { kind: "present", version: info.version };
  };

  return {
    async publish(absolutePath, exec, options) {
      if (!firstTime(exec, absolutePath)) return;
      let target: FsTarget;
      let observation: FsObservation;
      try {
        const resolved = await resolveQuietly(fs, absolutePath, options?.signal);
        // WHY: an unresolvable path is not an absent file: this backend cannot
        // WHY: name the target, so there is no identity to observe it under.
        if (resolved === undefined) return;
        target = resolved;
        observation = await observationFor(target, options?.fresh === true, options?.signal);
      } catch (error) {
        warn(`fs/observed publication failed for ${absolutePath}: ${errorMessage(error)}`);
        return;
      }
      // WHY: the event itself is synchronous and side-effect-only — the host's
      // WHY: policy records it into a WeakMap and never awaits listener promises.
      // WHY: Only discovering the target and version above is async; a throwing
      // WHY: recorder must not fail the tool call, so it is contained here.
      try {
        ctx.emit("fs/observed", target, observation, exec);
      } catch (error) {
        warn(`fs/observed listener failed for ${absolutePath}: ${errorMessage(error)}`);
      }
    },
    async announceWrite(absolutePath, exec, signal) {
      try {
        const target = await resolveQuietly(fs, absolutePath, signal);
        if (target === undefined) return;
        // WHY: the write is about to move this target's version, so a memo entry
        // WHY: taken before it must never feed a later publish.
        versions.delete(String(target.targetKey));
        await ctx.waterfall("fs/write-intent", target, exec, () => undefined);
      } catch (error) {
        warn(`fs/write-intent dispatch failed for ${absolutePath}: ${errorMessage(error)}`);
      }
    },
  };
}

/** Diagnostic text for a caught value without assuming it is an `Error`. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
