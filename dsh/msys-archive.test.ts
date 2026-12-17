import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, expect, it } from "vitest";

const entry = new URL("../vendor/compact-batching/lib/msys2-archive.js", import.meta.url);
const { ensureArchive, prefetch, dshHome } = await import(entry.href);
const homes: string[] = [];
const bytes = Buffer.from("sample archive");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const manifest = { archive: { bytes: bytes.length, sha256 } };

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "dsh-msys-"));
  homes.push(home);
  return { home, manifest, local: join(home, "offline.tar.gz") };
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

it("shares an atomic download across concurrent callers and repairs corrupt cache entries", async () => {
  const opts = await setup();
  const urls: string[] = [];
  const fetchStream = async (url: URL) => {
    urls.push(url.href);
    return Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]);
  };
  const ensure = () => ensureArchive({ ...opts, fetchStream });
  const paths = await Promise.all(Array.from({ length: 8 }, ensure));
  expect(new Set(paths).size).toBe(1);
  const file = paths[0];
  expect(await readFile(file)).toEqual(bytes);
  expect(await ensure()).toBe(file);
  expect(urls).toEqual([
    "https://github.com/DreamsTOF/dsh-msys2-runtime/releases/download/msys2-" +
      sha256.slice(0, 16) +
      "/msys2-usr.tar.gz",
  ]);
  await writeFile(file, Buffer.alloc(bytes.length));
  expect(await ensure()).toBe(file);
  expect(urls).toHaveLength(2);
  expect(await readFile(file)).toEqual(bytes);
});

it("rejects damaged downloads, cleans staging files and allows offline retries", async () => {
  const opts = await setup();
  for (const bad of [
    Buffer.alloc(bytes.length),
    bytes.subarray(1),
    Buffer.alloc(bytes.length + 1),
  ]) {
    await expect(
      ensureArchive({ ...opts, fetchStream: async () => Readable.from([bad]) }),
    ).rejects.toThrow(/MSYS2 archive/);
    expect(await readdir(join(opts.home, "dsh-compact-batching", "msys2"))).toEqual([]);
  }
  const offline = async () => {
    throw Error("offline");
  };
  await expect(ensureArchive({ ...opts, fetchStream: offline })).rejects.toThrow("offline");
  await writeFile(opts.local, bytes);
  expect(await ensureArchive({ ...opts, fetchStream: offline })).toBe(opts.local);
});

it("skips other platforms and explicit MSYS2 roots without creating a cache", async () => {
  const { home } = await setup();
  const env = { DSH_HOME: home };
  expect(dshHome(env)).toBe(home);
  await prefetch({ platform: "linux", arch: "x64", env });
  await prefetch({ platform: "win32", arch: "arm64", env });
  await prefetch({ platform: "win32", arch: "x64", env: { ...env, DSH_MSYS2_ROOT: "external" } });
  expect(await readdir(home)).toEqual([]);
});
