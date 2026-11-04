import { describe, expect, it } from "vitest";
import { parseAnchorSpan, parseApplyPatch } from "../../src/apply-patch/grammar.js";
import type { PatchDocument, PatchProblem, UpdateFileOp } from "../../src/apply-patch/types.js";

const BEGIN = "*** Begin Patch";
const END = "*** End Patch";

function patch(...lines: string[]): string {
  return [BEGIN, ...lines, END].join("\n") + "\n";
}

function documentOf(input: string): PatchDocument {
  const result = parseApplyPatch(input);
  if (!result.ok) {
    throw new Error(`expected success, got problems: ${JSON.stringify(result.problems)}`);
  }
  return result.document;
}

function problemsOf(input: string): readonly PatchProblem[] {
  const result = parseApplyPatch(input);
  if (result.ok) throw new Error("expected a rejection");
  return result.problems;
}

function expectSyntaxProblems(
  input: string,
  expected: readonly { line: number; contains?: string }[],
): void {
  const problems = problemsOf(input);
  expect(problems.map((problem) => problem.code)).toEqual(expected.map(() => "E_PATCH_SYNTAX"));
  expect(problems.map((problem) => problem.patchLine)).toEqual(expected.map((entry) => entry.line));
  expected.forEach((entry, index) => {
    if (entry.contains !== undefined) {
      expect(problems[index]?.message).toContain(entry.contains);
    }
  });
}

function updateOf(input: string, index = 0): UpdateFileOp {
  const op = documentOf(input).files[index];
  if (op === undefined || op.kind !== "update") throw new Error("expected an update op");
  return op;
}

describe("apply_patch grammar — document structure", () => {
  it("parses an empty patch document", () => {
    const document = documentOf(`${BEGIN}\n${END}\n`);
    expect(document.files).toEqual([]);
    expect(document.lineCount).toBe(2);
  });

  it("parses Add File with content lines, preserving content verbatim", () => {
    const document = documentOf(patch("*** Add File: src/new.ts", "+one", "+  indented"));
    expect(document.files).toEqual([
      {
        kind: "add",
        path: "src/new.ts",
        headerLine: 2,
        contentLines: ["one", "  indented"],
      },
    ]);
    expect(document.lineCount).toBe(5);
  });

  it("parses an empty Add File", () => {
    const document = documentOf(patch("*** Add File: empty.txt"));
    expect(document.files).toEqual([
      { kind: "add", path: "empty.txt", headerLine: 2, contentLines: [] },
    ]);
  });

  it("parses Delete File", () => {
    const document = documentOf(patch("*** Delete File: legacy/old.ts"));
    expect(document.files).toEqual([{ kind: "delete", path: "legacy/old.ts", headerLine: 2 }]);
  });

  it("parses multiple file operations in submission order", () => {
    const document = documentOf(
      patch(
        "*** Add File: new.ts",
        "+new",
        "*** Update File: old.ts",
        "@@",
        "-old",
        "+new-old",
        "*** Delete File: dead.ts",
      ),
    );
    expect(document.files.map((file) => [file.kind, file.path])).toEqual([
      ["add", "new.ts"],
      ["update", "old.ts"],
      ["delete", "dead.ts"],
    ]);
  });

  it("accepts CRLF line endings and a UTF-8 BOM", () => {
    const input = `\uFEFF${patch("*** Add File: a.ts", "+x")}`.replace(/\n/g, "\r\n");
    const document = documentOf(input);
    expect(document.lineCount).toBe(4);
    expect(document.files).toEqual([
      { kind: "add", path: "a.ts", headerLine: 2, contentLines: ["x"] },
    ]);
  });
});

