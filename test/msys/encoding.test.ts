/**
 * Unit tests for raw-byte decoding: BOMs, UTF-8, GBK fallback, and mixed invalid bytes.
 *
 * @module dsh-hashline-edit/msys/encoding.test
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeBytes } from "../../dsh/msys/encoding.js";

function bytes(...values: number[]): Uint8Array {
  return Uint8Array.from(values);
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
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

function utf16be(text: string): Uint8Array {
  const le = Buffer.from(text, "utf16le");
  const be = Buffer.alloc(le.length);
  for (let index = 0; index < le.length; index += 2) {
    be[index] = le[index + 1];
    be[index + 1] = le[index];
  }
  return Uint8Array.from(be);
}

const GBK_ZHONGWEN = bytes(0xd6, 0xd0, 0xce, 0xc4);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("decodeBytes", () => {
  it("returns empty utf-8 for empty input", () => {
    expect(decodeBytes(new Uint8Array(0))).toEqual({ text: "", encoding: "utf-8" });
  });

  it("decodes plain ASCII and UTF-8 text", () => {
    expect(decodeBytes(utf8("hello world"))).toEqual({ text: "hello world", encoding: "utf-8" });
    expect(decodeBytes(utf8("你好，世界 😀"))).toEqual({
      text: "你好，世界 😀",
      encoding: "utf-8",
    });
  });

  it("strips a UTF-8 BOM and never returns U+FEFF", () => {
    const decoded = decodeBytes(concat(bytes(0xef, 0xbb, 0xbf), utf8("中文")));
    expect(decoded).toEqual({ text: "中文", encoding: "utf-8" });
    expect(decoded.text.startsWith("\uFEFF")).toBe(false);
    expect(decodeBytes(bytes(0xef, 0xbb, 0xbf))).toEqual({ text: "", encoding: "utf-8" });
  });

  it("falls back to GBK for non-UTF-8 Chinese bytes", () => {
    expect(decodeBytes(GBK_ZHONGWEN)).toEqual({ text: "中文", encoding: "gbk" });
    const mixed = concat(utf8("name: "), GBK_ZHONGWEN);
    expect(decodeBytes(mixed)).toEqual({ text: "name: 中文", encoding: "gbk" });
  });

  it("decodes UTF-16LE with BOM and strips the BOM", () => {
    const decoded = decodeBytes(concat(bytes(0xff, 0xfe), utf16le("你好")));
    expect(decoded).toEqual({ text: "你好", encoding: "utf-16le" });
    expect(decoded.text.startsWith("\uFEFF")).toBe(false);
    expect(decodeBytes(bytes(0xff, 0xfe))).toEqual({ text: "", encoding: "utf-16le" });
  });

  it("decodes UTF-16BE with BOM and strips the BOM", () => {
    const decoded = decodeBytes(concat(bytes(0xfe, 0xff), utf16be("你好")));
    expect(decoded).toEqual({ text: "你好", encoding: "utf-16be" });
    expect(decoded.text.startsWith("\uFEFF")).toBe(false);
    expect(decodeBytes(bytes(0xfe, 0xff))).toEqual({ text: "", encoding: "utf-16be" });
  });

  it("falls back to mixed when a UTF-16 BOM payload cannot be decoded", () => {
    expect(decodeBytes(bytes(0xff, 0xfe, 0x41))).toEqual({ text: "A", encoding: "mixed" });
    expect(decodeBytes(bytes(0xfe, 0xff, 0x41))).toEqual({ text: "A", encoding: "mixed" });
  });

  it("returns mixed with replacement characters for undecodable bytes", () => {
    const decoded = decodeBytes(bytes(0x41, 0xff, 0x42));
    expect(decoded.encoding).toBe("mixed");
    expect(decoded.text).toBe("A\uFFFDB");
  });

  it("falls back to mixed when the GBK decoder cannot be constructed", () => {
    const OriginalTextDecoder = globalThis.TextDecoder;
    type DecoderOptions = ConstructorParameters<typeof TextDecoder>[1];
    type DecodeInput = Parameters<TextDecoder["decode"]>[0];
    type DecodeOptions = Parameters<TextDecoder["decode"]>[1];
    class GbklessTextDecoder {
      private readonly inner: TextDecoder;
      constructor(label?: string, options?: DecoderOptions) {
        if (label === "gbk") throw new RangeError("gbk decoder unavailable");
        this.inner = new OriginalTextDecoder(label, options);
      }
      decode(input?: DecodeInput, options?: DecodeOptions): string {
        return this.inner.decode(input, options);
      }
    }
    vi.stubGlobal("TextDecoder", GbklessTextDecoder);
    const decoded = decodeBytes(GBK_ZHONGWEN);
    expect(decoded.encoding).toBe("mixed");
    expect(decoded.text).toBe("\uFFFD\uFFFD\uFFFD\uFFFD");
  });
});
