import { lstat, mkdir, rename, rm, rmdir } from "node:fs/promises";
import { dirname, parse } from "node:path";
import { DomainError } from "./domain-errors.js";
import { reportDiagnostic } from "./diagnostics.js";
import { resolveTarget } from "./fs-write.js";
import { errCode } from "./utils.js";

/**
 * Filesystem primitives for apply_patch's file lifecycle: classify, create directories, delete a
 * regular file and rename one. Every entry point resolves through {@link resolveTarget}, the same
 * symlink-resolving boundary every read/write uses, so a lifecycle action can never escape it.
 *
 * These are primitives, not a second write engine: file CONTENTS still go through writeAtomic;
 * this module only owns namespace operations that writeAtomic deliberately does not express.
 *
 * @module dsh-hashline-edit/fs-lifecycle
 */

/** The physical kind of a path as the file layer sees it (symlinks resolved first). */
export type PathKind = "file" | "directory" | "other" | "absent";

/** Classify one path through the file layer's symlink-resolving boundary. */
export async function pathKind(path: string): Promise<PathKind> {
  const targetPath = await resolveTarget(path);
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) return "other";
    if (info.isFile()) return "file";
    if (info.isDirectory()) return "directory";
    return "other";
  } catch (error: unknown) {
    if (errCode(error) === "ENOENT") return "absent";
    throw error;
  }
}

/** Create one directory (and missing parents), through the symlink-resolving boundary. */
export async function mkdirp(path: string): Promise<void> {
  if (path.includes("\0")) {
    throw new DomainError("E_INTERNAL_INVARIANT", { message: "Path contains null byte." });
  }
  const targetPath = await resolveTarget(path);
  await mkdir(targetPath, { recursive: true });
}

/**
 * Delete one regular file. Deliberately NOT recursive: a lifecycle delete targets a file, and a
 * directory at the same path is a caller bug that must surface, never be removed wholesale.
 */
export async function removeFile(path: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const targetPath = await resolveTarget(path);
  const kind = await pathKind(targetPath);
  if (kind === "absent") {
    const error = new Error(
      "ENOENT: no such file or directory, unlink '" + targetPath + "'",
    ) as NodeJS.ErrnoException;
    error.code = "ENOENT";
    throw error;
  }
  if (kind !== "file") {
    throw new DomainError("E_INTERNAL_INVARIANT", {
      message: "Refusing to delete a non-file lifecycle target: " + path,
    });
  }
  await rm(targetPath, { force: false });
}

/**
 * Rename one regular file, creating the destination parent first. The destination must not exist:
 * a move never clobbers another file (spec §6: target-exists is a rejection, not an overwrite).
 */
export async function renameFile(from: string, to: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const fromPath = await resolveTarget(from);
  const toPath = await resolveTarget(to);
  const destinationKind = await pathKind(toPath);
  if (destinationKind !== "absent") {
    const error = new Error(
      "EEXIST: file already exists, rename '" + fromPath + "' -> '" + toPath + "'",
    ) as NodeJS.ErrnoException;
    error.code = "EEXIST";
    throw error;
  }
  await mkdirp(dirname(toPath));
  await rename(fromPath, toPath);
}

/**
 * The directories on the way to `path` that do not exist yet, OUTERMOST FIRST. Captured before a
 * lifecycle add writes, so an undo removes exactly the directories the add created and no others.
 */
export async function missingAncestorDirs(path: string): Promise<string[]> {
  const targetPath = await resolveTarget(path);
  const missing: string[] = [];
  let cursor = dirname(targetPath);
  const { root } = parse(cursor);
  while (cursor !== root) {
    try {
      const info = await lstat(cursor);
      if (info.isDirectory()) break;
      break;
    } catch (error: unknown) {
      if (errCode(error) !== "ENOENT") throw error;
      missing.unshift(cursor);
      cursor = dirname(cursor);
    }
  }
  return missing;
}

/**
 * Best-effort removal of directories a lifecycle add created, deepest first. Returns the removed
 * paths. A directory that is no longer empty (an outside writer put something there) is kept.
 */
export async function pruneEmptyDirs(dirs: readonly string[]): Promise<string[]> {
  const removed: string[] = [];
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      await rmdir(dir);
      removed.push(dir);
    } catch (error: unknown) {
      const code = errCode(error);
      if (
        code === "ENOENT" ||
        code === "ENOTEMPTY" ||
        code === "EEXIST" ||
        code === "EPERM" ||
        code === "EISDIR" ||
        code === "ENOTDIR"
      ) {
        continue;
      }
      reportDiagnostic("fs-lifecycle", "failed to prune a lifecycle-created directory:", error);
    }
  }
  return removed;
}