describe("apply_patch grammar — fragment hunks", () => {
  it("parses a bare @@ fragment hunk with context, removal and addition lines", () => {
    const op = updateOf(patch("*** Update File: src/a.ts", "@@", " context", "-old", "+new"));
    expect(op.hunks).toEqual([
      {
        kind: "fragment",
        address: { kind: "start" },
        headerLine: 3,
        lines: [
          { op: "context", text: "context", line: 4 },
          { op: "remove", text: "old", line: 5 },
          { op: "add", text: "new", line: 6 },
        ],
      },
    ]);
  });

  it("parses an @@ <context> fragment hunk", () => {
    const op = updateOf(patch("*** Update File: a.ts", "@@ function run() {", " return 1;"));
    expect(op.hunks).toEqual([
      {
        kind: "fragment",
        address: { kind: "context", text: "function run() {" },
        headerLine: 3,
        lines: [{ op: "context", text: "return 1;", line: 4 }],
      },
    ]);
  });

  it("parses *** End of File as a tail pin on a fragment hunk", () => {
    const op = updateOf(patch("*** Update File: tail.ts", "@@", "+last", "*** End of File"));
    expect(op.hunks).toHaveLength(1);
    const hunk = op.hunks[0];
    expect(hunk?.kind).toBe("fragment");
    if (hunk?.kind === "fragment") {
      expect(hunk.endOfFile).toBe(5);
      expect(hunk.lines).toEqual([{ op: "add", text: "last", line: 4 }]);
    }
  });

  it("parses multiple fragment hunks in one update", () => {
    const op = updateOf(
      patch("*** Update File: multi.ts", "@@", " first", "@@ second", " second-context"),
    );
    expect(op.hunks).toHaveLength(2);
    expect(op.hunks[0]?.kind).toBe("fragment");
    expect(op.hunks[1]?.kind).toBe("fragment");
    if (op.hunks[1]?.kind === "fragment") {
      expect(op.hunks[1].address).toEqual({ kind: "context", text: "second" });
    }
  });
});

describe("apply_patch grammar — identity hunks", () => {
  it("parses @@<a> as a single-line identity span", () => {
    const op = updateOf(patch("*** Update File: a.ts", "@@aB3c", "+replacement", "+second"));
    expect(op.hunks).toEqual([
      {
        kind: "identity",
        span: { from: "aB3c", to: "aB3c" },
        headerLine: 3,
        addedLines: ["replacement", "second"],
      },
    ]);
  });

  it("parses an identity hunk with an empty body as a span deletion", () => {
    const op = updateOf(patch("*** Update File: a.ts", "@@aB3c"));
    expect(op.hunks).toEqual([
      {
        kind: "identity",
        span: { from: "aB3c", to: "aB3c" },
        headerLine: 3,
        addedLines: [],
      },
    ]);
  });

  it("parses @@<a>-<b> as a closed identity range", () => {
    const op = updateOf(patch("*** Update File: a.ts", "@@aB3c-Z9y8", "+replacement"));
    expect(op.hunks).toEqual([
      {
        kind: "identity",
        span: { from: "aB3c", to: "Z9y8" },
        headerLine: 3,
        addedLines: ["replacement"],
      },
    ]);
  });

  it("parses fragment and identity hunks mixed in one update", () => {
    const op = updateOf(
      patch(
        "*** Update File: mixed.ts",
        "@@",
        " keep",
        "@@aB3c",
        "+added",
        "@@ context",
        "-gone",
        "@@Xy12-Ws34",
        "+range",
      ),
    );
    expect(op.hunks.map((hunk) => hunk.kind)).toEqual([
      "fragment",
      "identity",
      "fragment",
      "identity",
    ]);
    expect(op.hunks.map((hunk) => hunk.headerLine)).toEqual([3, 5, 7, 9]);
  });

  it("uses the space rule: @@ aB3c is context while @@aB3c is identity", () => {
    const op = updateOf(
      patch("*** Update File: amb.ts", "@@ aB3c", " context line", "@@aB3c", "+new"),
    );
    expect(op.hunks).toHaveLength(2);
    expect(op.hunks[0]?.kind).toBe("fragment");
    if (op.hunks[0]?.kind === "fragment") {
      expect(op.hunks[0].address).toEqual({ kind: "context", text: "aB3c" });
    }
    expect(op.hunks[1]?.kind).toBe("identity");
    if (op.hunks[1]?.kind === "identity") {
      expect(op.hunks[1].span).toEqual({ from: "aB3c", to: "aB3c" });
    }
  });
});

describe("apply_patch grammar — lifecycle directives", () => {
  it("parses *** Move to: directly after Update File before the first hunk", () => {
    const op = updateOf(
      patch("*** Update File: src/old.ts", "*** Move to: src/new.ts", "@@", "-old", "+new"),
    );
    expect(op.moveTo).toEqual({ path: "src/new.ts", line: 3 });
    expect(op.hunks).toHaveLength(1);
  });

  it("parses a move-only update with no hunks", () => {
    const op = updateOf(patch("*** Update File: old.ts", "*** Move to: new.ts"));
    expect(op.moveTo).toEqual({ path: "new.ts", line: 3 });
    expect(op.hunks).toEqual([]);
  });

  it("preserves paths exactly as written", () => {
    const document = documentOf(patch("*** Add File: src/dir with space/new.ts", "+x"));
    expect(document.files[0]?.path).toBe("src/dir with space/new.ts");
  });
});

