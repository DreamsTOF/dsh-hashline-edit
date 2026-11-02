/**
 * Encoding governance tests: the deterministic admission order, the autoGuess
 * gate, the Top-3 preview, and the byte-inverse save side.
 *
 * The GBK fixture is hard-coded bytes (not produced by the codec under test) so
 * "decode -> re-encode === original bytes" proves a real round-trip instead of
 * proving iconv is self-consistent.
 */
import { describe, expect, it } from "vitest";

import { DomainError } from "../src/domain-errors.js";
import {
  clearEncodingState,
  DEFAULT_ENCODING_CONFIG,
  decodeForOpen,
  detectBom,
  encodeForSave,
  encodingStateFor,
  isSupportedEncoding,
  isValidUtf8,
  normalizeEncoding,
  recordEncodingState,
  scoreText,
  stateFromDecode,
  top3Candidates,
  versionOfStat,
  type EncodingState,
} from "./encoding.js";

const GBK_TEXT = "你好，世界\n第二行\n";
const GBK_BYTES = new Uint8Array([
  0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7, 0x0a, 0xb5, 0xda, 0xb6, 0xfe, 0xd0,
  0xd0, 0x0a,
]);

const AUTO_GUESS = {
  autoGuessEncoding: true,
  supportedEncodings: DEFAULT_ENCODING_CONFIG.supportedEncodings,
};

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function expectCode(error: unknown, code: string): void {
  expect(error).toBeInstanceOf(DomainError);
  expect((error as DomainError).code).toBe(code);
}

function stateFor(encoding: string, lineEnding: "\n" | "\r\n" = "\n"): EncodingState {
  return { encoding, hasBOM: false, lineEnding, version: undefined };
}

describe("encoding canonicalization", () => {
  it("normalizes separators, case and aliases to the closed vocabulary", () => {
    expect(normalizeEncoding("UTF-8")).toBe("utf8");
    expect(normalizeEncoding("utf-8-bom")).toBe("utf8bom");
    expect(normalizeEncoding("UTF_16LE")).toBe("utf16le");
    expect(normalizeEncoding("GB18030")).toBe("gbk");
    expect(normalizeEncoding("shift_jis")).toBe("shift_jis");
    expect(normalizeEncoding("Shift-JIS")).toBe("shift_jis");
    expect(normalizeEncoding("cp1251")).toBe("windows-1251");
    expect(normalizeEncoding("latin1")).toBe("iso-8859-1");
    expect(normalizeEncoding("klingon")).toBeUndefined();
    expect(isSupportedEncoding("gb2312")).toBe(true);
    expect(isSupportedEncoding("klingon")).toBe(false);
  });
});

