/**
 * Pins the shared dsh output projection.
 *
 * Every hashline mutation returns this envelope, and its persisted `presentationMeta` is what a
 * diff card renders, so the projection is pinned behaviourally: annotated diff text in, capped
 * hunks out, and a malformed persisted payload stays absent instead of half-rendered.
 *
 * @module dsh-hashline-edit/tools/output
 */
import { describe, expect, it } from "vitest";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
import {
  diffResultView,
  HASHLINE_RESULT_OUTPUT,
  toCanonicalValue,
  type ToolResultOutput,
} from "./output.js";

const A = "A".repeat(HASH_LEN);
const B = "B".repeat(HASH_LEN);
const row = (marker: string, anchor: string, text: string): string => `${marker}${anchor}│${text}`;

function envelope(details: unknown, content = "raw"): ToolResultOutput {
  return toCanonicalValue({
    content: [{ type: "text", text: content }],
    details,
  });
}

type Meta = {
  path?: string;
  diffs: Array<{ path: string; oldText: string | null; newText: string }>;
};

function metaOf(args: unknown, value: ToolResultOutput): Meta {
  return HASHLINE_RESULT_OUTPUT.presentationMeta(args, value) as unknown as Meta;
}

describe("HASHLINE_RESULT_OUTPUT", () => {
  it("renders the canonical content untouched", () => {
    const value = envelope({});
    expect(HASHLINE_RESULT_OUTPUT.render({}, value)).toEqual([{ type: "text", text: "raw" }]);
    expect(toCanonicalValue({ content: [], details: null })).toEqual({
      content: [],
      details: null,
    });
  });

  it("projects a diff with a file header and both sides", () => {
    const diff = [
      "--- src/a.ts ---",
      row(" ", A, "keep"),
      row("-", B, "old"),
      row("+", A, "new"),
    ].join("\n");
    const meta = metaOf({ path: "a.ts" }, envelope({ diff }));
    expect(meta).toEqual({
      path: "a.ts",
      diffs: [{ path: "src/a.ts", oldText: "keep\nold", newText: "keep\nnew" }],
    });
  });

  it("falls back to the call's own path and marks a pure insertion", () => {
    const diff = [row("+", A, "added")].join("\n");
    const meta = metaOf({ file: "src/file.ts" }, envelope({ diff }));
    expect(meta).toEqual({
      path: "src/file.ts",
      diffs: [{ path: "src/file.ts", oldText: null, newText: "added" }],
    });
  });

  it("prefers details.path over the call arguments", () => {
    const diff = [row("+", A, "added")].join("\n");
    const meta = metaOf({ path: "args.ts" }, envelope({ path: "details.ts", diff }));
    expect(meta.path).toBe("details.ts");
  });

  it("returns no path when neither the details nor the call names one", () => {
    const meta = metaOf(undefined, envelope({}));
    expect(meta).toEqual({ diffs: [] });
    expect(metaOf({}, envelope({ details: "nope" }))).toEqual({
      diffs: [],
    });
  });

  it("drops a context-only gap and a same-text run", () => {
    const diff = [row(" ", A, "same"), " ... [2 lines untouched] ...", row(" ", B, "same")].join(
      "\n",
    );
    expect(metaOf({}, envelope({ diff, path: "a.ts" })).diffs).toEqual([]);
  });

  it("keeps one hunk per marker-separated run", () => {
    const diff = [row("-", A, "old-a"), " - ... [1 lines deleted] ...", row("+", B, "new-b")].join(
      "\n",
    );
    const meta = metaOf({}, envelope({ diff, path: "a.ts" }));
    expect(meta.diffs).toEqual([
      { path: "a.ts", oldText: "old-a", newText: "" },
      { path: "a.ts", oldText: null, newText: "new-b" },
    ]);
  });

  it("caps one long side and names the cut", () => {
    const long = "x".repeat(3000);
    const meta = metaOf({}, envelope({ diff: row("+", A, long), path: "a.ts" }));
    expect(meta.diffs[0]?.newText.endsWith("… (truncated)")).toBe(true);
  });

  it("drops hunks beyond the metadata budget", () => {
    const many = Array.from({ length: 30 }, (_, index) => row("+", A, `line-${index}`)).join(
      "\n ... [1 lines untouched] ...\n",
    );
    const meta = metaOf({}, envelope({ diff: many, path: "a.ts" }));
    expect(meta.diffs.length).toBeLessThanOrEqual(24);
    expect(meta.diffs.length).toBeGreaterThan(0);
  });
});

describe("diffResultView", () => {
  const hunks = [{ path: "a.ts", oldText: null, newText: "new" }];

  it("returns the diff card for a persisted payload", () => {
    expect(diffResultView("Edit a.ts", { isError: false, meta: { diffs: hunks } })).toEqual({
      card: "diff",
      title: "Edit a.ts",
      diffs: hunks,
    });
  });

  it.each([
    ["an error result", { isError: true, meta: { diffs: hunks } }],
    ["no meta", { isError: false }],
    ["a non-record meta", { isError: false, meta: "x" }],
    ["a non-array diffs", { isError: false, meta: { diffs: "x" } }],
    ["an empty diffs list", { isError: false, meta: { diffs: [] } }],
    ["a non-record hunk", { isError: false, meta: { diffs: ["x"] } }],
    [
      "a non-string path",
      { isError: false, meta: { diffs: [{ path: 1, oldText: null, newText: "x" }] } },
    ],
    [
      "a bad oldText",
      { isError: false, meta: { diffs: [{ path: "a", oldText: 1, newText: "x" }] } },
    ],
    [
      "a bad newText",
      { isError: false, meta: { diffs: [{ path: "a", oldText: null, newText: 1 }] } },
    ],
  ])("keeps the generic path for %s", (_label, result) => {
    expect(diffResultView("Edit", result as { isError: boolean; meta?: unknown })).toBeUndefined();
  });
});
