/**
 * Raw-byte decoding for MSYS command output: BOM detection, strict UTF-8, strict GBK fallback, lossy UTF-8.
 *
 * @module dsh/msys/encoding
 */

export type OutputEncoding = "utf-8" | "gbk" | "utf-16le" | "utf-16be" | "mixed";

export interface DecodedBytes {
  readonly text: string;
  readonly encoding: OutputEncoding;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;
const UTF16LE_BOM = [0xff, 0xfe] as const;
const UTF16BE_BOM = [0xfe, 0xff] as const;

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

function tryDecode(label: string, bytes: Uint8Array, fatal: boolean): string | undefined {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes);
  } catch {
    // WHY: an unsupported label or fatal decode failure is an expected probe result, not a crash.
    return undefined;
  }
}

function decodeBomPrefixed(bytes: Uint8Array, encoding: "utf-16le" | "utf-16be"): DecodedBytes {
  const payload = bytes.subarray(2);
  const text = tryDecode(encoding, payload, true);
  if (text !== undefined) return { text, encoding };
  return { text: new TextDecoder("utf-8").decode(payload), encoding: "mixed" };
}

/**
 * Decode raw process bytes: strip a BOM when present, then strict UTF-8, strict GBK, and finally lossy UTF-8.
 *
 * @param bytes - raw bytes captured from a process stream.
 * @returns decoded text and the encoding label that produced it.
 */
export function decodeBytes(bytes: Uint8Array): DecodedBytes {
  if (bytes.byteLength === 0) return { text: "", encoding: "utf-8" };

  if (startsWith(bytes, UTF8_BOM)) {
    return {
      text: new TextDecoder("utf-8").decode(bytes.subarray(UTF8_BOM.length)),
      encoding: "utf-8",
    };
  }
  if (startsWith(bytes, UTF16LE_BOM)) return decodeBomPrefixed(bytes, "utf-16le");
  if (startsWith(bytes, UTF16BE_BOM)) return decodeBomPrefixed(bytes, "utf-16be");

  const utf8 = tryDecode("utf-8", bytes, true);
  if (utf8 !== undefined) return { text: utf8, encoding: "utf-8" };

  const gbk = tryDecode("gbk", bytes, true);
  if (gbk !== undefined) return { text: gbk, encoding: "gbk" };

  return { text: new TextDecoder("utf-8").decode(bytes), encoding: "mixed" };
}
