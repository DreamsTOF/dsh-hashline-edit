import { describe, expect, it } from "vitest";

import {
  buildBatchResult,
  buildChanged,
  buildMetrics,
  buildNoop,
  finalizeResult,
  finalizeToolResult,
} from "../../src/edit-response.js";

describe("edit-response optional branches", () => {
  it("buildMetrics omits absent ranges, zero literal declarations and undefined counts", () => {
    expect(
      buildMetrics({
        classification: "applied",
        editsAttempted: 2,
        noopEditsCount: 1,
        warningsCount: 0,
      }),
    ).toEqual({
      edits_attempted: 2,
      edits_noop: 1,
      warnings: 0,
      classification: "applied",
    });
    expect(
      buildMetrics({
        classification: "applied",
        editsAttempted: 1,
        noopEditsCount: 0,
        warningsCount: 0,
        firstChangedLine: 2,
        lastChangedLine: 4,
        addedLines: 0,
        removedLines: 3,
        literalDeclarations: 0,
      }),
    ).toEqual({
      edits_attempted: 1,
      edits_noop: 0,
      warnings: 0,
      classification: "applied",
      changed_lines: { first: 2, last: 4 },
      added_lines: 0,
      removed_lines: 3,
    });
    expect(
      buildMetrics({
        classification: "noop",
        editsAttempted: 1,
        noopEditsCount: 1,
        warningsCount: 1,
        firstChangedLine: 2,
        lastChangedLine: 4,
        literalDeclarations: 2,
      }),
    ).toMatchObject({ classification: "noop", literalDeclarations: 2 });
  });

  it("finalizeResult keeps the bare diff when summary or diff is empty, and appends warnings", () => {
    expect(finalizeResult({ diff: "d" })).toBe("d");
    expect(finalizeResult({ diff: "", summary: "s" })).toBe("");
    expect(finalizeResult({ diff: "d", summary: "" })).toBe("d");
    expect(finalizeResult({ diff: "d", summary: "s", warnings: [] })).toBe("s\n\nd");
    expect(finalizeResult({ diff: "d", summary: "s", warnings: ["w1", "w2"] })).toBe(
      "s\n\nd\n\nw1\nw2",
    );
    expect(finalizeToolResult({ diff: "d" })).toEqual({ content: [{ type: "text", text: "d" }] });
    expect(finalizeToolResult({ diff: "d", servedRows: [] })).toMatchObject({ servedRows: [] });
  });

  it("buildNoop covers absent and present noop details, warnings and snapshot", () => {
    const bare = buildNoop({
      path: "a.ts",
      noopEdit: undefined,
      editMeta: { editsAttempted: 1, noopEditsCount: 1, addedLines: 0, removedLines: 0 },
      warnings: undefined,
    });
    expect(bare.details).toMatchObject({ path: "a.ts", diff: "", classification: "noop" });
    expect(bare.content[0]?.text).toContain("The edit produced identical content.");

    const full = buildNoop({
      path: "b.ts",
      noopEdit: { loc: "b.ts:3", currentContent: "same" },
      snapshotId: "snap",
      editMeta: { editsAttempted: 2, noopEditsCount: 2, addedLines: 0, removedLines: 0 },
      warnings: ["warn"],
      driftNotice: "drift",
    });
    expect(full.details).toMatchObject({
      snapshotId: "snap",
      warnings: ["warn"],
      driftNotice: "drift",
    });
    expect(full.content[0]?.text).toContain("b.ts:3");
  });

  it("buildChanged covers empty results, absent optional fields and zero line counts", () => {
    const empty = buildChanged({
      path: "e.ts",
      originalNormalized: "x\n",
      originalHashes: ["aaaa"],
      result: "",
      resultHashes: [],
      contentHash: "hash-e",
      warnings: undefined,
      editMeta: { editsAttempted: 1, noopEditsCount: 0, addedLines: 0, removedLines: 1 },
    });
    expect(empty.content[0]?.text).toBe("File is empty. Use edit to insert content.");
    expect(empty.details).toMatchObject({
      path: "e.ts",
      resultLineCount: 0,
      contentHash: "hash-e",
    });

    const changed = buildChanged({
      path: "c.ts",
      originalNormalized: "x\n",
      originalHashes: ["aaaa"],
      result: "x\ny\n",
      resultHashes: ["aaaa", "bbbb"],
      contentHash: "hash-c",
      warnings: [],
      snapshotId: "snap-c",
      editMeta: { editsAttempted: 1, noopEditsCount: 0, addedLines: 1, removedLines: 0 },
    });
    expect(changed.details).toMatchObject({
      path: "c.ts",
      snapshotId: "snap-c",
      contentHash: "hash-c",
    });
    expect(changed.details.warnings).toBeUndefined();
    expect(changed.details.servedRows).toHaveLength(2);
  });

  it("buildBatchResult covers all-noop, mixed and single-file branches", () => {
    const noop = buildBatchResult([
      {
        path: "n.ts",
        originalNormalized: "a\n",
        result: "a\n",
        originalHashes: ["aaaa"],
        resultHashes: ["aaaa"],
        resultHash: "h-n",
        warnings: undefined,
        driftNotice: undefined,
        appliedCount: 0,
        noopCount: 2,
        totalAddedLines: 0,
        totalRemovedLines: 0,
      },
    ]);
    expect(noop.details).toMatchObject({ diff: "", classification: "noop" });
    expect(noop.content[0]?.text).toContain("All 2 edit(s)");

    const single = buildBatchResult([
      {
        path: "s.ts",
        originalNormalized: "a\n",
        result: "b\n",
        originalHashes: ["aaaa"],
        resultHashes: ["bbbb"],
        resultHash: "h-s",
        warnings: ["warn"],
        driftNotice: "drift",
        appliedCount: 1,
        noopCount: 0,
        totalAddedLines: 1,
        totalRemovedLines: 1,
        literalDeclarations: 1,
      },
    ]);
    expect(single.details).toMatchObject({
      contentHash: "h-s",
      warnings: ["warn"],
      driftNotice: "drift",
    });
    expect(single.details.servedByPath).toHaveLength(1);

    const multi = buildBatchResult([
      {
        path: "m1.ts",
        originalNormalized: "a\n",
        result: "b\n",
        originalHashes: ["aaaa"],
        resultHashes: ["bbbb"],
        resultHash: "h-m1",
        warnings: undefined,
        driftNotice: undefined,
        appliedCount: 1,
        noopCount: 0,
        totalAddedLines: 1,
        totalRemovedLines: 1,
      },
      {
        path: "m2.ts",
        originalNormalized: "c\n",
        result: "d\n",
        originalHashes: ["cccc"],
        resultHashes: ["dddd"],
        resultHash: "h-m2",
        warnings: undefined,
        driftNotice: undefined,
        appliedCount: 1,
        noopCount: 1,
        totalAddedLines: 1,
        totalRemovedLines: 1,
      },
    ]);
    expect(multi.details.contentHash).toBeUndefined();
    expect(multi.details.servedByPath).toHaveLength(2);
    expect(multi.content[0]?.text).toContain("2 file(s)");
  });
});
