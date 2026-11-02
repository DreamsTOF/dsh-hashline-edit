/**
 * Offline summarizer for `DSH_HASHLINE_METRICS` JSONL.
 *
 * Usage:
 *   node dsh/metrics/summary.ts <events.jsonl> [--out <summary.json>] [--chars-per-token 4]
 *
 * Reports per-tool count / ok-rate / p50 / p95 / max latency, character volume
 * and a token estimate, plus a rejection-code histogram and retry counts. The
 * token estimate is a reporting ratio over exact character counts; pass
 * `--chars-per-token` to match a tokenizer's measured ratio.
 *
 * Runs directly under Node 24+ (type stripping), no build step.
 */
import { readFileSync, writeFileSync } from "node:fs";

const DEFAULT_CHARS_PER_TOKEN = 4;

export interface MetricEventLike {
  tool?: string;
  ok?: boolean;
  durationMs?: number;
  code?: string;
  attempt?: number;
  charsIn?: number;
  charsOut?: number;
  fileLines?: number;
  servedLines?: number;
  changedLines?: number;
}

interface Bucket {
  count: number;
  ok: number;
  durations: number[];
  charsIn: number;
  charsOut: number;
  fileLines: number;
  servedLines: number;
  changedLines: number;
}

export interface ToolSummary {
  count: number;
  okRate: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  charsIn: number;
  charsOut: number;
  tokensInEst: number;
  tokensOutEst: number;
  fileLines: number;
  servedLines: number;
  changedLines: number;
}

export interface MetricsSummary {
  events: number;
  retries: number;
  codes: Record<string, number>;
  tools: Record<string, ToolSummary>;
  charsPerToken: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function summarize(
  events: MetricEventLike[],
  charsPerToken: number = DEFAULT_CHARS_PER_TOKEN,
): MetricsSummary {
  const byTool: Record<string, Bucket> = {};
  const codes: Record<string, number> = {};
  let retries = 0;

  for (const event of events) {
    const tool = event.tool ?? "unknown";
    const bucket = (byTool[tool] ??= {
      count: 0,
      ok: 0,
      durations: [],
      charsIn: 0,
      charsOut: 0,
      fileLines: 0,
      servedLines: 0,
      changedLines: 0,
    });
    bucket.count += 1;
    if (event.ok) bucket.ok += 1;
    bucket.durations.push(Number(event.durationMs) || 0);
    bucket.charsIn += Number(event.charsIn) || 0;
    bucket.charsOut += Number(event.charsOut) || 0;
    bucket.fileLines += Number(event.fileLines) || 0;
    bucket.servedLines += Number(event.servedLines) || 0;
    bucket.changedLines += Number(event.changedLines) || 0;
    if (event.code) codes[event.code] = (codes[event.code] ?? 0) + 1;
    if ((Number(event.attempt) || 1) > 1) retries += 1;
  }

  const tools: Record<string, ToolSummary> = {};
  for (const [tool, bucket] of Object.entries(byTool)) {
    const sorted = [...bucket.durations].sort((a, b) => a - b);
    tools[tool] = {
      count: bucket.count,
      okRate: bucket.count === 0 ? 0 : round(bucket.ok / bucket.count, 4),
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: sorted.at(-1) ?? 0,
      charsIn: bucket.charsIn,
      charsOut: bucket.charsOut,
      tokensInEst: Math.ceil(bucket.charsIn / charsPerToken),
      tokensOutEst: Math.ceil(bucket.charsOut / charsPerToken),
      fileLines: bucket.fileLines,
      servedLines: bucket.servedLines,
      changedLines: bucket.changedLines,
    };
  }

  return { events: events.length, retries, codes, tools, charsPerToken };
}

function parseArgs(argv: string[]): { file?: string; out?: string; charsPerToken: number } {
  const args: { file?: string; out?: string; charsPerToken: number } = {
    charsPerToken: DEFAULT_CHARS_PER_TOKEN,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      args.out = argv[++i];
    } else if (arg === "--chars-per-token") {
      args.charsPerToken = Number(argv[++i]);
    } else if (!args.file) {
      args.file = arg;
    }
  }
  return args;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    console.error("usage: node dsh/metrics/summary.ts <events.jsonl> [--out <summary.json>]");
    process.exitCode = 2;
    return;
  }
  const events = readFileSync(args.file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      try {
        return JSON.parse(line) as MetricEventLike;
      } catch (error) {
        throw new Error(`invalid JSON on line ${index + 1}: ${(error as Error).message}`);
      }
    });
  const summary = summarize(events, args.charsPerToken);
  const text = JSON.stringify(summary, null, 2);
  if (args.out) writeFileSync(args.out, `${text}\n`, "utf8");
  else console.log(text);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}
