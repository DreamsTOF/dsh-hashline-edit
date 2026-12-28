import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SHIM_SET_VERSION, ensureShimDir, type ShimOptions } from "../../dsh/msys/shims.js";

const PREFIX = "C:/msys2";
const SHIM_NAMES = [
  "python3",
  "python3.cmd",
  "unzip",
  "diff",
  "cmp",
  "cmp-shim.mjs",
  "xxd",
  "make",
];
const roots: string[] = [];

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "dsh-msys-shims-"));
  roots.push(home);
  return home;
}

function ensure(home: string): string {
  const options: ShimOptions = { dshHome: home, prefix: PREFIX };
  const dir = ensureShimDir(options);
  if (dir === undefined) throw new Error("ensureShimDir returned undefined");
  return dir;
}

function setup(): { home: string; dir: string; work: string } {
  const home = tempHome();
  const dir = ensure(home);
  const work = join(home, "cases");
  mkdirSync(work);
  return { home, dir, work };
}

function writeCase(work: string, name: string, content: string): string {
  const file = join(work, name);
  writeFileSync(file, content);
  return file;
}

function runCmp(shimDir: string, args: string[]) {
  return spawnSync(process.execPath, [join(shimDir, "cmp-shim.mjs"), ...args], {
    encoding: "utf8",
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("ensureShimDir", () => {
  it("materialises the versioned shim directory with every script and the marker", () => {
    const home = tempHome();
    const dir = ensure(home);
    expect(dir).toBe(join(home, "dsh-compact-batching", "msys-shims", `v${SHIM_SET_VERSION}`));
    expect(SHIM_SET_VERSION).toBeGreaterThan(0);
    expect(statSync(dir).isDirectory()).toBe(true);
    for (const name of SHIM_NAMES) {
      expect(statSync(join(dir, name)).isFile()).toBe(true);
    }
    expect(readFileSync(join(dir, ".shim-version"), "utf8")).toBe(String(SHIM_SET_VERSION));
  });

  it("returns undefined for an empty, blank or non-string dshHome", () => {
    expect(ensureShimDir({ dshHome: "", prefix: PREFIX })).toBeUndefined();
    expect(ensureShimDir({ dshHome: "   ", prefix: PREFIX })).toBeUndefined();
    expect(ensureShimDir({ dshHome: 42 as unknown as string, prefix: PREFIX })).toBeUndefined();
    expect(ensureShimDir({ dshHome: null as unknown as string, prefix: PREFIX })).toBeUndefined();
    expect(
      ensureShimDir({ dshHome: undefined as unknown as string, prefix: PREFIX }),
    ).toBeUndefined();
  });

  it("is idempotent and does not rewrite scripts when the marker matches", () => {
    const home = tempHome();
    const dir = ensure(home);
    const names = [...SHIM_NAMES, ".shim-version"];
    const before = new Map(
      names.map((name) => {
        const file = join(dir, name);
        return [
          name,
          { content: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs },
        ] as const;
      }),
    );
    expect(ensure(home)).toBe(dir);
    for (const name of names) {
      const file = join(dir, name);
      expect(readFileSync(file, "utf8")).toBe(before.get(name)?.content);
      expect(statSync(file).mtimeMs).toBe(before.get(name)?.mtimeMs);
    }
    writeFileSync(join(dir, "python3"), "sentinel");
    expect(ensure(home)).toBe(dir);
    expect(readFileSync(join(dir, "python3"), "utf8")).toBe("sentinel");
  });

  it("regenerates the shim set when the marker is stale or missing", () => {
    const home = tempHome();
    const dir = ensure(home);
    writeFileSync(join(dir, "python3"), "stale");
    writeFileSync(join(dir, ".shim-version"), "stale-version");
    expect(ensure(home)).toBe(dir);
    expect(readFileSync(join(dir, "python3"), "utf8")).toBe('#!/bin/sh\nexec python "$@"\n');
    expect(readFileSync(join(dir, ".shim-version"), "utf8")).toBe(String(SHIM_SET_VERSION));
    writeFileSync(join(dir, "unzip"), "stale");
    rmSync(join(dir, ".shim-version"));
    expect(ensure(home)).toBe(dir);
    expect(readFileSync(join(dir, "unzip"), "utf8")).toContain("bsdtar");
  });

  it("returns undefined when the shim cache cannot be materialised", () => {
    const home = tempHome();
    const blocker = join(home, "blocked");
    writeFileSync(blocker, "not a directory");
    expect(ensureShimDir({ dshHome: join(blocker, "nested"), prefix: PREFIX })).toBeUndefined();
  });
});

describe("generated shim scripts", () => {
  it("writes the python3 launcher and its cmd wrapper", () => {
    const dir = ensure(tempHome());
    expect(readFileSync(join(dir, "python3"), "utf8")).toBe('#!/bin/sh\nexec python "$@"\n');
    expect(readFileSync(join(dir, "python3.cmd"), "utf8")).toBe("@echo off\r\npython %*\r\n");
  });

  it("writes POSIX sh scripts with LF endings and a shebang", () => {
    const dir = ensure(tempHome());
    for (const name of ["python3", "unzip", "diff", "cmp", "xxd", "make"]) {
      const content = readFileSync(join(dir, name), "utf8");
      expect(content.startsWith("#!/bin/sh\n")).toBe(true);
      expect(content.includes("\r")).toBe(false);
      expect(content.endsWith("\n")).toBe(true);
    }
    const mjs = readFileSync(join(dir, "cmp-shim.mjs"), "utf8");
    expect(mjs.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(mjs.includes("\r")).toBe(false);
  });

  it("unzip wraps bsdtar for extract, list, stdout and directory targets", () => {
    const dir = ensure(tempHome());
    const script = readFileSync(join(dir, "unzip"), "utf8");
    expect(script).toContain("bsdtar -tf");
    expect(script).toContain("bsdtar -xOf");
    expect(script).toContain("bsdtar -xf");
    expect(script).toContain(' -C "$outdir"');
    expect(script).toContain('-- "$@"');
    expect(script).toContain("unzip: unsupported option");
    expect(script).toContain("exit 2");
  });

  it("diff wraps git diff --no-index and converts POSIX paths with cygpath", () => {
    const dir = ensure(tempHome());
    const script = readFileSync(join(dir, "diff"), "utf8");
    expect(script).toContain("git diff --no-index");
    expect(script).toContain("cygpath -w");
    expect(script).toContain("--quiet");
    expect(script).toContain("--ignore-all-space");
    expect(script).toContain("--ignore-space-change");
    expect(script).toContain("--ignore-blank-lines");
    expect(script).toContain('opts="$opts -u"');
    expect(script).toContain("diff: unsupported option");
    expect(script).toContain('exec git diff --no-index $opts -- "$@"');
  });

  it("cmp converts POSIX paths with cygpath and runs the generated node script", () => {
    const dir = ensure(tempHome());
    const script = readFileSync(join(dir, "cmp"), "utf8");
    expect(script).toContain("cygpath -w");
    expect(script).toContain("cmp-shim.mjs");
    expect(script).toContain("cmp: unsupported option");
    expect(script).toContain("cmp: invalid byte count for -n");
    const execLine = script.split("\n").find((line) => line.startsWith("exec node ")) ?? "";
    const start = execLine.indexOf('"') + 1;
    const end = execLine.indexOf('"', start);
    const runner = execLine.slice(start, end);
    expect(runner.endsWith("cmp-shim.mjs")).toBe(true);
    expect(statSync(runner).isFile()).toBe(true);
    expect(execLine.endsWith('-- "$@"')).toBe(true);
  });

  it("xxd wraps od for default, plain, limit and offset modes", () => {
    const dir = ensure(tempHome());
    const script = readFileSync(join(dir, "xxd"), "utf8");
    expect(script).toContain("od");
    expect(script).toContain("-Ax -tx1z -v");
    expect(script).toContain("-An -tx1 -v");
    expect(script).toContain("tr -d");
    expect(script).toContain('-N "$limit"');
    expect(script).toContain('-j "$skip"');
    expect(script).toContain("xxd: unsupported option -r");
    expect(script).toContain("exit 2");
  });

  it("make forwards to mingw32-make or explains the missing payload", () => {
    const dir = ensure(tempHome());
    const script = readFileSync(join(dir, "make"), "utf8");
    expect(script).toContain("command -v mingw32-make");
    expect(script).toContain('exec mingw32-make "$@"');
    expect(script).toContain(
      "make: not installed in the MSYS2 payload; use the project build tool (npm/pnpm/cargo/go/mvn) or install make",
    );
    expect(script).toContain("exit 127");
  });
});

describe("cmp-shim.mjs", () => {
  it("exits 0 for identical files and 1 with offset and octal values for different files", () => {
    const { dir, work } = setup();
    const a = writeCase(work, "a.bin", "abc");
    const b = writeCase(work, "b.bin", "abc");
    const c = writeCase(work, "c.bin", "abd");
    const same = runCmp(dir, [a, b]);
    expect(same.status).toBe(0);
    expect(same.stdout).toBe("");
    expect(same.stderr).toBe("");
    const diff = runCmp(dir, [a, c]);
    expect(diff.status).toBe(1);
    expect(diff.stdout).toContain("differ: byte 3");
    expect(diff.stdout).toContain("143");
    expect(diff.stdout).toContain("144");
    expect(diff.stderr).toBe("");
  });

  it("supports silent, list and prefix-limit modes", () => {
    const { dir, work } = setup();
    const a = writeCase(work, "a.bin", "abc");
    const c = writeCase(work, "c.bin", "abd");
    const silent = runCmp(dir, ["-s", a, c]);
    expect(silent.status).toBe(1);
    expect(silent.stdout).toBe("");
    expect(silent.stderr).toBe("");
    const clustered = runCmp(dir, ["-sl", a, c]);
    expect(clustered.status).toBe(1);
    expect(clustered.stdout).toBe("");
    const left = writeCase(work, "left.bin", "abcd");
    const right = writeCase(work, "right.bin", "aXcY");
    const listed = runCmp(dir, ["-l", left, right]);
    expect(listed.status).toBe(1);
    expect(listed.stdout).toBe("2 142 130\n4 144 131\n");
    expect(listed.stderr).toBe("");
    const limitedList = runCmp(dir, ["-l", "-n", "2", left, right]);
    expect(limitedList.status).toBe(1);
    expect(limitedList.stdout).toBe("2 142 130\n");
    const sameList = runCmp(dir, ["-l", a, a]);
    expect(sameList.status).toBe(0);
    expect(sameList.stdout).toBe("");
  });

  it("limits comparison with -n in separate and attached forms", () => {
    const { dir, work } = setup();
    const a = writeCase(work, "a.bin", "abc");
    const c = writeCase(work, "c.bin", "abd");
    expect(runCmp(dir, ["-n", "2", a, c]).status).toBe(0);
    expect(runCmp(dir, ["-n2", a, c]).status).toBe(0);
    expect(runCmp(dir, ["-n", "0", a, c]).status).toBe(0);
    const full = runCmp(dir, ["-n", "3", a, c]);
    expect(full.status).toBe(1);
    expect(full.stdout).toContain("differ: byte 3");
  });

  it("reports EOF differences when one file is a prefix of the other", () => {
    const { dir, work } = setup();
    const short = writeCase(work, "short.bin", "abc");
    const long = writeCase(work, "long.bin", "abcd");
    const eof = runCmp(dir, [short, long]);
    expect(eof.status).toBe(1);
    expect(eof.stdout).toBe("");
    expect(eof.stderr).toContain("EOF");
    const silent = runCmp(dir, ["-s", short, long]);
    expect(silent.status).toBe(1);
    expect(silent.stdout).toBe("");
    expect(silent.stderr).toBe("");
    const listed = runCmp(dir, ["-l", short, long]);
    expect(listed.status).toBe(1);
    expect(listed.stdout).toBe("");
    expect(listed.stderr).toContain("EOF");
  });

  it("exits 2 for usage, option and IO errors", () => {
    const { dir, work } = setup();
    const a = writeCase(work, "a.bin", "abc");
    const missing = runCmp(dir, [a, join(work, "missing.bin")]);
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("cmp: cannot open");
    const unknown = runCmp(dir, ["-z", a, a]);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unsupported option -z");
    const badCount = runCmp(dir, ["-n", "abc", a, a]);
    expect(badCount.status).toBe(2);
    expect(badCount.stderr).toContain("invalid byte count");
    const oneFile = runCmp(dir, [a]);
    expect(oneFile.status).toBe(2);
    expect(oneFile.stderr).toContain("usage:");
    expect(runCmp(dir, []).status).toBe(2);
  });
});
