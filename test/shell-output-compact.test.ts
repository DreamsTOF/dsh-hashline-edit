/**
 * Failure-first excerpting for long shell output.
 *
 * Proves the pure sampler keeps the mid-stream diagnostic line that a plain
 * head/tail cut would drop, still respects a byte budget, degrades a clean log to
 * head/tail, and never misreads a zero-count summary as a failure.
 *
 * @module dsh-hashline-edit/shell-output-compact.test
 */
import { describe, expect, it } from "vitest";

import { classifyShellLine, sampleShellText } from "../src/shell-output-compact.js";

function filler(count: number): string[] {
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) lines.push("filler " + i + " " + "x".repeat(40));
  return lines;
}

describe("classifyShellLine", () => {
  it("classifies failures, interruptions, assertions, warnings and summaries", () => {
    expect(classifyShellLine("TypeError: boom")).toBe("failure");
    expect(classifyShellLine("request timed out after 30s")).toBe("interruption");
    expect(classifyShellLine("not ok 3 - adds numbers")).toBe("failureDetail");
    expect(classifyShellLine("warning: deprecated api")).toBe("warning");
    expect(classifyShellLine("12 tests passed")).toBe("status");
    expect(classifyShellLine("all good here")).toBeUndefined();
  });

  it("never reads a zero-count summary as a failure", () => {
    expect(classifyShellLine("0 errors, 0 warnings")).toBeUndefined();
    expect(classifyShellLine("no failures")).toBeUndefined();
  });
});

describe("sampleShellText", () => {
  it("returns short output unchanged", () => {
    const text = "hello\nworld\n";
    expect(sampleShellText(text, 1000)).toBe(text);
  });

  it("keeps a mid-stream assertion while dropping plain filler, inside budget", () => {
    const lines = filler(200);
    lines[100] = "AssertionError: expected 1 to be 2";
    const text = lines.join("\n");
    const out = sampleShellText(text, 700);
    expect(out).toContain("AssertionError: expected 1 to be 2");
    expect(out).toContain("[shell output: lines omitted]");
    expect(out).not.toContain("filler 50 ");
    expect(Buffer.byteLength(out)).toBeLessThan(700 + 200);
  });

  it("degrades a clean long log to a bounded head/tail with a gap", () => {
    const lines = filler(200);
    const out = sampleShellText(lines.join("\n"), 700);
    expect(out).toContain("filler 0 ");
    expect(out).toContain("filler 199 ");
    expect(out).toContain("[shell output: lines omitted]");
    expect(Buffer.byteLength(out)).toBeLessThan(700 + 200);
  });

  it("stays valid UTF-8 when a long diagnostic line carries multibyte text", () => {
    const lines = filler(200);
    lines[100] = "错误失败超时取消权限拒绝" + "汉".repeat(400);
    const out = sampleShellText(lines.join("\n"), 700);
    expect(out).not.toContain("\uFFFD");
    expect(Buffer.byteLength(out)).toBeLessThan(700 + 200);
  });
});
