import { describe, expect, it } from "vitest";
import type { MetricSink } from "../../dsh/metrics/events.js";
import { HASH_LEN } from "../../src/hashline/alphabet.js";

import {
  changedLinesOf,
  contentChars,
  createToolMetrics,
  fileLinesOf,
  pathOf,
  readCharsOut,
  resultCodeOf,
  servedLineCount,
  servedLinesOf,
  warningCodeOf,
  warningsOf,
} from "../../dsh/metrics/instrument.js";

function sink(record: (event: unknown) => void) {
  return { file: "", disabled: false, record } as unknown as MetricSink;
}

describe("metrics instrument extraction branches", () => {
  it("reads paths only from object args with string path or file", () => {
    expect(pathOf(undefined)).toBeUndefined();
    expect(pathOf(null)).toBeUndefined();
    expect(pathOf("x")).toBeUndefined();
    expect(pathOf({ file: 3 })).toBeUndefined();
    expect(pathOf({ file: "a.ts" })).toBe("a.ts");
    expect(pathOf({ path: "b.ts" })).toBe("b.ts");
  });

  it("finds warning codes and ignores non-matching strings", () => {
    expect(warningCodeOf([])).toBeUndefined();
    expect(warningCodeOf([undefined, "no code"])).toBeUndefined();
    expect(warningCodeOf(["[MODEL] [W_NOOP] x"])).toBe("W_NOOP");
  });

  it("extracts result codes from content blocks and tolerates non-block shapes", () => {
    expect(resultCodeOf(null)).toBeUndefined();
    expect(resultCodeOf({ content: "not-array" })).toBeUndefined();
    expect(resultCodeOf({ content: [null, { text: 3 }, { text: "plain" }] })).toBeUndefined();
    expect(resultCodeOf({ content: [{ text: "[MODEL] [E_PATCH_SYNTAX] bad" }] })).toBe(
      "E_PATCH_SYNTAX",
    );
    expect(resultCodeOf({ content: [{ text: "[MODEL] [W_NOOP] ok" }] })).toBe("W_NOOP");
  });

  it("counts content characters and read text plus warning", () => {
    expect(contentChars(null)).toBe(0);
    expect(contentChars({ content: {} })).toBe(0);
    expect(contentChars({ content: [null, { text: "abc" }, { nope: true }, { text: "de" }] })).toBe(
      5,
    );
    expect(readCharsOut(null)).toBe(0);
    expect(readCharsOut({})).toBe(0);
    expect(readCharsOut({ text: "abc", warning: "de" })).toBe(5);
  });

  it("counts only HASH row-shaped lines", () => {
    const a = "a".repeat(HASH_LEN);
    const b = "b".repeat(HASH_LEN);
    expect(servedLineCount(`${a}│one\nplain\n${b}│two`)).toBe(2);
  });

  it("extracts edit details numbers and warnings defensively", () => {
    expect(fileLinesOf(null)).toBeUndefined();
    expect(fileLinesOf({ details: null })).toBeUndefined();
    expect(fileLinesOf({ details: { resultLineCount: Number.NaN } })).toBeUndefined();
    expect(fileLinesOf({ details: { resultLineCount: 4 } })).toBe(4);
    expect(servedLinesOf({ details: { servedRows: [] } })).toBe(0);
    expect(servedLinesOf({ details: {} })).toBeUndefined();
    expect(changedLinesOf({ details: { metrics: {} } })).toBeUndefined();
    expect(changedLinesOf({ details: { metrics: { added_lines: 2 } } })).toBe(2);
    expect(changedLinesOf({ details: { metrics: { removed_lines: 3 } } })).toBe(3);
    expect(warningsOf({ details: { warnings: ["a", 3], driftNotice: "drift" } })).toEqual([
      "a",
      "drift",
    ]);
    expect(warningsOf({ details: { warnings: [1, 2] } })).toEqual([]);
  });

  it("tracks retry attempts, resets on success and caps tracked chains", () => {
    const events: Array<{ attempt?: number }> = [];
    const metrics = createToolMetrics(sink((event) => events.push(event as { attempt?: number })));
    const exec = { agent: { id: "session" } };
    expect(metrics).toBeDefined();
    metrics!.record({ tool: "read", ok: false, durationMs: 1, exec, path: "a.ts", charsOut: 0 });
    metrics!.record({ tool: "read", ok: false, durationMs: 1, exec, path: "a.ts", charsOut: 0 });
    metrics!.record({ tool: "read", ok: true, durationMs: 1, exec, path: "a.ts", charsOut: 0 });
    metrics!.record({ tool: "read", ok: true, durationMs: 1, exec, path: "a.ts", charsOut: 0 });
    expect(events.map((event) => event.attempt)).toEqual([undefined, 2, 3, undefined]);

    expect(createToolMetrics(undefined)).toBeUndefined();

    const broken = createToolMetrics(
      sink(() => {
        throw new Error("sink down");
      }),
    );
    expect(() =>
      broken!.record({ tool: "read", ok: true, durationMs: 0, exec, charsOut: 0 }),
    ).not.toThrow();

    const many = createToolMetrics(sink((event) => events.push(event as { attempt?: number })));
    for (let i = 0; i < 130; i += 1) {
      many!.record({ tool: "edit", ok: false, durationMs: 1, exec, path: "f" + i, charsOut: 0 });
    }
    expect(events.length).toBe(134);
  });
});
