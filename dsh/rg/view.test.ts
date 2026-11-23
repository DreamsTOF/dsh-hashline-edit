/**
 * The rg tool's rendering contract: the inline match cap, the model-facing text (including the
 * per-line byte preview), and the search-card metadata a UI renders and replays.
 */
import { describe, expect, it } from "vitest";

import type { RgMatch } from "./command.js";
import { formatRgText, rgMeta, previewLine, retainMatches, searchViewFromMeta } from "./view.js";

import { GREP_INLINE_MAX_MATCHES } from "../shell-view.js";

/** `count` matches of `file`, lines `0`..`count-1`. */
function matchesOf(file: string, count: number): RgMatch[] {
  return Array.from({ length: count }, (_, index) => ({
    path: file,
    lineNumber: index + 1,
    line: "line " + index,
  }));
}

describe("retainMatches", () => {
  it("keeps the first page and reports the pre-cap total", () => {
    const retained = retainMatches(matchesOf("a.ts", 3));
    expect(retained.items).toHaveLength(3);
    expect(retained.seen).toBe(3);
    expect(retained.truncated).toBe(false);

    const capped = retainMatches(matchesOf("a.ts", GREP_INLINE_MAX_MATCHES + 1));
    expect(capped.items).toHaveLength(GREP_INLINE_MAX_MATCHES);
    expect(capped.seen).toBe(GREP_INLINE_MAX_MATCHES + 1);
    expect(capped.truncated).toBe(true);
  });
});

describe("previewLine", () => {
  it("leaves a line inside the budget untouched", () => {
    expect(previewLine("short line")).toBe("short line");
  });

  it("cuts at the byte budget without splitting a code point", () => {
    const ascii = previewLine("x".repeat(3_000));
    expect(ascii).toBe("x".repeat(2_000) + "…");

    const multibyte = previewLine("漢".repeat(1_000));
    expect(Buffer.byteLength(multibyte, "utf8")).toBe(1_998 + Buffer.byteLength("…", "utf8"));
    expect(multibyte.endsWith("…")).toBe(true);
    // No replacement character: every kept code point survived the cut.
    expect(multibyte.includes("\uFFFD")).toBe(false);
  });
});

describe("formatRgText", () => {
  it("reports a zero-match search as the host grep does", () => {
    expect(formatRgText([])).toBe("No matches found");
  });

  it("groups matches by file with the line number on every row", () => {
    const text = formatRgText([
      { path: "a.ts", lineNumber: 3, line: "alpha" },
      { path: "b.ts", lineNumber: 1, line: "beta" },
      { path: "a.ts", lineNumber: 9, line: "gamma" },
    ]);
    expect(text).toBe(
      "Found 3 matches\n\na.ts\nLine 3: alpha\nLine 9: gamma\n\nb.ts\nLine 1: beta",
    );
  });

  it("reports the cap as a count and names how many were not shown", () => {
    const text = formatRgText(matchesOf("a.ts", GREP_INLINE_MAX_MATCHES + 2));
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "Found " + GREP_INLINE_MAX_MATCHES + " of " + (GREP_INLINE_MAX_MATCHES + 2) + " matches",
    );
    expect(lines[lines.length - 1]).toBe(
      "(2 more matches were not shown; narrow the pattern, path, or include.)",
    );
  });

  it("uses the singular noun for a one-match cap overflow", () => {
    const text = formatRgText(matchesOf("a.ts", GREP_INLINE_MAX_MATCHES + 1));
    expect(text.split("\n")[0]).toBe(
      "Found " + GREP_INLINE_MAX_MATCHES + " of " + (GREP_INLINE_MAX_MATCHES + 1) + " matches",
    );
    expect(
      text.endsWith("(1 more match was not shown; narrow the pattern, path, or include.)"),
    ).toBe(true);
  });
});

describe("rgMeta", () => {
  it("projects the retained matches into the search-card shape", () => {
    const meta = rgMeta([
      { path: "a.ts", lineNumber: 3, line: "alpha" },
      { path: "b.ts", lineNumber: 1, line: "beta" },
    ]);
    expect(meta).toEqual({
      shape: "matches",
      files: [
        { path: "a.ts", matches: [{ lineNumber: 3, line: "alpha" }] },
        { path: "b.ts", matches: [{ lineNumber: 1, line: "beta" }] },
      ],
      truncated: false,
      total: 2,
    });
    const view = searchViewFromMeta(meta);
    expect(view).toEqual({ card: "search", ...meta });
  });

  it("marks guidance as failed so no empty card is presented", () => {
    const meta = rgMeta([], true);
    expect(meta.failed).toBe(true);
    expect(searchViewFromMeta(meta)).toBeUndefined();
  });

  it("rejects malformed or foreign metadata instead of half-rendering it", () => {
    const valid = rgMeta([{ path: "a.ts", lineNumber: 1, line: "alpha" }]);
    expect(searchViewFromMeta(valid)).toBeDefined();
    expect(searchViewFromMeta(undefined)).toBeUndefined();
    expect(searchViewFromMeta("digest")).toBeUndefined();
    expect(
      searchViewFromMeta({ shape: "matches", files: "a.ts", truncated: false, total: 1 }),
    ).toBeUndefined();
    expect(
      searchViewFromMeta({
        shape: "matches",
        files: [{ path: "a.ts", matches: [{ line: 1 }] }],
        truncated: false,
        total: 1,
      }),
    ).toBeUndefined();
    expect(
      searchViewFromMeta({ shape: "paths", paths: [], truncated: false, total: 0 }),
    ).toBeUndefined();
  });
});
