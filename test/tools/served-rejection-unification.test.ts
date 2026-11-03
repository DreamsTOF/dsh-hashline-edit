import { describe, it, expect, beforeAll } from "vitest";
import { initHasher } from "../../src/hashline/hasher";
import { contentOnlyHashes } from "../../src/hashline/hash-identity.js";
import { DomainError } from "../../src/domain-errors.js";
import { fmtMismatchWithServes, resEdit, valEdit } from "../../src/hashline/resolve";
import { resolveLeasedEdit } from "../../src/hashline/lease-resolve";
import type { LeaseSpanSource } from "../../src/hashline/resolve";
import { makeStaleAnchorRejection } from "../../src/served-session/serve-render";

beforeAll(async () => {
  await initHasher();
});

function countMatches(text: string, re: RegExp): number {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  return (text.match(new RegExp(re.source, flags)) ?? []).length;
}

function evidenceCount(message: string): number {
  return countMatches(message, /\bCurrent range\b/);
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const oneRow = [{ position: 0, hash: "AAAA" }];
const oneBlock = "AAAA│alpha";

describe("t11: one served evidence block per range-family rejection", () => {
  it("renders exactly one evidence section for every row-carrying code", () => {
    const cases: ReadonlyArray<readonly [string, DomainError]> = [
      [
        "E_STALE_ANCHOR",
        new DomainError("E_STALE_ANCHOR", {
          headline: "anchor gone.",
          servedRows: oneRow,
          servedBlock: oneBlock,
          cause: "never-served",
        }),
      ],
      [
        "E_STALE_RANGE",
        new DomainError("E_STALE_RANGE", {
          headline: "line 1 differs from what was served.",
          servedRows: oneRow,
          servedBlock: oneBlock,
          cause: "served-range staleness",
        }),
      ],
      [
        "E_UNVERIFIED_RANGE",
        new DomainError("E_UNVERIFIED_RANGE", {
          servedRows: oneRow,
          servedBlock: oneBlock,
          cause: "retirement",
        }),
      ],
      [
        "E_BATCH_ABORT",
        new DomainError("E_BATCH_ABORT", {
          earlierIndex: 0,
          laterIndex: 1,
          earlierStart: 1,
          earlierEnd: 1,
          laterStart: 1,
          laterEnd: 2,
          path: "sample.ts",
          servedBlock: oneBlock,
        }),
      ],
      [
        "E_NOOP_LOOP",
        new DomainError("E_NOOP_LOOP", {
          ref: "edit[0]",
          removeFrom: "AAAA",
          removeTo: "AAAA",
          count: 3,
          batch: false,
          servedRows: oneRow,
          servedBlock: oneBlock,
        }),
      ],
    ];
    for (const [code, error] of cases) {
      expect(evidenceCount(error.message), code).toBe(1);
      expect(error.message.startsWith(`[MODEL] [${code}] `), code).toBe(true);
    }
  });

  it("does not double the block when a forwarded headline already carries it", () => {
    const cases = [
      ["E_STALE_ANCHOR", "Current range:"],
      ["E_STALE_RANGE", "Current range (fresh read):"],
    ] as const;
    for (const [code, heading] of cases) {
      const headline = `anchor gone.\n${heading}\n${oneBlock}`;
      const error =
        code === "E_STALE_ANCHOR"
          ? new DomainError(code, {
              headline,
              servedRows: oneRow,
              servedBlock: oneBlock,
              cause: "never-served",
            })
          : new DomainError(code, {
              headline,
              servedRows: oneRow,
              servedBlock: oneBlock,
              cause: "served-range staleness",
            });
      // Mutation witness: without `appendServedBlock`'s already-present guard this renders the
      // section twice (the guard is the only line between one and two copies).
      expect(evidenceCount(error.message), code).toBe(1);
      expect(error.message, code).toBe(`[MODEL] [${code}] ${headline}`);
    }
  });

  it("lists a single-line anchor once with the singular label", () => {
    const error = new DomainError("E_UNKNOWN_ANCHOR", {
      path: "sample.ts",
      anchors: ["AAAA", "AAAA"],
    });
    expect(error.message).toBe(
      '[MODEL] [E_UNKNOWN_ANCHOR] sample.ts has not served the anchor "AAAA".',
    );
    expect(countMatches(error.message, /"AAAA"/)).toBe(1);
    expect(error.message).not.toContain('anchors "AAAA"');
  });

  it("lists each multi-line anchor once with the plural label", () => {
    const error = new DomainError("E_UNKNOWN_ANCHOR", {
      path: "sample.ts",
      anchors: ["AAAA", "BBBB"],
    });
    expect(error.message).toBe(
      '[MODEL] [E_UNKNOWN_ANCHOR] sample.ts has not served the anchors "AAAA", "BBBB".',
    );
    expect(countMatches(error.message, /"AAAA"/)).toBe(1);
    expect(countMatches(error.message, /"BBBB"/)).toBe(1);
  });

  it("dedupes foreign-anchor anchors and homes", () => {
    const error = new DomainError("E_FOREIGN_ANCHOR", {
      path: "target.ts",
      anchors: ["AAAA", "AAAA"],
      homes: ["source.ts", "source.ts"],
    });
    expect(error.message).toBe(
      '[MODEL] [E_FOREIGN_ANCHOR] the anchor "AAAA" was served for source.ts, not for target.ts.',
    );
    expect(countMatches(error.message, /"AAAA"/)).toBe(1);
    expect(countMatches(error.message, /source\.ts/)).toBe(1);
  });

  it("keeps one anchor occurrence on the lease path for anchor_from === anchor_to", () => {
    const emptySource: LeaseSpanSource = {
      currentSnapshotHash: "C",
      leaseFor: () => undefined,
      rebasedLineOf: () => undefined,
    };
    let caught: Error | undefined;
    try {
      resolveLeasedEdit({
        edit: resEdit({ anchor_from: "AAAA", anchor_to: "AAAA", text: "x" }),
        snapshot: { fileHashes: ["AAAA", "BBBB"], fileLines: ["a", "b"], filePath: "sample.ts" },
        served: [],
        source: emptySource,
      });
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toMatch(/\[MODEL\] \[E_UNKNOWN_ANCHOR\]/);
    expect(countMatches(caught!.message, /"AAAA"/)).toBe(1);
    expect(caught!.message).not.toContain('anchors "AAAA"');
  });

  it("renders fmtMismatchWithServes rows only through the rejection's single block", () => {
    const lines = ["alpha", "beta", "gamma"];
    const hashes = contentOnlyHashes(lines.join("\n"));
    const snapshot = { fileHashes: hashes, fileLines: lines, filePath: "sample.ts" };
    // The head bound resolves, so the failed tail contributes context rows around a real line.
    const edit = resEdit({ anchor_from: hashes[1]!, anchor_to: "ZZZZ", text: "x" });
    const { mismatches } = valEdit(edit, snapshot, undefined);
    const { message, servedRows } = fmtMismatchWithServes(mismatches, snapshot);

    expect(message).toContain('1 stale anchor in sample.ts: "ZZZZ".');
    expect(message).not.toContain("Re-read the full file");
    // Facts-only summary: no `HASH│row` line; the rows travel in the structured field.
    expect(message.split("\n").some((line) => /^[A-Za-z0-9]{4}│/.test(line))).toBe(false);
    expect(servedRows.length).toBeGreaterThan(0);

    const error = makeStaleAnchorRejection({
      headline: message,
      startLine: 1,
      endLine: lines.length,
      snapshot,
      cause: "never-served",
    });
    expect(evidenceCount(error.message)).toBe(1);
    for (const row of servedRows) {
      const rendered = `${row.hash}│${lines[row.position]}`;
      expect(countMatches(error.message, new RegExp(escapeRe(rendered)))).toBe(1);
    }
  });

  it("measures the rejected-round character cost of the forwarded shape", () => {
    const lines = ["alpha", "beta", "gamma"];
    const hashes = contentOnlyHashes(lines.join("\n"));
    const snapshot = { fileHashes: hashes, fileLines: lines, filePath: "sample.ts" };
    const edit = resEdit({ anchor_from: hashes[1]!, anchor_to: "ZZZZ", text: "x" });
    const { mismatches } = valEdit(edit, snapshot, undefined);
    const { message } = fmtMismatchWithServes(mismatches, snapshot);
    const error = makeStaleAnchorRejection({
      headline: message,
      startLine: 1,
      endLine: lines.length,
      snapshot,
      cause: "never-served",
    });
    // The cost of the duplication this task removes: the same rejection with its evidence
    // section appended a second time.
    const duplicated = `${error.message}\nCurrent range:\n${error.servedBlock}`;
    // eslint-disable-next-line no-console -- the task records the measured numbers from this line.
    console.log(
      `[t11-measure] forwarded E_STALE_ANCHOR rejection: rendered ${error.message.length} chars; duplicated delivery ${duplicated.length} chars`,
    );
    expect(error.message.length).toBeLessThan(duplicated.length);
  });
});
