import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  withFileMutationQueue,
} from "./host-compat.js";

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "dsh-host-compat-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("formatSize", () => {
  it("renders bytes, kilobytes and megabytes like the pi utility", () => {
    expect(formatSize(0)).toBe("0B");
    expect(formatSize(1023)).toBe("1023B");
    expect(formatSize(1024)).toBe("1.0KB");
    expect(formatSize(1536)).toBe("1.5KB");
    expect(formatSize(1024 * 1024)).toBe("1.0MB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0MB");
  });
});

describe("truncateHead", () => {
  it("returns small content untouched with the full limits", () => {
    const result = truncateHead("aa\nbb", { maxLines: 10, maxBytes: 100 });
    expect(result).toMatchObject({
      content: "aa\nbb",
      truncated: false,
      truncatedBy: null,
      totalLines: 2,
      totalBytes: 5,
      outputLines: 2,
      outputBytes: 5,
      maxLines: 10,
      maxBytes: 100,
    });
  });

  it("uses the pi defaults when no limits are passed", () => {
    const result = truncateHead("one");
    expect(result.maxLines).toBe(DEFAULT_MAX_LINES);
    expect(result.maxBytes).toBe(DEFAULT_MAX_BYTES);
    expect(result.truncated).toBe(false);
  });

  it("cuts at the line limit without a partial line", () => {
    const result = truncateHead("a\nb\nc", { maxLines: 2, maxBytes: 100 });
    expect(result.content).toBe("a\nb");
    expect(result.truncatedBy).toBe("lines");
    expect(result.outputLines).toBe(2);
    expect(result.totalLines).toBe(3);
  });

  it("cuts at the byte limit without a partial line", () => {
    const result = truncateHead("aa\nbb", { maxLines: 10, maxBytes: 4 });
    expect(result.content).toBe("aa");
    expect(result.truncatedBy).toBe("bytes");
    expect(result.outputBytes).toBe(2);
  });

  it("reports an over-long first line as empty content", () => {
    const result = truncateHead("abcdef", { maxLines: 10, maxBytes: 3 });
    expect(result.content).toBe("");
    expect(result.firstLineExceedsLimit).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    expect(result.outputLines).toBe(0);
  });

  it("counts a trailing newline as a terminator, not an empty line", () => {
    const result = truncateHead("a\n", { maxLines: 10, maxBytes: 100 });
    expect(result.totalLines).toBe(1);
    expect(result.truncated).toBe(false);
  });

  it("treats exact-limit content as untruncated", () => {
    const result = truncateHead("aa\nbb", { maxLines: 2, maxBytes: 5 });
    expect(result.truncated).toBe(false);
  });
});

describe("withFileMutationQueue", () => {
  it("runs same-path mutations one at a time, in submission order", async () => {
    const path = join(dir, "same-path.txt");
    await writeFile(path, "x");
    const events: string[] = [];
    const first = withFileMutationQueue(path, async () => {
      events.push("first:start");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      events.push("first:end");
    });
    const second = withFileMutationQueue(path, async () => {
      events.push("second:start");
      events.push("second:end");
    });
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second:start", "second:end"]);
  });

  it("runs different paths in parallel", async () => {
    const left = join(dir, "left.txt");
    const right = join(dir, "right.txt");
    await writeFile(left, "l");
    await writeFile(right, "r");
    const events: string[] = [];
    const first = withFileMutationQueue(left, async () => {
      events.push("left:start");
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 40));
      events.push("left:end");
    });
    const second = withFileMutationQueue(right, async () => {
      events.push("right:start");
      events.push("right:end");
    });
    await Promise.all([first, second]);
    expect(events).toEqual(["left:start", "right:start", "right:end", "left:end"]);
  });

  it("releases the path when the critical section throws", async () => {
    const path = join(dir, "throws.txt");
    await writeFile(path, "x");
    await expect(
      withFileMutationQueue(path, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(withFileMutationQueue(path, async () => "next")).resolves.toBe("next");
  });

  it("serializes paths that do not exist yet by their resolved path", async () => {
    const path = join(dir, "not-created-yet.txt");
    const events: string[] = [];
    await Promise.all([
      withFileMutationQueue(path, async () => {
        events.push("a:start");
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
        events.push("a:end");
      }),
      withFileMutationQueue(path, async () => {
        events.push("b:start");
        events.push("b:end");
      }),
    ]);
    expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
  });
});
