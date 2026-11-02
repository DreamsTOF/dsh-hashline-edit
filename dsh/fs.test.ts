/**
 * Local `FileIO` boundary checks: request-shape validation happens before any
 * OS call, and the node:fs implementation round-trips bytes safely.
 */
import { constants } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileValidationError,
  LocalFileIO,
  accessPath,
  assertAbsolutePath,
  assertAccessMode,
  resolveRequestPath,
} from "./fs.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-host-fs-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("dsh fs validation", () => {
  it("rejects relative paths and null bytes before touching the OS", () => {
    expect(() => assertAbsolutePath("relative.txt")).toThrowError(FileValidationError);
    expect(() => assertAbsolutePath("bad\0name")).toThrowError(/null byte/);
    expect(() => resolveRequestPath("file.txt", "relative-cwd")).toThrowError(/absolute/);
    expect(() => resolveRequestPath("", process.cwd())).toThrowError(/must not be empty/);
  });

  it("validates POSIX access-mode bitmasks", () => {
    expect(assertAccessMode(constants.F_OK)).toBe(0);
    expect(assertAccessMode(constants.R_OK | constants.W_OK)).toBe(constants.R_OK | constants.W_OK);
    expect(() => assertAccessMode(-1)).toThrowError(FileValidationError);
    expect(() => assertAccessMode(8)).toThrowError(/bitmask/);
    expect(() => assertAccessMode(1.5)).toThrowError(FileValidationError);
  });

  it("round-trips read/write/stat/readdir through the local IO", async () => {
    const dir = await tempDir();
    const file = join(dir, "note.txt");
    const io = new LocalFileIO();

    await io.write(file, new Uint8Array([0x68, 0x69, 0x0a]));
    expect(Buffer.from(await io.read(file)).toString("utf8")).toBe("hi\n");

    const stat = await io.stat(file);
    expect(stat).toMatchObject({ path: file, size: 3, isFile: true, isDirectory: false });
    expect(await io.stat(join(dir, "missing.txt"))).toBeUndefined();
    expect(await io.readdir(dir)).toEqual(["note.txt"]);
  });

  it("surfaces access errors for a missing path", async () => {
    const dir = await tempDir();
    await expect(accessPath(join(dir, "missing.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
