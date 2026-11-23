/**
 * The system-ripgrep seam: resolution precedence and real process handling.
 *
 * Every ambient fact (PATH, platform, existence) is injected, so the resolution cases describe the
 * two real layouts — an explicit `rgPath` and a `PATH` entry — without depending on the host's own
 * install; the spawn case runs the real `rg` when one is present.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { resolveRgInvocation, runRg } from "./cli.js";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-rg-cli-"));
  roots.push(dir);
  return dir;
}

/** An existence oracle over an explicit set of paths, case- and separator-insensitive on Windows. */
function existsAmong(paths: readonly string[]): (candidate: string) => boolean {
  const known = new Set(paths.map((path) => path.replaceAll("\\", "/").toLowerCase()));
  return (candidate) => known.has(candidate.replaceAll("\\", "/").toLowerCase());
}

describe("rg resolution", () => {
  it("prefers an explicit rgPath", () => {
    const resolution = resolveRgInvocation({
      explicitPath: "C:/tools/rg.exe",
      platform: "win32",
      exists: existsAmong(["C:/tools/rg.exe"]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe("C:/tools/rg.exe");
    expect(resolution.invocation.prefixArgs).toEqual([]);
  });

  it("refuses an explicit rgPath that does not exist", () => {
    const resolution = resolveRgInvocation({
      explicitPath: "C:/tools/missing.exe",
      exists: () => false,
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.problem).toContain("does not exist");
  });

  it("refuses an explicit shell shim instead of running it through a shell", () => {
    const resolution = resolveRgInvocation({
      explicitPath: "C:/tools/rg.cmd",
      platform: "win32",
      exists: () => true,
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.problem).toContain("shell shim");
  });

  it("takes the first rg.exe then rg from a Windows PATH, in directory order", () => {
    const first = resolveRgInvocation({
      pathValue: join("C:/one", "") + ";" + join("C:/two", ""),
      platform: "win32",
      exists: existsAmong([join("C:/one", "rg.exe"), join("C:/two", "rg")]),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.invocation.command).toBe(join("C:/one", "rg.exe"));

    const second = resolveRgInvocation({
      pathValue: join("C:/one", "") + ";" + join("C:/two", ""),
      platform: "win32",
      exists: existsAmong([join("C:/two", "rg")]),
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.invocation.command).toBe(join("C:/two", "rg"));
  });

  it("uses the single POSIX name", () => {
    const resolution = resolveRgInvocation({
      pathValue: "/usr/bin:/usr/local/bin",
      platform: "linux",
      exists: existsAmong(["/usr/local/bin/rg"]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(join("/usr/local/bin", "rg"));
  });

  it("reports the missing executable and a shim-only PATH", () => {
    const none = resolveRgInvocation({
      pathValue: "/usr/bin",
      platform: "linux",
      exists: () => false,
    });
    expect(none.ok).toBe(false);
    if (none.ok) return;
    expect(none.problem).toContain("no rg executable");

    const shimOnly = resolveRgInvocation({
      pathValue: "C:/tools",
      platform: "win32",
      exists: existsAmong([join("C:/tools", "rg.cmd")]),
    });
    expect(shimOnly.ok).toBe(false);
    if (shimOnly.ok) return;
    expect(shimOnly.problem).toContain("shell shim");
  });
});

describe("running rg", () => {
  it("spawns the real executable and captures its output", async () => {
    const resolution = resolveRgInvocation();
    if (!resolution.ok) {
      // WHY skip rather than fail: the seam is proven by the tool's end-to-end case on a machine
      // with ripgrep; resolution has its own injected cases above.
      expect(resolution.problem).toContain("no rg executable");
      return;
    }
    const dir = await tempDir();
    const result = await runRg(resolution.invocation, ["--version"], {
      cwd: dir,
      signal: undefined,
    });
    expect(result.code).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.overflow).toBe(false);
    expect(result.stdout).toContain("ripgrep");
  });

  it("reports a non-zero exit with the stderr tail instead of throwing", async () => {
    const resolution = resolveRgInvocation();
    if (!resolution.ok) return;
    const dir = await tempDir();
    const result = await runRg(resolution.invocation, ["--regexp=(", "--", "."], {
      cwd: dir,
      signal: undefined,
    });
    expect(result.code).not.toBe(0);
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});