describe("BOM sniffing and UTF-8 validity", () => {
  it("detects every supported BOM, checking UTF-32 before UTF-16", () => {
    expect(detectBom(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toEqual({
      encoding: "utf8bom",
      bomLen: 3,
    });
    expect(detectBom(new Uint8Array([0xff, 0xfe, 0x00, 0x00]))).toEqual({
      encoding: "utf32le",
      bomLen: 4,
    });
    expect(detectBom(new Uint8Array([0x00, 0x00, 0xfe, 0xff]))).toEqual({
      encoding: "utf32be",
      bomLen: 4,
    });
    expect(detectBom(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toEqual({
      encoding: "utf16le",
      bomLen: 2,
    });
    expect(detectBom(new Uint8Array([0xfe, 0xff, 0x00, 0x41]))).toEqual({
      encoding: "utf16be",
      bomLen: 2,
    });
    expect(detectBom(new Uint8Array([0x41, 0x42]))).toBeUndefined();
    expect(detectBom(new Uint8Array())).toBeUndefined();
  });

  it("distinguishes valid UTF-8 from legacy code-page bytes", () => {
    expect(isValidUtf8(utf8("plain"))).toBe(true);
    expect(isValidUtf8(GBK_BYTES)).toBe(false);
    expect(isValidUtf8(new Uint8Array([0x80]))).toBe(false);
  });
});

describe("decodeForOpen — deterministic admission", () => {
  it("admits plain UTF-8 without a BOM and records the line ending", () => {
    const result = decodeForOpen(utf8("alpha\r\nbeta\r\n"));
    expect(result.encoding).toBe("utf8");
    expect(result.hasBOM).toBe(false);
    expect(result.lineEnding).toBe("\r\n");
    expect(result.text).toBe("alpha\r\nbeta\r\n");
    expect(result.candidates).toEqual([]);
    expect(result.footer).toBeUndefined();
  });

  it("admits a UTF-8 BOM file and strips the BOM character", () => {
    const bytes = concat(Uint8Array.from([0xef, 0xbb, 0xbf]), utf8("alpha\n"));
    const result = decodeForOpen(bytes);
    expect(result.encoding).toBe("utf8bom");
    expect(result.hasBOM).toBe(true);
    expect(result.text).toBe("alpha\n");
  });

  it("admits UTF-16LE and UTF-16BE BOM files", () => {
    const le = concat(
      Uint8Array.from([0xff, 0xfe]),
      new Uint8Array(Buffer.from("héllo\nworld\n", "utf16le")),
    );
    const leResult = decodeForOpen(le);
    expect(leResult.encoding).toBe("utf16le");
    expect(leResult.hasBOM).toBe(true);
    expect(leResult.text).toBe("héllo\nworld\n");

    const beText = "héllo\nworld\n";
    const be = concat(
      Uint8Array.from([0xfe, 0xff]),
      new Uint8Array(Buffer.from(beText, "utf16le").swap16()),
    );
    const beResult = decodeForOpen(be);
    expect(beResult.encoding).toBe("utf16be");
    expect(beResult.hasBOM).toBe(true);
    expect(beResult.text).toBe(beText);
  });

  it("refuses legacy bytes with the autoGuess gate closed and still pushes Top-3", () => {
    let caught: unknown;
    try {
      decodeForOpen(GBK_BYTES, DEFAULT_ENCODING_CONFIG, { displayPath: "notes.txt" });
    } catch (error) {
      caught = error;
    }
    expectCode(caught, "E_UNSUPPORTED_FILE");
    const message = (caught as DomainError).message;
    expect(message).toContain("[MODEL] [E_UNSUPPORTED_FILE]");
    expect(message).toContain("top guesses: gbk");
    expect(message).toContain('read({encoding: "<encoding>"})');
  });

  it("autoGuess decodes GBK and carries the notice footer", () => {
    const result = decodeForOpen(GBK_BYTES, AUTO_GUESS, { displayPath: "notes.txt" });
    expect(result.encoding).toBe("gbk");
    expect(result.text).toBe(GBK_TEXT);
    expect(result.candidates.length).toBeGreaterThan(0);
    expect(result.candidates.length).toBeLessThanOrEqual(3);
    expect(result.candidates[0]?.encoding).toBe("gbk");
    expect(result.footer).toContain("[Auto-guessed: gbk");
  });

  it("an explicit hint decodes legacy bytes without guessing", () => {
    const result = decodeForOpen(GBK_BYTES, DEFAULT_ENCODING_CONFIG, { encodingHint: "GB18030" });
    expect(result.encoding).toBe("gbk");
    expect(result.hasBOM).toBe(false);
    expect(result.text).toBe(GBK_TEXT);
    expect(result.candidates).toEqual([]);
  });

  it("a hint wins over the BOM for decoding but the BOM still reports hasBOM", () => {
    const bytes = concat(Uint8Array.from([0xef, 0xbb, 0xbf]), utf8("alpha\n"));
    const result = decodeForOpen(bytes, DEFAULT_ENCODING_CONFIG, { encodingHint: "utf8" });
    expect(result.encoding).toBe("utf8");
    expect(result.hasBOM).toBe(true);
    expect(result.text).toBe("alpha\n");
  });

  it("refuses an unknown hint as E_BAD_PAYLOAD", () => {
    expect(() =>
      decodeForOpen(GBK_BYTES, DEFAULT_ENCODING_CONFIG, { encodingHint: "klingon" }),
    ).toThrowError(DomainError);
    try {
      decodeForOpen(GBK_BYTES, DEFAULT_ENCODING_CONFIG, { encodingHint: "klingon" });
    } catch (error) {
      expectCode(error, "E_BAD_PAYLOAD");
      expect((error as DomainError).message).toContain("Unknown encoding: klingon");
    }
  });
});

describe("encodeForSave — inverse encoding", () => {
  it("round-trips plain UTF-8 bytes and content", () => {
    const bytes = utf8("alpha\nbeta\n");
    const decoded = decodeForOpen(bytes);
    const saved = encodeForSave(decoded.text, stateFromDecode(decoded, undefined));
    expect(Buffer.from(saved.bytes).equals(Buffer.from(bytes))).toBe(true);
    expect(saved.state.encoding).toBe("utf8");
    expect(saved.state.hasBOM).toBe(false);
  });

  it("restores the UTF-8 BOM byte-for-byte", () => {
    const bytes = concat(Uint8Array.from([0xef, 0xbb, 0xbf]), utf8("alpha\n"));
    const decoded = decodeForOpen(bytes);
    const saved = encodeForSave(decoded.text, stateFromDecode(decoded, undefined));
    expect(saved.state.encoding).toBe("utf8bom");
    expect(saved.state.hasBOM).toBe(true);
    expect(Buffer.from(saved.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it("restores UTF-16LE bytes and the BOM byte-for-byte", () => {
    const bytes = concat(
      Uint8Array.from([0xff, 0xfe]),
      new Uint8Array(Buffer.from("héllo\nworld\n", "utf16le")),
    );
    const decoded = decodeForOpen(bytes);
    const saved = encodeForSave(decoded.text, stateFromDecode(decoded, undefined));
    expect(saved.state.encoding).toBe("utf16le");
    expect(Buffer.from(saved.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it("round-trips GBK byte-for-byte (byte-inverse, not just text-inverse)", () => {
    const decoded = decodeForOpen(GBK_BYTES, DEFAULT_ENCODING_CONFIG, { encodingHint: "gbk" });
    const saved = encodeForSave(decoded.text, stateFromDecode(decoded, undefined));
    expect(saved.state.encoding).toBe("gbk");
    expect(saved.state.hasBOM).toBe(false);
    expect(Buffer.from(saved.bytes).equals(Buffer.from(GBK_BYTES))).toBe(true);
    expect(decodeForOpen(saved.bytes, DEFAULT_ENCODING_CONFIG, { encodingHint: "gbk" }).text).toBe(
      GBK_TEXT,
    );
  });

  it("restores the recorded CRLF line ending even when the edit normalized to LF", () => {
    const saved = encodeForSave("alpha\nbeta", stateFor("utf8", "\r\n"));
    expect(Buffer.from(saved.bytes).toString("utf8")).toBe("alpha\r\nbeta");
    expect(saved.state.lineEnding).toBe("\r\n");
  });

  it("degrades a legacy code page to UTF-8 when it cannot represent the edit", () => {
    const saved = encodeForSave("emoji 😀\n", stateFor("gbk"));
    expect(saved.state.encoding).toBe("utf8");
    expect(saved.state.hasBOM).toBe(false);
    expect(Buffer.from(saved.bytes).toString("utf8")).toBe("emoji 😀\n");
  });

  it("refuses an explicit hint that would be lossy or unknown", () => {
    try {
      encodeForSave("emoji 😀", undefined, { encodingHint: "gbk" });
      throw new Error("expected a refusal");
    } catch (error) {
      expectCode(error, "E_BAD_PAYLOAD");
      expect((error as DomainError).message).toContain("without loss");
    }
    try {
      encodeForSave("text", undefined, { encodingHint: "klingon" });
      throw new Error("expected a refusal");
    } catch (error) {
      expectCode(error, "E_BAD_PAYLOAD");
    }
  });
});

describe("Top-3 heuristic preview", () => {
  it("scores CJK code pages above mojibake and keeps at most three", () => {
    const candidates = top3Candidates(GBK_BYTES);
    expect(candidates.length).toBe(3);
    expect(candidates[0]?.encoding).toBe("gbk");
    expect(candidates[0]?.score).toBeGreaterThanOrEqual(
      candidates[1]?.score ?? Number.NEGATIVE_INFINITY,
    );
    expect(candidates[0]?.sample).toContain("你好");
    const mojibake = scoreText("\uFFFD\uFFFD", "gbk");
    expect(mojibake).toBe(-1000);
  });
});

describe("version-gated encoding memo", () => {
  it("drops a stale state instead of steering a write with it", () => {
    clearEncodingState();
    const state: EncodingState = {
      encoding: "gbk",
      hasBOM: false,
      lineEnding: "\n",
      version: "10:1000",
    };
    recordEncodingState("/repo/a.txt", state);
    expect(encodingStateFor("/repo/a.txt", "10:1000")).toBe(state);
    expect(encodingStateFor("/repo/a.txt", "11:2000")).toBeUndefined();
    // WHY: the stale entry was dropped, not merely hidden.
    expect(encodingStateFor("/repo/a.txt", "10:1000")).toBeUndefined();
  });

  it("clears one target or every target", () => {
    clearEncodingState();
    recordEncodingState("/repo/a.txt", stateFor("utf8"));
    recordEncodingState("/repo/b.txt", stateFor("gbk"));
    clearEncodingState("/repo/a.txt");
    expect(encodingStateFor("/repo/a.txt", undefined)).toBeUndefined();
    expect(encodingStateFor("/repo/b.txt", undefined)).not.toBeUndefined();
    clearEncodingState();
    expect(encodingStateFor("/repo/b.txt", undefined)).toBeUndefined();
  });

  it("derives a stable version token from a stat identity", () => {
    expect(versionOfStat(undefined)).toBeUndefined();
    expect(versionOfStat({ size: 12, mtimeMs: 34 })).toBe("12:34");
    const decoded = decodeForOpen(GBK_BYTES, DEFAULT_ENCODING_CONFIG, { encodingHint: "gbk" });
    expect(stateFromDecode(decoded, "12:34")).toEqual({
      encoding: "gbk",
      hasBOM: false,
      lineEnding: "\n",
      version: "12:34",
    });
  });
});
