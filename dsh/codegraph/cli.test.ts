/**
 * The codegraph CLI seam: resolution precedence and process handling.
 *
 * Every ambient fact (PATH, platform, existence) is injected, so the resolution cases
 * describe the two real layouts without touching the host: the codegraph installer
 * (own `node.exe` next to `lib/`) and an npm install (`node_modules/` next to the shim).
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { CODEGRAPH_TIMEOUT_MS, resolveCodegraphInvocation, runCodegraph } from "./cli.js";

const roots: string[] = [];

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-codegraph-cli-"));
  roots.push(dir);
  return dir;
}

/** An existence oracle over an explicit set of paths. */
function existsAmong(paths: readonly string[]): (candidate: string) => boolean {
  const known = new Set(paths.map((path) => path.replaceAll("\\", "/").toLowerCase()));
  return (candidate) => known.has(candidate.replaceAll("\\", "/").toLowerCase());
}

describe("codegraph CLI resolution", () => {
  it("prefers an explicit codegraphPath", () => {
    const resolution = resolveCodegraphInvocation({
      explicitPath: "C:/tools/codegraph.cjs",
      platform: "win32",
      exists: existsAmong(["C:/tools/codegraph.cjs"]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.prefixArgs).toEqual(["C:/tools/codegraph.cjs"]);
  });

  it("refuses an explicit codegraphPath that does not exist", () => {
    const resolution = resolveCodegraphInvocation({
      explicitPath: "C:/tools/missing.cmd",
      platform: "win32",
      exists: () => false,
    });
    expect(resolution.ok).toBe(false);
    if (resolution.ok) return;
    expect(resolution.problem).toContain("does not exist");
  });

  it("runs the installer layout through its own node runtime", () => {
    const root = "C:/Users/x/AppData/Local/codegraph/current";
    const shim = join(root, "bin", "codegraph.cmd");
    const node = join(root, "node.exe");
    const script = join(root, "lib", "dist", "bin", "codegraph.js");
    const resolution = resolveCodegraphInvocation({
      pathValue: join(root, "bin"),
      platform: "win32",
      exists: existsAmong([shim, node, script]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(node);
    expect(resolution.invocation.prefixArgs).toEqual([script]);
  });

  it("runs an npm layout through the host node runtime", () => {
    const prefix = "C:/Users/x/AppData/Roaming/npm";
    const shim = join(prefix, "codegraph.cmd");
    const script = join(
      prefix,
      "node_modules",
      "@colbymchenry",
      "codegraph",
      "dist",
      "bin",
      "codegraph.js",
    );
    const resolution = resolveCodegraphInvocation({
      pathValue: prefix,
      platform: "win32",
      exists: existsAmong([shim, script]),
    });
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) return;
    expect(resolution.invocation.command).toBe(process.execPath);
    expect(resolution.invocation.prefixArgs).toEqual([script]);
  });

  it("takes the first runnable entry on PATH and reports a miss honestly", () => {
    const shim = join("C:/tools", "codegraph.cmd");
    const resolution = resolveCodegraphInvocation({
      pathValue: "C:/nope;C:/tools",
      platform: "win32",
      exists: existsAmong([shim]),
    });
    expect(resolution.ok).toBe(false);

    const posix = resolveCodegraphInvocation({
      pathValue: "/usr/local/bin:/usr/bin",
      platform: "linux",
      exists: () => false,
    });
    expect(posix.ok).toBe(false);
    if (posix.ok) return;
    expect(posix.problem).toContain("PATH");
  });
});

describe("codegraph process runs", () => {
  it("captures stdout, stderr and the exit code", async () => {
    const dir = await tempDir();
    const script = join(dir, "exit.mjs");
    await writeFile(
      script,
      [
        'process.stdout.write(String(process.argv.slice(2).join(",")));',
        'process.stderr.write("boom");',
        "process.exitCode = 3;",
      ].join("\n"),
    );
    const result = await runCodegraph(
      { command: process.execPath, prefixArgs: [script], source: script },
      ["explore", "alpha"],
      { cwd: dir, signal: undefined, timeoutMs: CODEGRAPH_TIMEOUT_MS },
    );
    expect(result.stdout).toBe("explore,alpha");
    expect(result.stderr).toBe("boom");
    expect(result.code).toBe(3);
    expect(result.timedOut).toBe(false);
  });

  it("kills a run that passes its deadline", async () => {
    const dir = await tempDir();
    const script = join(dir, "slow.mjs");
    await writeFile(script, "setInterval(() => {}, 1000);\n");
    const result = await runCodegraph(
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
    const pending = runCodegraph(
      { command: process.execPath, prefixArgs: [script], source: script },
      [],
      { cwd: dir, signal: controller.signal, timeoutMs: CODEGRAPH_TIMEOUT_MS },
    );
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });

  it("surfaces a spawn failure instead of hanging", async () => {
    const dir = await tempDir();
    await expect(
      runCodegraph(
        { command: join(dir, "definitely-missing.exe"), prefixArgs: [], source: "missing" },
        [],
        { cwd: dir, signal: undefined, timeoutMs: CODEGRAPH_TIMEOUT_MS },
      ),
    ).rejects.toBeInstanceOf(Error);
  });
});
