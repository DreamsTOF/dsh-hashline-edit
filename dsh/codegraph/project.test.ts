/**
 * The codegraph project lookup: nearest `.codegraph` at or above a directory, bounded by
 * the repository root and by the rule that an ancestor index alone does not claim a
 * directory below it.
 */
import {
  mkdir,
  mkdtemp,
  readdir as fsReaddir,
  readFile as fsReadFile,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import type { FileIO } from "../contracts.js";
import { CODEGRAPH_DIR, resolveProjectPath } from "./project.js";

const roots: string[] = [];

const io: FileIO = {
  async read(path, signal) {
    signal?.throwIfAborted();
    return new Uint8Array(await fsReadFile(path));
  },
  async write(path, data, signal) {
    signal?.throwIfAborted();
    await writeFile(path, data);
  },
  async stat(path, signal) {
    signal?.throwIfAborted();
    try {
      const info = await fsStat(path);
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
  },
  async readdir(path, signal) {
    signal?.throwIfAborted();
    return (await fsReaddir(path)).sort();
  },
};

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-codegraph-project-"));
  roots.push(dir);
  return dir;
}

/** Mark a directory as a repository root (`mkdir .git` is enough for the marker). */
async function markRepository(dir: string): Promise<void> {
  await mkdir(join(dir, ".git"), { recursive: true });
}

describe("resolveProjectPath", () => {
  it("returns the directory itself when it holds the index", async () => {
    const root = await tempDir();
    await mkdir(join(root, CODEGRAPH_DIR));
    await expect(resolveProjectPath(io, { cwd: root })).resolves.toEqual({
      ok: true,
      projectPath: root,
      distance: 0,
    });
  });

  it("walks up to a repository root that holds the index", async () => {
    const root = await tempDir();
    const nested = join(root, "packages", "app", "src");
    await mkdir(join(root, CODEGRAPH_DIR));
    await markRepository(root);
    await mkdir(nested, { recursive: true });
    await expect(resolveProjectPath(io, { cwd: nested })).resolves.toEqual({
      ok: true,
      projectPath: root,
      distance: 3,
    });
  });

  it("does not let a plain ancestor index claim a nested repository", async () => {
    const root = await tempDir();
    const nested = join(root, "packages", "app");
    await mkdir(join(root, CODEGRAPH_DIR));
    await markRepository(nested);
    await expect(resolveProjectPath(io, { cwd: nested })).resolves.toEqual({
      ok: false,
      searchedFrom: nested,
    });
  });

  it("honours an explicit project path", async () => {
    const root = await tempDir();
    const other = await tempDir();
    await markRepository(root);
    await mkdir(join(root, CODEGRAPH_DIR));
    await expect(resolveProjectPath(io, { cwd: other, requested: root })).resolves.toEqual({
      ok: true,
      projectPath: root,
      distance: 0,
    });
  });

  it("reports the searched directory when nothing is indexed", async () => {
    const root = await tempDir();
    const found = await resolveProjectPath(io, { cwd: root });
    expect(found.ok).toBe(false);
    if (found.ok) return;
    expect(found.searchedFrom).toBe(root);
  });
});
