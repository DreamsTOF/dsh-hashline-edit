import { lstat, mkdir, realpath, rename, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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

/**
 * True when `path` resolves inside `root` once every existing symlink/junction component is
 * followed. A missing tail is checked against its nearest existing ancestor: an Add File under a
 * junction ancestor therefore fails before mkdir can create anything outside the workspace.
 */
export async function isPathWithinWorkspace(root: string, path: string): Promise<boolean> {
  const absolutePath = resolve(path);
  const { root: fsRoot } = parse(absolutePath);
  let cursor = fsRoot;
  for (const part of absolutePath
    .slice(fsRoot.length)
    .split(sep)
    .filter((value) => value.length > 0)) {
    cursor = join(cursor, part);
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) return false;
      // WHY: Windows junctions are reparse points that some Node builds do not classify as
      // WHY: symlinks; a realpath that differs from the lexical path proves a link component.
      if ((await realpath(cursor)) !== cursor) return false;
    } catch (error: unknown) {
      if (errCode(error) === "ENOENT") break;
      throw error;
    }
  }
  const rootReal = await realpath(resolve(root));
  let ancestor = absolutePath;
  for (;;) {
    try {
      const real = await realpath(ancestor);
      const rel = relative(rootReal, real);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    } catch (error: unknown) {
      if (errCode(error) !== "ENOENT") throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) return false;
      ancestor = parent;
    }
  }
}

/** Throw the E_PATCH_SYNTAX boundary refusal for one escaping lifecycle path. */
export async function assertPathWithinWorkspace(root: string, path: string): Promise<void> {
  if (!(await isPathWithinWorkspace(root, path))) {
    throw new DomainError("E_PATCH_SYNTAX", {
      message: `path escapes the workspace through a symlink or junction: ${path}`,
      path,
    });
  }
}

/** Create one directory (and missing parents), through the symlink-resolving boundary. */
export async function mkdirp(path: string, workspaceRoot?: string): Promise<void> {
  if (path.includes("\0")) {
    throw new DomainError("E_INTERNAL_INVARIANT", { message: "Path contains null byte." });
  }
  if (workspaceRoot !== undefined) await assertPathWithinWorkspace(workspaceRoot, path);
  const targetPath = await resolveTarget(path);
  await mkdir(targetPath, { recursive: true });
  if (workspaceRoot !== undefined) await assertPathWithinWorkspace(workspaceRoot, path);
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
export async function renameFile(
  from: string,
  to: string,
  signal?: AbortSignal,
  workspaceRoot?: string,
): Promise<void> {
  signal?.throwIfAborted();
  if (workspaceRoot !== undefined) {
    await assertPathWithinWorkspace(workspaceRoot, from);
    await assertPathWithinWorkspace(workspaceRoot, to);
  }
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
  await mkdirp(dirname(toPath), workspaceRoot);
  if (workspaceRoot !== undefined) await assertPathWithinWorkspace(workspaceRoot, to);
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
