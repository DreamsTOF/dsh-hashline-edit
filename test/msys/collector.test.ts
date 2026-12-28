/**
 * Unit tests for raw-byte collection: tail retention, offsets, UTF-8 boundary alignment, and spill files.
 *
 * @module dsh-hashline-edit/msys/collector.test
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ByteCollector } from "../../dsh/msys/collector.js";

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function utf16le(text: string): Uint8Array {
  return Uint8Array.from(Buffer.from(text, "utf16le"));
}

let tempDir = "";
const cleanupDirs: string[] = [];

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "dsh-msys-collector-test-"));
  cleanupDirs.push(tempDir);
});

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ByteCollector tail retention", () => {
  it("keeps the full stream when it fits within maxBytes", () => {
    const collector = new ByteCollector({ maxBytes: 16 });
    collector.push(utf8("hello"));
    expect(collector.totalBytes).toBe(5);
    expect(collector.truncated).toBe(false);
    expect(collector.encoding).toBe("utf-8");
    const read = collector.readFrom(0);
    expect(read).toEqual({ text: "hello", nextOffset: 5, lossy: false });
    expect("spillPath" in read).toBe(false);
  });

  it("keeps only the last maxBytes of the stream", () => {
    const collector = new ByteCollector({ maxBytes: 5 });
    collector.push(utf8("hello world"));
    expect(collector.totalBytes).toBe(11);
    expect(collector.truncated).toBe(true);
    expect(collector.readFrom(0)).toEqual({ text: "world", nextOffset: 11, lossy: true });
  });

  it("flips truncated at the exact maxBytes boundary", () => {
    const collector = new ByteCollector({ maxBytes: 4 });
    collector.push(utf8("abcd"));
    expect(collector.truncated).toBe(false);
    expect(collector.readFrom(0)).toEqual({ text: "abcd", nextOffset: 4, lossy: false });
    collector.push(utf8("e"));
    expect(collector.truncated).toBe(true);
    expect(collector.totalBytes).toBe(5);
    expect(collector.readFrom(0)).toEqual({ text: "bcde", nextOffset: 5, lossy: true });
  });

  it("handles a zero maxBytes cap", () => {
    const collector = new ByteCollector({ maxBytes: 0 });
    collector.push(utf8("abc"));
    expect(collector.totalBytes).toBe(3);
    expect(collector.truncated).toBe(true);
    expect(collector.readFrom(0)).toEqual({ text: "", nextOffset: 3, lossy: true });
  });

  it("ignores empty chunks", () => {
    const collector = new ByteCollector({ maxBytes: 4 });
    collector.push(new Uint8Array(0));
    expect(collector.totalBytes).toBe(0);
    expect(collector.truncated).toBe(false);
    expect(collector.readFrom(0)).toEqual({ text: "", nextOffset: 0, lossy: false });
  });

  it("keeps the tail of a single chunk larger than maxBytes", () => {
    const collector = new ByteCollector({ maxBytes: 5 });
    collector.push(utf8("0123456789".repeat(10)));
    expect(collector.totalBytes).toBe(100);
    expect(collector.truncated).toBe(true);
    expect(collector.readFrom(0)).toEqual({ text: "56789", nextOffset: 100, lossy: true });
    expect(collector.readFrom(95)).toEqual({ text: "56789", nextOffset: 100, lossy: false });
  });

  it("handles chunks exactly at maxBytes", () => {
    const collector = new ByteCollector({ maxBytes: 4 });
    collector.push(utf8("abcd"));
    collector.push(utf8("efgh"));
    expect(collector.totalBytes).toBe(8);
    expect(collector.truncated).toBe(true);
    expect(collector.readFrom(0)).toEqual({ text: "efgh", nextOffset: 8, lossy: true });
  });

  it("drops head chunks across many small pushes", () => {
    const collector = new ByteCollector({ maxBytes: 8 });
    for (const char of "abcdefghijklmnopqrstuvwxyz") collector.push(utf8(char));
    expect(collector.totalBytes).toBe(26);
    expect(collector.truncated).toBe(true);
    expect(collector.readFrom(0)).toEqual({ text: "stuvwxyz", nextOffset: 26, lossy: true });
    expect(collector.readFrom(18)).toEqual({ text: "stuvwxyz", nextOffset: 26, lossy: false });
  });
});

describe("ByteCollector readFrom", () => {
  it("reads incremental deltas in absolute stream offsets", () => {
    const collector = new ByteCollector({ maxBytes: 64 });
    collector.push(utf8("abc"));
    expect(collector.readFrom(0)).toEqual({ text: "abc", nextOffset: 3, lossy: false });
    collector.push(utf8("def"));
    expect(collector.readFrom(3)).toEqual({ text: "def", nextOffset: 6, lossy: false });
    expect(collector.readFrom(0)).toEqual({ text: "abcdef", nextOffset: 6, lossy: false });
    expect(collector.readFrom(6)).toEqual({ text: "", nextOffset: 6, lossy: false });
    expect(collector.readFrom(99)).toEqual({ text: "", nextOffset: 6, lossy: false });
    expect(collector.readFrom(-5)).toEqual({ text: "abcdef", nextOffset: 6, lossy: false });
  });

  it("reports lossy only when fromByte is before the retained tail", () => {
    const collector = new ByteCollector({ maxBytes: 4 });
    collector.push(utf8("abcdef"));
    expect(collector.readFrom(0)).toEqual({ text: "cdef", nextOffset: 6, lossy: true });
    expect(collector.readFrom(1)).toEqual({ text: "cdef", nextOffset: 6, lossy: true });
    expect(collector.readFrom(2)).toEqual({ text: "cdef", nextOffset: 6, lossy: false });
    expect(collector.readFrom(3)).toEqual({ text: "def", nextOffset: 6, lossy: false });
    expect(collector.readFrom(6)).toEqual({ text: "", nextOffset: 6, lossy: false });
    expect(collector.readFrom(7)).toEqual({ text: "", nextOffset: 6, lossy: false });
  });
});

describe("ByteCollector encoding and UTF-8 boundaries", () => {
  it("aligns a truncated UTF-8 tail forward to the next code point", () => {
    const collector = new ByteCollector({ maxBytes: 4 });
    collector.push(utf8("a中文"));
    expect(collector.totalBytes).toBe(7);
    const read = collector.readFrom(0);
    expect(read).toEqual({ text: "文", nextOffset: 7, lossy: true });
    expect(read.text).not.toContain("\uFFFD");
  });

  it("keeps the whole tail when truncation lands on a lead byte", () => {
    const collector = new ByteCollector({ maxBytes: 6 });
    collector.push(utf8("a中文"));
    expect(collector.readFrom(0)).toEqual({ text: "中文", nextOffset: 7, lossy: true });
  });

  it("skips every continuation byte of a split four-byte emoji", () => {
    const collector = new ByteCollector({ maxBytes: 4 });
    collector.push(utf8("😀x"));
    const read = collector.readFrom(0);
    expect(read).toEqual({ text: "x", nextOffset: 5, lossy: true });
    expect(read.text).not.toContain("\uFFFD");
  });

  it("preserves multi-byte UTF-8 when the tail is not truncated", () => {
    const collector = new ByteCollector({ maxBytes: 16 });
    collector.push(utf8("a中文😀"));
    expect(collector.readFrom(0)).toEqual({ text: "a中文😀", nextOffset: 11, lossy: false });
    expect(collector.encoding).toBe("utf-8");
  });

  it("decodes GBK bytes and exposes the last used encoding", () => {
    const collector = new ByteCollector({ maxBytes: 16 });
    expect(collector.encoding).toBe("utf-8");
    collector.push(bytes(0xd6, 0xd0, 0xce, 0xc4));
    expect(collector.readFrom(0)).toEqual({ text: "中文", nextOffset: 4, lossy: false });
    expect(collector.encoding).toBe("gbk");
  });

  it("decodes UTF-16LE BOM bytes", () => {
    const collector = new ByteCollector({ maxBytes: 32 });
    collector.push(concat(bytes(0xff, 0xfe), utf16le("你好")));
    expect(collector.readFrom(0)).toEqual({ text: "你好", nextOffset: 6, lossy: false });
    expect(collector.encoding).toBe("utf-16le");
  });
});

describe("ByteCollector spill", () => {
  it("writes prior and later chunks raw once the tail overflows", () => {
    const collector = new ByteCollector({
      maxBytes: 4,
      spill: { maxBytes: 1024, dir: tempDir },
      label: "stdout",
    });
    collector.push(utf8("abc"));
    expect(collector.spillPath).toBeUndefined();
    expect(readdirSync(tempDir)).toEqual([]);
    collector.push(utf8("def"));
    const spillPath = collector.spillPath;
    expect(spillPath).toBeDefined();
    collector.push(utf8("ghi"));
    expect(collector.spillPath).toBe(spillPath);
    const read = collector.readFrom(0);
    expect(read.spillPath).toBe(spillPath);
    expect(read).toEqual({ text: "fghi", nextOffset: 9, lossy: true, spillPath });
    const file = spillPath as string;
    expect(dirname(dirname(file))).toBe(tempDir);
    expect(basename(file)).toContain("stdout");
    expect(readFileSync(file).equals(Buffer.from("abcdefghi"))).toBe(true);
    collector.seal();
    expect(collector.spillPath).toBe(file);
    expect(readFileSync(file).equals(Buffer.from("abcdefghi"))).toBe(true);
  });

  it("does not create a spill file while the stream fits maxBytes", () => {
    const collector = new ByteCollector({
      maxBytes: 16,
      spill: { maxBytes: 1024, dir: tempDir },
    });
    collector.push(utf8("abc"));
    expect(collector.spillPath).toBeUndefined();
    expect("spillPath" in collector.readFrom(0)).toBe(false);
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it("spills the full bytes of a single oversized chunk", () => {
    const payload = utf8("0123456789".repeat(10));
    const collector = new ByteCollector({
      maxBytes: 4,
      spill: { maxBytes: 4096, dir: tempDir },
      label: "stderr",
    });
    collector.push(payload);
    const spillPath = collector.spillPath;
    expect(spillPath).toBeDefined();
    expect(readFileSync(spillPath as string).equals(Buffer.from(payload))).toBe(true);
    expect(collector.readFrom(0)).toEqual({
      text: "6789",
      nextOffset: 100,
      lossy: true,
      spillPath,
    });
  });

  it("keeps a spill whose total equals spill.maxBytes", () => {
    const collector = new ByteCollector({
      maxBytes: 2,
      spill: { maxBytes: 4, dir: tempDir },
    });
    collector.push(utf8("abcd"));
    const spillPath = collector.spillPath;
    expect(spillPath).toBeDefined();
    expect(readFileSync(spillPath as string).equals(Buffer.from("abcd"))).toBe(true);
    collector.seal();
    expect(collector.spillPath).toBe(spillPath);
  });

  it("discards a spill that never fits within spill.maxBytes", () => {
    const collector = new ByteCollector({
      maxBytes: 4,
      spill: { maxBytes: 5, dir: tempDir },
    });
    collector.push(utf8("abcdef"));
    expect(collector.spillPath).toBeUndefined();
    expect("spillPath" in collector.readFrom(0)).toBe(false);
    expect(readdirSync(tempDir)).toEqual([]);
  });

  it("unlinks and forgets a spill that outgrows spill.maxBytes later", () => {
    const collector = new ByteCollector({
      maxBytes: 2,
      spill: { maxBytes: 4, dir: tempDir },
    });
    collector.push(utf8("abcd"));
    const openedPath = collector.spillPath;
    expect(openedPath).toBeDefined();
    expect(existsSync(openedPath as string)).toBe(true);
    collector.push(utf8("ef"));
    expect(collector.spillPath).toBeUndefined();
    expect(existsSync(openedPath as string)).toBe(false);
    expect(readdirSync(tempDir)).toEqual([]);
    expect("spillPath" in collector.readFrom(0)).toBe(false);
    collector.push(utf8("gh"));
    expect(collector.spillPath).toBeUndefined();
    expect(collector.totalBytes).toBe(8);
    expect(collector.readFrom(0)).toEqual({ text: "gh", nextOffset: 8, lossy: true });
  });

  it("defaults the private spill directory to os.tmpdir()", () => {
    const collector = new ByteCollector({ maxBytes: 2, spill: { maxBytes: 1024 } });
    collector.push(utf8("abcd"));
    const spillPath = collector.spillPath;
    expect(spillPath).toBeDefined();
    const spillDir = dirname(spillPath as string);
    cleanupDirs.push(spillDir);
    expect(spillDir.startsWith(tmpdir())).toBe(true);
    expect(readFileSync(spillPath as string).equals(Buffer.from("abcd"))).toBe(true);
    collector.seal();
  });

  it("contains spill I/O failures and keeps collecting in memory", () => {
    const collector = new ByteCollector({
      maxBytes: 2,
      spill: { maxBytes: 1024, dir: join(tempDir, "missing") },
    });
    collector.push(utf8("abcd"));
    expect(collector.spillPath).toBeUndefined();
    expect(collector.readFrom(0)).toEqual({ text: "cd", nextOffset: 4, lossy: true });
    collector.push(utf8("ef"));
    expect(collector.spillPath).toBeUndefined();
    expect(collector.readFrom(0)).toEqual({ text: "ef", nextOffset: 6, lossy: true });
  });

  it("seal is idempotent with and without a spill", () => {
    const plain = new ByteCollector({ maxBytes: 8 });
    plain.seal();
    plain.seal();
    plain.push(utf8("ok"));
    expect(plain.readFrom(0)).toEqual({ text: "ok", nextOffset: 2, lossy: false });

    const spilled = new ByteCollector({
      maxBytes: 2,
      spill: { maxBytes: 1024, dir: tempDir },
    });
    spilled.push(utf8("abcd"));
    const spillPath = spilled.spillPath;
    spilled.seal();
    spilled.seal();
    expect(spilled.spillPath).toBe(spillPath);
    expect(readFileSync(spillPath as string).equals(Buffer.from("abcd"))).toBe(true);
  });

  it("withdraws the spill when bytes arrive after seal", () => {
    const collector = new ByteCollector({
      maxBytes: 2,
      spill: { maxBytes: 1024, dir: tempDir },
    });
    collector.push(utf8("abcd"));
    const spillPath = collector.spillPath;
    expect(spillPath).toBeDefined();
    collector.seal();
    collector.push(utf8("ef"));
    expect(collector.spillPath).toBeUndefined();
    expect(existsSync(spillPath as string)).toBe(false);
    expect(readdirSync(tempDir)).toEqual([]);
    expect(collector.readFrom(0)).toEqual({ text: "ef", nextOffset: 6, lossy: true });
  });
});
