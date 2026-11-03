/**
 * The host's one text admission: `decodeUtf8Strict`.
 *
 * WHY this seam is tested on its own: after the multi-encoding governance was
 * replaced by "UTF-8 only", the refusal is the load-bearing behavior — a
 * non-UTF-8 file must be named as such (with the next action) instead of being
 * handed to the model as replacement characters. The tool lanes assert the
 * model-facing message; this file pins the decoder's own contract, including the
 * UTF-8 BOM, which must never reach a line anchor.
 */

import { describe, expect, it } from "vitest";

import { DomainError } from "../../src/domain-errors.js";
import { decodeUtf8Strict } from "../../src/file-content/detection.js";

describe("decodeUtf8Strict", () => {
  it("decodes valid UTF-8, including multi-byte characters", () => {
    expect(decodeUtf8Strict(Buffer.from("alpha\nbeta\n", "utf-8"), "notes.txt")).toBe(
      "alpha\nbeta\n",
    );
    expect(decodeUtf8Strict(Buffer.from("你好，世界\n", "utf-8"), "notes.txt")).toBe(
      "你好，世界\n",
    );
  });

  it("strips a UTF-8 BOM so it never enters the line space", () => {
    const withBom = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from("alpha\n", "utf-8"),
    ]);
    expect(decodeUtf8Strict(withBom, "bom.txt")).toBe("alpha\n");
  });

  it("strips a leading U+FEFF even when the caller passes the bytes already sliced", () => {
    // WHY: the byte-level BOM test and the decoder's own BOM rule agree, so a BOM
    // can never reach the first line's anchor text through either path.
    const sliced = Buffer.from("\uFEFFalpha\n", "utf-8").subarray(1);
    expect(decodeUtf8Strict(Buffer.concat([Buffer.from([0xef]), sliced]), "notes.txt")).toBe(
      "alpha\n",
    );
  });

  it("refuses bytes that are not valid UTF-8, naming the path and the next action", () => {
    let failure: unknown;
    try {
      decodeUtf8Strict(Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]), "notes.txt");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(DomainError);
    const error = failure as DomainError;
    expect(error.code).toBe("E_UNSUPPORTED_FILE");
    expect(error.message).toContain("notes.txt");
    expect(error.message).toContain("ask the user how to handle this file");
  });

  it("refuses a truncated sequence instead of decoding it lossily", () => {
    // WHY: 0xE4 starts a three-byte sequence; two bytes cannot complete it, so a
    // fatal decode is the only admission that cannot invent a character.
    expect(() => decodeUtf8Strict(Buffer.from([0xe4, 0xbd]), "cut.txt")).toThrow(DomainError);
  });
});
