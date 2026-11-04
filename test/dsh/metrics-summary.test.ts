import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { summarize } from "../../dsh/metrics/summary.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-summary-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["dsh/metrics/summary.ts", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("metrics summary branches", () => {
  it("aggregates defaults for sparse events and custom token ratios", () => {
    const result = summarize(
      [
        {},
        { tool: "read", ok: false, durationMs: 0, charsIn: 10, charsOut: 8 },
        { tool: "read", ok: true, durationMs: 5, charsIn: 30, charsOut: 40, attempt: 1 },
        { tool: "undo", ok: true, durationMs: 7, attempt: 3, code: "W_NOOP" },
      ],
      2,
    );

    expect(result.events).toBe(4);
    expect(result.retries).toBe(1);
    expect(result.charsPerToken).toBe(2);
    expect(result.codes).toEqual({ W_NOOP: 1 });
    expect(result.tools.unknown).toMatchObject({ count: 1, okRate: 0, p50Ms: 0, maxMs: 0 });
    expect(result.tools.read).toMatchObject({
      count: 2,
      okRate: 0.5,
      charsIn: 40,
      charsOut: 48,
      tokensInEst: 20,
      tokensOutEst: 24,
    });
    expect(result.tools.undo?.okRate).toBe(1);
  });

  it("uses the default four-character token ratio when none is given", () => {
    const result = summarize([{ tool: "read", charsOut: 9 }]);
    expect(result.charsPerToken).toBe(4);
    expect(result.tools.read?.tokensOutEst).toBe(3);
  });

  it("reports usage and exits non-zero without a file argument", () => {
    const result = runCli([]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage: node dsh/metrics/summary.ts");
  });

  it("prints a JSON summary to stdout, ignoring extra arguments after the file", () => {
    const file = join(tempDir(), "events.jsonl");
    writeFileSync(file, JSON.stringify({ tool: "read", ok: true, durationMs: 3 }) + "\n");
    const result = runCli([file, "ignored"]);
    expect(result.status).toBe(0);
    const summary = JSON.parse(result.stdout);
    expect(summary.events).toBe(1);
    expect(summary.tools.read.count).toBe(1);
  });

  it("writes to --out and honors --chars-per-token", () => {
    const dir = tempDir();
    const file = join(dir, "events.jsonl");
    const out = join(dir, "summary.json");
    writeFileSync(file, JSON.stringify({ tool: "read", charsOut: 12 }) + "\n");
    const result = runCli([file, "--out", out, "--chars-per-token", "3"]);
    expect(result.status).toBe(0);
    const summary = JSON.parse(readFileSync(out, "utf8"));
    expect(summary.charsPerToken).toBe(3);
    expect(summary.tools.read.tokensOutEst).toBe(4);
  });

  it("fails loudly on an invalid JSON line", () => {
    const file = join(tempDir(), "bad.jsonl");
    writeFileSync(file, "{}\nnot-json\n");
    const result = runCli([file]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid JSON on line 2");
  });
});
