/**
 * The diagnostics toolchain seam: resolution precedence and process handling.
 *
 * Every ambient fact (PATH, platform, existence) is injected for the resolution cases, so
 * they describe the real layouts without touching the host; the process cases spawn a node
 * fixture that echoes its own arguments, which pins the exact argv one call produces.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  DIAGNOSTICS_TIMEOUT_MS,
  isDiagnosticsTool,
  planDiagnosticsArgs,
  resolveCargoInvocation,
  resolveTscInvocation,
  runDiagnosticsCommand,
} from "./cli.js";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-diagnostics-cli-"));
  roots.push(dir);
  return dir;
}

/** An existence oracle over an explicit set of paths. */
function existsAmong(paths: readonly string[]): (candidate: string) => boolean {
  const known = new Set(paths.map((path) => path.replaceAll("\\", "/").toLowerCase()));
  return (candidate) => known.has(candidate.replaceAll("\\", "/").toLowerCase());
}

describe("toolchain argument planning", () => {
  it("maps each toolchain onto its own arguments", () => {
    expect(planDiagnosticsArgs("cargo-check")).toEqual([
      "check",
      "--message-format=json",
      "--quiet",
    ]);
    expect(planDiagnosticsArgs("cargo-clippy")).toEqual([
      "clippy",
      "--message-format=json",
      "--quiet",
    ]);
    expect(planDiagnosticsArgs("tsc")).toEqual(["--noEmit", "--pretty", "false"]);
  });

  it("admits only the fixed toolchain names", () => {
    expect(isDiagnosticsTool("cargo-check")).toBe(true);
    expect(isDiagnosticsTool("cargo-clippy")).toBe(true);
    expect(isDiagnosticsTool("tsc")).toBe(true);
    expect(isDiagnosticsTool("eslint")).toBe(false);
    expect(isDiagnosticsTool(undefined)).toBe(false);
  });
});

describe("cargo resolution", () => {
  it("takes the first cargo executable on PATH", () => {
    const resolution = resolveCargoInvocation({
      pathValue: "C:/nope;C:/tools",
      platform: "win32",
      exists: existsAmong([join("C:/tools", "cargo.exe")]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(join("C:/tools", "cargo.exe"));
    expect(resolution.invocation.prefixArgs).toEqual([]);
  });

  it("resolves a .cmd shim to the cargo.exe beside it", () => {
    const resolution = resolveCargoInvocation({
      pathValue: "C:/cargo/bin",
      platform: "win32",
      exists: existsAmong([join("C:/cargo/bin", "cargo.cmd"), join("C:/cargo/bin", "cargo.exe")]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command.toLowerCase()).toBe(
      join("C:/cargo/bin", "cargo.exe").toLowerCase(),
    );
  });

  it("refuses a shell shim with no real executable behind it", () => {
    const resolution = resolveCargoInvocation({
      pathValue: "C:/cargo/bin",
      platform: "win32",
      exists: existsAmong([join("C:/cargo/bin", "cargo.cmd")]),
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.problem).toContain("shell shim");
  });

  it("reports a PATH without cargo honestly", () => {
    const resolution = resolveCargoInvocation({
      pathValue: "C:/nope:/usr/bin",
      platform: "linux",
      exists: () => false,
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.problem).toContain("PATH");
  });
});

describe("tsc resolution", () => {
  const LOCAL = join("C:/proj", "node_modules", "typescript", "bin", "tsc");

  it("prefers the project's own node_modules walking up from the directory", () => {
    const resolution = resolveTscInvocation(join("C:/proj", "packages", "app"), {
      pathValue: "",
      platform: "win32",
      exists: existsAmong([LOCAL]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(process.execPath);
    expect(resolution.invocation.prefixArgs).toEqual([LOCAL]);
  });

  it("resolves an npm tsc.cmd shim to the script behind it", () => {
    const shim = join("C:/npm", "tsc.cmd");
    const script = join("C:/npm", "node_modules", "typescript", "bin", "tsc");
    const resolution = resolveTscInvocation("C:/elsewhere", {
      pathValue: "C:/npm",
      platform: "win32",
      exists: existsAmong([shim, script]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(process.execPath);
    expect(resolution.invocation.prefixArgs).toEqual([script]);
  });

  it("falls back to a tsc executable on a POSIX PATH", () => {
    const resolution = resolveTscInvocation("/srv/app", {
      pathValue: "/usr/local/bin",
      platform: "linux",
      exists: existsAmong(["/usr/local/bin/tsc"]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(join("/usr/local/bin", "tsc"));
    expect(resolution.invocation.prefixArgs).toEqual([]);
  });

  it("reports both missed layouts", () => {
    const resolution = resolveTscInvocation("C:/proj", {
      pathValue: "C:/nope",
      platform: "win32",
      exists: () => false,
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.problem).toContain("node_modules");
    expect(resolution.problem).toContain("PATH");
  });
});

describe("toolchain runs", () => {
  it("captures both streams, the exit code and the argv it was handed", async () => {
    const dir = await tempDir();
    const script = join(dir, "exit.mjs");
    await writeFile(
      script,
      [
        "process.stdout.write(String(process.argv.slice(2).join(',')));",
        'process.stderr.write("boom");',
        "process.exitCode = 3;",
      ].join("\n"),
    );
    const result = await runDiagnosticsCommand(
      { command: process.execPath, prefixArgs: [script], source: script },
      ["check", "--message-format=json", "--quiet"],
      { cwd: dir, signal: undefined, timeoutMs: DIAGNOSTICS_TIMEOUT_MS },
    );
    expect(result.stdout).toBe("check,--message-format=json,--quiet");
    expect(result.stderr).toBe("boom");
    expect(result.code).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it("kills a run that passes its deadline", async () => {
    const dir = await tempDir();
    const script = join(dir, "slow.mjs");
    await writeFile(script, "setInterval(() => {}, 1000);\n");
    const result = await runDiagnosticsCommand(
      { command: process.execPath, prefixArgs: [script], source: script },
      [],
      { cwd: dir, signal: undefined, timeoutMs: 200 },
    );
    expect(result.timedOut).toBe(true);
  });

  it("rejects for caller cancellation", async () => {
    const dir = await tempDir();
    const script = join(dir, "slow.mjs");
    await writeFile(script, "setInterval(() => {}, 1000);\n");
    const controller = new AbortController();
    const pending = runDiagnosticsCommand(
      { command: process.execPath, prefixArgs: [script], source: script },
      [],
      { cwd: dir, signal: controller.signal, timeoutMs: DIAGNOSTICS_TIMEOUT_MS },
    );
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });

  it("surfaces a launch failure instead of hanging", async () => {
    const dir = await tempDir();
    await expect(
      runDiagnosticsCommand(
        { command: join(dir, "definitely-missing.exe"), prefixArgs: [], source: "missing" },
        [],
        { cwd: dir, signal: undefined, timeoutMs: DIAGNOSTICS_TIMEOUT_MS },
      ),
    ).rejects.toBeInstanceOf(Error);
  });
});
