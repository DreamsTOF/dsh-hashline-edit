import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPathContext,
  isAbsoluteWorkdir,
  isPosixPathArg,
  resolveWorkdir,
  toWindowsPath,
  type PathContext,
} from "../../dsh/msys/path-map.js";

const created: string[] = [];
let context: PathContext;
let drive: string;

function setup(): PathContext {
  const base = mkdtempSync(join(tmpdir(), "dsh-path-map-"));
  created.push(base);
  mkdirSync(join(base, "usr", "bin"), { recursive: true });
  mkdirSync(join(base, "tmp"), { recursive: true });
  mkdirSync(join(base, "home", "alice"), { recursive: true });
  mkdirSync(join(base, "work"), { recursive: true });
  context = createPathContext({
    root: join(base, "usr"),
    tmpDir: join(base, "tmp"),
    home: join(base, "home", "alice"),
    dshHome: join(base, "dsh"),
  });
  drive = [...context.drives][0] ?? "C";
  return context;
}

function forward(value: string): string {
  return value.replaceAll("\\", "/");
}

afterEach(() => {
  while (created.length > 0) {
    const directory = created.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("createPathContext", () => {
  it("derives the prefix from the usr root and records existing drives", () => {
    const ctx = setup();
    expect(forward(ctx.prefix)).toBe(forward(join(created[0] ?? "", "")));
    expect(ctx.drives.has(drive)).toBe(true);
    expect(ctx.dshHome).toBe(join(created[0] ?? "", "dsh"));
  });
});

describe("toWindowsPath", () => {
  it("maps POSIX mount points through the prepared prefix", () => {
    const ctx = setup();
    const prefix = forward(ctx.prefix);
    expect(toWindowsPath("/tmp", ctx)).toBe(prefix + "/tmp");
    expect(toWindowsPath("/tmp/a b/c", ctx)).toBe(prefix + "/tmp/a b/c");
    expect(toWindowsPath("/home/alice", ctx)).toBe(prefix + "/home/alice");
    expect(toWindowsPath("/usr/bin", ctx)).toBe(prefix + "/usr/bin");
    expect(toWindowsPath("/etc/hosts", ctx)).toBe(prefix + "/etc/hosts");
    expect(toWindowsPath("/var/log", ctx)).toBe(prefix + "/var/log");
    expect(toWindowsPath("/", ctx)).toBe(prefix + "/");
  });

  it("maps drive paths, cygdrive paths and home paths", () => {
    const ctx = setup();
    const lower = drive.toLowerCase();
    expect(toWindowsPath("/" + lower + "/proj/a.txt", ctx)).toBe(drive + ":/proj/a.txt");
    expect(toWindowsPath("/cygdrive/" + lower + "/x", ctx)).toBe(drive + ":/x");
    expect(toWindowsPath("/cygdrive/" + lower, ctx)).toBe(drive + ":/");
    expect(toWindowsPath("~", ctx)).toBe(forward(ctx.home));
    expect(toWindowsPath("~/notes.md", ctx)).toBe(forward(ctx.home) + "/notes.md");
    expect(toWindowsPath("D:\\work\\a.txt", ctx)).toBe("D:/work/a.txt");
  });

  it("leaves flags, URL paths and relative values alone", () => {
    const ctx = setup();
    expect(toWindowsPath("/F", ctx)).toBeUndefined();
    expect(toWindowsPath("/api/users", ctx)).toBeUndefined();
    expect(toWindowsPath("relative/path", ctx)).toBeUndefined();
    expect(toWindowsPath("https://example.com/d/x", ctx)).toBeUndefined();
    expect(toWindowsPath("//server/share", ctx)).toBeUndefined();
  });
});

describe("isPosixPathArg", () => {
  it("accepts existing drive paths and mount points only", () => {
    const ctx = setup();
    const lower = drive.toLowerCase();
    expect(isPosixPathArg("/" + lower + "/proj", ctx)).toBe(true);
    expect(isPosixPathArg("/cygdrive/" + lower + "/proj", ctx)).toBe(true);
    expect(isPosixPathArg("/tmp", ctx)).toBe(true);
    expect(isPosixPathArg("/home/alice", ctx)).toBe(true);
    expect(isPosixPathArg("/F", ctx)).toBe(false);
    expect(isPosixPathArg("/PID", ctx)).toBe(false);
    expect(isPosixPathArg("/api/users", ctx)).toBe(false);
    expect(isPosixPathArg("//server/share", ctx)).toBe(false);
    expect(isPosixPathArg("https://example.com/d/x", ctx)).toBe(false);
  });

  it("rejects a drive-style path whose drive does not exist", () => {
    const ctx = setup();
    const missing = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].find((letter) => !ctx.drives.has(letter));
    if (missing === undefined) return;
    expect(isPosixPathArg("/" + missing.toLowerCase() + "/x", ctx)).toBe(false);
  });
});

describe("resolveWorkdir", () => {
  it("maps /tmp and relative paths against the session workspace", () => {
    const ctx = setup();
    expect(resolveWorkdir("/tmp", ctx, undefined)).toBe(forward(join(ctx.prefix, "tmp")));
    expect(resolveWorkdir("work", ctx, join(created[0] ?? ""))).toBe(
      forward(join(created[0] ?? "", "work")),
    );
    expect(resolveWorkdir(undefined, ctx, join(created[0] ?? "", "work"))).toBe(
      forward(join(created[0] ?? "", "work")),
    );
  });

  it("rejects missing directories, missing drives and relative paths without a basis", () => {
    const ctx = setup();
    expect(() => resolveWorkdir("/tmp/missing", ctx, undefined)).toThrow(/INVALID_ARGS: workdir/);
    expect(() => resolveWorkdir("/no-such-drive-here/x", ctx, undefined)).toThrow(
      /INVALID_ARGS:.*names no drive/,
    );
    expect(() => resolveWorkdir("relative", ctx, undefined)).toThrow(
      /INVALID_ARGS: the session working directory is unavailable/,
    );
  });

  it("accepts Windows absolute workdirs and rejects missing ones", () => {
    const ctx = setup();
    const work = forward(join(created[0] ?? "", "work"));
    expect(resolveWorkdir(work, ctx, undefined)).toBe(work);
    expect(() => resolveWorkdir(work + "/nope", ctx, undefined)).toThrow(/INVALID_ARGS: workdir/);
  });
});

describe("isAbsoluteWorkdir", () => {
  it("classifies absolute and relative forms", () => {
    const ctx = setup();
    expect(isAbsoluteWorkdir("D:/x", ctx)).toBe(true);
    expect(isAbsoluteWorkdir("/tmp", ctx)).toBe(true);
    expect(isAbsoluteWorkdir("~/x", ctx)).toBe(true);
    expect(isAbsoluteWorkdir("/F", ctx)).toBe(false);
    expect(isAbsoluteWorkdir("relative", ctx)).toBe(false);
    expect(isAbsoluteWorkdir(undefined, ctx)).toBe(false);
    expect(isAbsoluteWorkdir("", ctx)).toBe(false);
  });
});