describe("apply_patch grammar — reference hunks", () => {
  it("parses a Copy From reference hunk with identity addressing", () => {
    const op = updateOf(
      patch("*** Update File: dst.ts", "@@aB3c-Z9y8", "*** Copy From: src.ts qW1e-Rt5y"),
    );
    expect(op.hunks).toEqual([
      {
        kind: "reference",
        address: { kind: "anchors", span: { from: "aB3c", to: "Z9y8" } },
        source: {
          mode: "copy",
          path: "src.ts",
          span: { from: "qW1e", to: "Rt5y" },
          line: 4,
        },
        headerLine: 3,
      },
    ]);
  });

  it("parses a Cut From reference hunk with a single-line target anchor", () => {
    const op = updateOf(
      patch("*** Update File: dst.ts", "@@aB3c", "*** Cut From: src/my file.ts qW1e-Rt5y"),
    );
    expect(op.hunks).toEqual([
      {
        kind: "reference",
        address: { kind: "anchors", span: { from: "aB3c", to: "aB3c" } },
        source: {
          mode: "cut",
          path: "src/my file.ts",
          span: { from: "qW1e", to: "Rt5y" },
          line: 4,
        },
        headerLine: 3,
      },
    ]);
  });
});

describe("apply_patch grammar — parseAnchorSpan", () => {
  it("accepts a single anchor and a closed anchor range", () => {
    expect(parseAnchorSpan("aB3c")).toEqual({ from: "aB3c", to: "aB3c" });
    expect(parseAnchorSpan("aB3c-Z9y8")).toEqual({ from: "aB3c", to: "Z9y8" });
  });

  it("rejects malformed anchor tokens", () => {
    for (const token of [
      "",
      "abc",
      "abcdE",
      "aB3c-",
      "-Z9y8",
      "aB3c-Z9y",
      "aB3c-Z9y8-Q1w2",
      "aB3c Z9y8",
      "ab-cd",
      "aB3c-_9y8",
    ]) {
      expect(parseAnchorSpan(token), token).toBeUndefined();
    }
  });
});

