import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createJsonlSink, metricSinkFromEnv, stopwatch } from "./events.js";
import { summarize } from "./summary.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dsh-metrics-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("metrics jsonl sink", () => {
  it("appends one JSON object per event", () => {
    const file = join(tempDir(), "events.jsonl");
    const sink = createJsonlSink(file);
    sink.record({
      ts: "2026-11-02T00:00:00.000Z",
      tool: "read",
      ok: true,
      durationMs: 12,
      charsOut: 40,
    });
    sink.record({
      ts: "2026-11-02T00:00:01.000Z",
      tool: "edit",
      ok: false,
      durationMs: 30,
      code: "E_STALE_RANGE",
    });

    const rows = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ tool: "read", ok: true, charsOut: 40 });
    expect(rows[1]).toMatchObject({ tool: "edit", ok: false, code: "E_STALE_RANGE" });
  });

  it("is absent unless the env var is set", () => {
    expect(metricSinkFromEnv({})).toBeUndefined();
    expect(metricSinkFromEnv({ DSH_HASHLINE_METRICS: "   " })).toBeUndefined();
    const sink = metricSinkFromEnv({ DSH_HASHLINE_METRICS: join(tempDir(), "e.jsonl") });
    expect(sink?.file).toContain("e.jsonl");
  });

  it("fails open: a broken path disables the sink instead of throwing", () => {
    const errors: unknown[] = [];
    const dir = tempDir();
    const sink = createJsonlSink(dir, (error) => errors.push(error));

    expect(() =>
      sink.record({ ts: "2026-11-02T00:00:00.000Z", tool: "read", ok: true, durationMs: 1 }),
    ).not.toThrow();
    expect(sink.disabled).toBe(true);
    expect(errors).toHaveLength(1);
  });
});

describe("metrics summarizer", () => {
  it("aggregates count, ok-rate, latency percentiles and codes", () => {
    const events = [
      { tool: "read", ok: true, durationMs: 10, charsOut: 400 },
      { tool: "read", ok: true, durationMs: 20, charsOut: 400 },
      { tool: "read", ok: false, durationMs: 30, code: "E_STALE_RANGE", charsOut: 100 },
      { tool: "edit", ok: true, durationMs: 50, changedLines: 3, attempt: 2 },
    ];
    const result = summarize(events, 4);

    expect(result.events).toBe(4);
    expect(result.retries).toBe(1);
    expect(result.codes).toEqual({ E_STALE_RANGE: 1 });
    expect(result.tools.read).toMatchObject({
      count: 3,
      okRate: 0.6667,
      p50Ms: 20,
      p95Ms: 30,
      maxMs: 30,
      charsOut: 900,
      tokensOutEst: 225,
    });
    expect(result.tools.edit).toMatchObject({ count: 1, okRate: 1, changedLines: 3 });
  });
});

describe("stopwatch", () => {
  it("returns monotonically non-decreasing elapsed milliseconds", async () => {
    const elapsed = stopwatch();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(elapsed()).toBeGreaterThanOrEqual(4);
  });
});
