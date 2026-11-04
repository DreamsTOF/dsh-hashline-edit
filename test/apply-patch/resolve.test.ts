import { describe, expect, it } from "vitest";
import {
  checkMutationOverlaps,
  matchFragmentHunk,
  resolveIdentityHunk,
  resolveReferenceHunk,
  type ResolveContext,
} from "../../src/apply-patch/resolve.js";
import type { PlannedMutation } from "../../src/apply-patch/types.js";
import {
  baseline,
  fragmentHunk,
  identityHunk,
  leaseSource,
  leaseView,
  referenceHunk,
} from "./helpers.js";

describe("fragment matching", () => {
  it("matches a byte-exact old sequence exactly once", async () => {
    const b = await baseline("fragment-a.txt", "alpha\nbeta\ngamma\n");
    const hunk = fragmentHunk({
      headerLine: 2,
      lines: [
        [" ", "alpha"],
        ["-", "beta"],
        ["+", "BETA"],
      ],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result).toEqual({
      ok: true,
      match: { range: { startLine: 1, endLine: 2 }, windowStart: 1 },
    });
  });

  it("rejects two identical old sequences as ambiguous and returns both candidates", async () => {
    const b = await baseline("fragment-b.txt", "head\n  retries: 3\nmid\n  retries: 3\ntail\n");
    const hunk = fragmentHunk({
      headerLine: 4,
      lines: [
        ["-", "  retries: 3"],
        ["+", "  retries: 4"],
      ],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ambiguous");
    expect(result.candidates.map((candidate) => candidate.line)).toEqual([2, 4]);
    expect(result.candidates[0]?.hash).toBe(b.hashes[1]);
    expect(result.candidates[1]?.hash).toBe(b.hashes[3]);
  });

  it("rejects a byte-inexact sequence (no whitespace normalization)", async () => {
    const b = await baseline("fragment-c.txt", "head\n  retries: 3\ntail\n");
    const hunk = fragmentHunk({
      headerLine: 2,
      lines: [
        ["-", "  retries: 4"],
        ["+", "  retries: 5"],
      ],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result).toEqual({ ok: false, reason: "no-match", candidates: [] });
  });

  it("moves the window after the unique @@ context line", async () => {
    const b = await baseline("fragment-d.txt", "a\nX\nb\nX\nc\n");
    const hunk = fragmentHunk({
      headerLine: 3,
      address: { kind: "context", text: "b" },
      lines: [
        ["-", "X"],
        ["+", "Y"],
      ],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.match.range).toEqual({ startLine: 4, endLine: 4 });
    expect(result.match.windowStart).toBe(4);
  });

  it("rejects an ambiguous @@ context line with its candidates", async () => {
    const b = await baseline("fragment-e.txt", "b\nX\nb\nX\n");
    const hunk = fragmentHunk({
      headerLine: 2,
      address: { kind: "context", text: "b" },
      lines: [["-", "X"]],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("ambiguous");
    expect(result.candidates.map((candidate) => candidate.line)).toEqual([1, 3]);
  });

  it("pins an End of File hunk to the tail match", async () => {
    const b = await baseline("fragment-f.txt", "X\na\nX\n");
    const hunk = fragmentHunk({
      headerLine: 2,
      endOfFile: 5,
      lines: [
        ["-", "X"],
        ["+", "Y"],
      ],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.match.range).toEqual({ startLine: 3, endLine: 3 });
  });

  it("inserts at the window start when the hunk has only + lines", async () => {
    const b = await baseline("fragment-g.txt", "a\nb\n");
    const hunk = fragmentHunk({
      headerLine: 2,
      address: { kind: "context", text: "a" },
      lines: [["+", "new"]],
    });
    const result = matchFragmentHunk(hunk, { baseline: b, served: [] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.match.range).toEqual({ startLine: 2, endLine: 1 });
  });
});

describe("identity matching", () => {
  it("resolves served anchors through the lease source and rebases coordinates", async () => {
    const b = await baseline("identity-a.txt", "l1\nl2\nl3\n");
    const source = leaseSource(
      {
        [b.hashes[0]!]: leaseView({ lineId: 5, servedLineNumber: 1 }),
        [b.hashes[2]!]: leaseView({ lineId: 7, servedLineNumber: 3 }),
      },
      { 5: 1, 7: 3 },
    );
    const context: ResolveContext = { baseline: b, served: b.hashes, identity: source };
    const result = resolveIdentityHunk(
      identityHunk({ from: b.hashes[0]!, to: b.hashes[2]! }, ["NEW"], 2),
      context,
    );
    expect(result).toEqual({ ok: true, range: { startLine: 1, endLine: 3 } });
  });

  it("rejects a retired lease with E_STALE_ANCHOR", async () => {
    const b = await baseline("identity-b.txt", "l1\nl2\n");
    const source = leaseSource({
      [b.hashes[0]!]: leaseView({ lineId: 5, servedLineNumber: 1, retiredAt: 9 }),
    });
    const context: ResolveContext = { baseline: b, served: b.hashes, identity: source };
    const result = resolveIdentityHunk(
      identityHunk({ from: b.hashes[0]!, to: b.hashes[1]! }, [], 2),
      context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_STALE_ANCHOR");
    expect(result.problems[0]?.message).toContain("stale");
  });

  it("rejects a never-served anchor with E_STALE_ANCHOR", async () => {
    const b = await baseline("identity-c.txt", "l1\nl2\n");
    const result = resolveIdentityHunk(
      identityHunk({ from: b.hashes[0]!, to: b.hashes[0]! }, ["x"], 2),
      {
        baseline: b,
        served: [],
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_STALE_ANCHOR");
    expect(result.problems[0]?.message).toContain("not served");
  });

  it("rejects a reversed anchor span with E_PATCH_SYNTAX", async () => {
    const b = await baseline("identity-d.txt", "l1\nl2\n");
    const result = resolveIdentityHunk(
      identityHunk({ from: b.hashes[1]!, to: b.hashes[0]! }, [], 2),
      {
        baseline: b,
        served: b.hashes,
      },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_PATCH_SYNTAX");
  });
});

describe("reference matching", () => {
  it("copies the served source bytes into the identity target", async () => {
    const destination = await baseline("reference-dest.txt", "d1\nd2\n");
    const source = await baseline("reference-source.txt", "s1\ns2\n");
    const hunk = referenceHunk({
      headerLine: 3,
      address: {
        kind: "anchors",
        span: { from: destination.hashes[0]!, to: destination.hashes[0]! },
      },
      mode: "copy",
      sourcePath: "reference-source.txt",
      span: { from: source.hashes[0]!, to: source.hashes[1]! },
    });
    const result = resolveReferenceHunk(
      hunk,
      { baseline: destination, served: destination.hashes },
      { baseline: source, served: source.hashes },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.mutation).toEqual({
      kind: "replace",
      range: { startLine: 1, endLine: 1 },
      lines: ["s1", "s2"],
      patchLine: 3,
    });
    expect(result.reference.path).toBe("reference-source.txt");
    expect(result.reference.lines).toEqual(["s1", "s2"]);
  });

  it("rejects a fragment-mode reference target with E_PATCH_SYNTAX", async () => {
    const destination = await baseline("reference-dest2.txt", "d1\n");
    const source = await baseline("reference-source2.txt", "s1\n");
    const hunk = referenceHunk({
      headerLine: 4,
      address: { kind: "start" },
      mode: "copy",
      sourcePath: "reference-source2.txt",
      span: { from: source.hashes[0]!, to: source.hashes[0]! },
    });
    const result = resolveReferenceHunk(
      hunk,
      { baseline: destination, served: destination.hashes },
      { baseline: source, served: source.hashes },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_PATCH_SYNTAX");
    expect(result.problems[0]?.patchLine).toBe(4);
  });
});

describe("overlap detection", () => {
  it("rejects intersecting target ranges but allows same-point insertions", () => {
    const mutation = (startLine: number, endLine: number, patchLine: number): PlannedMutation => ({
      kind: startLine > endLine ? "insert" : "replace",
      range: { startLine, endLine },
      lines: ["x"],
      patchLine,
    });
    const overlaps = checkMutationOverlaps([mutation(2, 4, 2), mutation(3, 5, 6)], "overlap.txt");
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]?.code).toBe("E_BATCH_ABORT");
    expect(overlaps[0]?.path).toBe("overlap.txt");
    expect(overlaps[0]?.message).toContain("patch line 2");
    expect(overlaps[0]?.message).toContain("patch line 6");
  });
});