describe("apply_patch grammar — rejections carry the patch line", () => {
  it("rejects an empty patch at line 1", () => {
    expectSyntaxProblems("", [{ line: 1, contains: "patch is empty" }]);
  });

  it("rejects a patch that does not start with Begin Patch", () => {
    expectSyntaxProblems("hello\n", [{ line: 1, contains: "*** Begin Patch" }]);
  });

  it("rejects a patch with no End Patch at the EOF line", () => {
    expectSyntaxProblems(`${BEGIN}\n*** Add File: a.ts\n+x`, [{ line: 4, contains: "missing" }]);
  });

  it("rejects trailing text after End Patch", () => {
    expectSyntaxProblems(`${BEGIN}\n${END}\nextra\n`, [
      { line: 3, contains: "unexpected content after" },
    ]);
  });

  it("rejects an unknown patch directive", () => {
    expectSyntaxProblems(patch("*** Frobnark: x"), [
      { line: 2, contains: "unknown patch directive" },
    ]);
  });

  it("rejects a duplicate Begin Patch", () => {
    expectSyntaxProblems(patch("*** Begin Patch"), [{ line: 2, contains: "duplicate" }]);
  });

  it("rejects Add File content that does not start with '+'", () => {
    expectSyntaxProblems(patch("*** Add File: a.ts", "hello"), [
      { line: 3, contains: "must start with '+'" },
    ]);
  });

  it("rejects Add File without a path", () => {
    expectSyntaxProblems(patch("*** Add File:"), [{ line: 2, contains: "non-empty path" }]);
  });

  it("rejects Delete File body lines", () => {
    expectSyntaxProblems(patch("*** Delete File: a.ts", "-oops"), [
      { line: 3, contains: "takes no body lines" },
    ]);
  });

  it("rejects Update File without a path", () => {
    expectSyntaxProblems(patch("*** Update File:   "), [{ line: 2, contains: "non-empty path" }]);
  });

  it("rejects Move to after the first hunk", () => {
    expectSyntaxProblems(
      patch("*** Update File: a.ts", "@@", "-old", "+new", "*** Move to: b.ts"),
      [{ line: 6, contains: "before the first hunk" }],
    );
  });

  it("rejects a duplicate Move to directive", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "*** Move to: b.ts", "*** Move to: c.ts"), [
      { line: 4, contains: "duplicate" },
    ]);
  });

  it("rejects Move to without a destination path", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "*** Move to:"), [
      { line: 3, contains: "non-empty path" },
    ]);
  });

  it("rejects a '-' body line inside an identity hunk", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@aB3c", "-old", "+new"), [
      { line: 4, contains: "identity hunk only allows '+'" },
    ]);
  });

  it("rejects a context line inside an identity hunk", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@aB3c", " context"), [
      { line: 4, contains: "identity hunk only allows '+'" },
    ]);
  });

  it("rejects a fragment hunk with no body lines", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@"), [
      { line: 3, contains: "at least one body line" },
    ]);
  });

  it("rejects a reference hunk addressed with bare @@", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@", "*** Copy From: src.ts qW1e-Rt5y"), [
      { line: 3, contains: "identity addressing" },
    ]);
  });

  it("rejects a reference hunk addressed with @@ <context>", () => {
    expectSyntaxProblems(
      patch("*** Update File: a.ts", "@@ context", "*** Cut From: src.ts qW1e-Rt5y"),
      [{ line: 3, contains: "identity addressing" }],
    );
  });

  it("rejects body lines inside a reference hunk", () => {
    expectSyntaxProblems(
      patch("*** Update File: a.ts", "@@aB3c-Z9y8", "*** Copy From: src.ts qW1e-Rt5y", "+extra"),
      [{ line: 5, contains: "takes no body lines" }],
    );
  });

  it("rejects a Copy From span that is not a closed range", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@aB3c", "*** Copy From: src.ts qW1e"), [
      { line: 4, contains: "expected '<anchor>-<anchor>'" },
    ]);
  });

  it("rejects Copy From without a source path", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@aB3c", "*** Copy From:  qW1e-Rt5y"), [
      { line: 4, contains: "expected '<path> <anchor>-<anchor>'" },
    ]);
  });

  it("rejects Copy From outside an identity hunk header", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "*** Copy From: src.ts qW1e-Rt5y"), [
      { line: 3, contains: "identity hunk header" },
    ]);
  });

  it("rejects *** End of File on an identity hunk", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@aB3c", "*** End of File"), [
      { line: 4, contains: "only valid in a fragment hunk" },
    ]);
  });

  it("rejects *** End of File with an empty fragment hunk", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@", "*** End of File"), [
      { line: 4, contains: "at least one body line" },
    ]);
  });

  it("rejects malformed identity headers", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@abc"), [
      { line: 3, contains: "invalid hunk header" },
    ]);
    expectSyntaxProblems(patch("*** Update File: a.ts", "@@aB3c-"), [
      { line: 3, contains: "invalid hunk header" },
    ]);
  });

  it("rejects body lines that appear before any hunk header", () => {
    expectSyntaxProblems(patch("*** Update File: a.ts", "+orphan"), [
      { line: 3, contains: "expected a hunk header" },
    ]);
  });

  it("collects every independently diagnosable problem in patch order", () => {
    expectSyntaxProblems(
      patch(
        "*** Update File: a.ts",
        "@@aB3c",
        "-old",
        "+new",
        "*** Update File: b.ts",
        "*** Add File: c.ts",
        "plain",
      ),
      [
        { line: 4, contains: "identity hunk" },
        { line: 8, contains: "must start with '+'" },
      ],
    );
  });

  it("rejects *** Move to: outside an Update File section", () => {
    expectSyntaxProblems(patch("*** Move to: b.ts"), [
      { line: 2, contains: "only valid directly after" },
    ]);
  });

  it("rejects *** End of File outside a fragment hunk", () => {
    expectSyntaxProblems(patch("*** End of File"), [
      { line: 2, contains: "only valid at the end of a fragment hunk" },
    ]);
  });

  it("rejects a patch over the configured byte limit", () => {
    const result = parseApplyPatch(patch("*** Add File: a.ts", "+x"), { maxBytes: 8 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problems).toHaveLength(1);
      expect(result.problems[0]?.code).toBe("E_PATCH_SYNTAX");
      expect(result.problems[0]?.patchLine).toBe(1);
    }
  });
});
