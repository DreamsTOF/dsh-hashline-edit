import { describe, expect, it } from "vitest";
import type { GrammarHandle, SyntaxNodeLike } from "../src/read-expansion/ast-span.js";
import type { FileIO } from "./contracts.js";
import { toCanonicalValue, withWarning } from "./tools/output.js";
import {
  grammarForPath,
  readSyntaxBaseline,
  syntaxWarningAfterEdit,
  syntaxWarningForEdit,
} from "./syntax-health.js";

type NodeInit = {
  type?: string;
  row?: number;
  children?: SyntaxNodeLike[];
};

/** A minimal syntax node; an ERROR node reports itself and any ancestor inherits it. */
function node(init: NodeInit = {}): SyntaxNodeLike {
  const type = init.type ?? "program";
  const row = init.row ?? 0;
  const children = init.children ?? [];
  return {
    type,
    startPosition: { row, column: 0 },
    endPosition: { row, column: 0 },
    hasError: type === "ERROR" || children.some((child) => child.hasError),
    namedChildren: children,
  };
}

/** A grammar whose result is decided by the source: a source naming BROKEN parses with one error. */
function fakeGrammar(): GrammarHandle {
  return {
    parse(source: string) {
      const children = source.includes("BROKEN") ? [node({ type: "ERROR", row: 4 })] : [];
      return { rootNode: node({ children }), delete() {} };
    },
  };
}

function grammarPort(): { grammarFor: () => Promise<GrammarHandle | undefined> } {
  return { grammarFor: () => Promise.resolve(fakeGrammar()) };
}

const encoder = new TextEncoder();

/** A read-only io seam that answers with one text and records every path it was asked for. */
function textIo(text: string, reads: string[] = []): Pick<FileIO, "read"> {
  return {
    read: (path: string) => {
      reads.push(path);
      return Promise.resolve(encoder.encode(text));
    },
  };
}

describe("grammarForPath", () => {
  it("maps the supported extensions, ignoring case", () => {
    expect(grammarForPath("/a/b.ts")).toBe("typescript");
    expect(grammarForPath("/a/b.MTS")).toBe("typescript");
    expect(grammarForPath("/a/b.tsx")).toBe("tsx");
    expect(grammarForPath("/a/b.jsx")).toBe("tsx");
    expect(grammarForPath("/a/b.pyi")).toBe("python");
    expect(grammarForPath("/a/b.go")).toBe("go");
    expect(grammarForPath("/a/b.rs")).toBe("rust");
    expect(grammarForPath("/a/b.java")).toBe("java");
    expect(grammarForPath("/a/b.vue")).toBe("vue");
  });

  it("has no grammar for an uncovered extension or a dotless path", () => {
    expect(grammarForPath("/a/b.md")).toBeUndefined();
    expect(grammarForPath("/a/b.json")).toBeUndefined();
    expect(grammarForPath("/a/Makefile")).toBeUndefined();
  });
});

describe("syntaxWarningForEdit", () => {
  it("reports the line of an error the edit introduced", async () => {
    const warning = await syntaxWarningForEdit(
      "/a/b.ts",
      "const a = 1;\n",
      "const a = 1;\nBROKEN\n",
      grammarPort(),
    );
    expect(warning).toContain("[W_SYNTAX]");
    expect(warning).toContain("near line 5");
    expect(warning).toContain("committed as written");
  });

  it("says nothing when the text did not change", async () => {
    expect(
      await syntaxWarningForEdit("/a/b.ts", "BROKEN", "BROKEN", grammarPort()),
    ).toBeUndefined();
  });

  it("says nothing when the file already carried errors before the edit", async () => {
    expect(
      await syntaxWarningForEdit("/a/b.ts", "BROKEN", "BROKEN MORE", grammarPort()),
    ).toBeUndefined();
  });

  it("says nothing when the edited file parses cleanly", async () => {
    expect(await syntaxWarningForEdit("/a/b.ts", "BROKEN", "clean", grammarPort())).toBeUndefined();
  });

  it("says nothing when no grammar covers the path", async () => {
    const warning = await syntaxWarningForEdit("/a/b.md", "x", "BROKEN", {
      grammarFor: () => Promise.resolve(undefined),
    });
    expect(warning).toBeUndefined();
  });

  it("says nothing when the caller already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const warning = await syntaxWarningForEdit("/a/b.ts", "clean", "BROKEN", {
      ...grammarPort(),
      signal: controller.signal,
    });
    expect(warning).toBeUndefined();
  });

  it("swallows a parser that throws instead of failing the edit", async () => {
    const warning = await syntaxWarningForEdit("/a/b.ts", "clean", "BROKEN", {
      grammarFor: () =>
        Promise.resolve({
          parse: () => {
            throw new Error("wasm mismatch");
          },
        }),
    });
    expect(warning).toBeUndefined();
  });

  it("swallows a parse that declines to return a tree", async () => {
    const warning = await syntaxWarningForEdit("/a/b.ts", "clean", "BROKEN", {
      grammarFor: () => Promise.resolve({ parse: () => null }),
    });
    expect(warning).toBeUndefined();
  });
});

describe("readSyntaxBaseline", () => {
  it("does not read a path no grammar covers", async () => {
    const reads: string[] = [];
    const baseline = await readSyntaxBaseline(textIo("x", reads), "/a/b.md");
    expect(baseline).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it("captures the text of a covered path", async () => {
    const baseline = await readSyntaxBaseline(textIo("const a = 1;\n"), "/a/b.ts");
    expect(baseline).toEqual({ path: "/a/b.ts", text: "const a = 1;\n" });
  });

  it("stays silent when the file cannot be read", async () => {
    const failing: Pick<FileIO, "read"> = { read: () => Promise.reject(new Error("EACCES")) };
    expect(await readSyntaxBaseline(failing, "/a/b.ts")).toBeUndefined();
  });

  it("stays silent when the caller already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const reads: string[] = [];
    expect(
      await readSyntaxBaseline(textIo("x", reads), "/a/b.ts", controller.signal),
    ).toBeUndefined();
    expect(reads).toEqual([]);
  });
});

describe("syntaxWarningAfterEdit", () => {
  it("re-reads the committed file and reports the introduced error", async () => {
    const warning = await syntaxWarningAfterEdit(
      textIo("const a = 1;\nBROKEN\n"),
      { path: "/a/b.ts", text: "const a = 1;\n" },
      grammarPort(),
    );
    expect(warning).toContain("[W_SYNTAX]");
  });

  it("says nothing when the committed file cannot be read back", async () => {
    const failing: Pick<FileIO, "read"> = { read: () => Promise.reject(new Error("ENOENT")) };
    expect(
      await syntaxWarningAfterEdit(failing, { path: "/a/b.ts", text: "clean" }, grammarPort()),
    ).toBeUndefined();
  });
});

describe("withWarning", () => {
  const applied = toCanonicalValue({
    content: [{ type: "text", text: "Applied 1 edit." }],
    details: { path: "a.ts", warnings: ["[W_OLD] prior"] },
  });

  it("appends to both the model text and the details warnings array", () => {
    const next = withWarning(applied, "[W_SYNTAX] introduced a syntax error.");
    expect(next.content).toEqual([
      { type: "text", text: "Applied 1 edit.\n\n[W_SYNTAX] introduced a syntax error." },
    ]);
    expect((next.details as { warnings: string[] }).warnings).toEqual([
      "[W_OLD] prior",
      "[W_SYNTAX] introduced a syntax error.",
    ]);
    expect((next.details as { path: string }).path).toBe("a.ts");
  });

  it("creates the warnings array when the result carried none", () => {
    const bare = toCanonicalValue({ content: [{ type: "text", text: "Applied." }], details: {} });
    const next = withWarning(bare, "[W_SYNTAX] boom");
    expect((next.details as { warnings: string[] }).warnings).toEqual(["[W_SYNTAX] boom"]);
  });

  it("returns the very same result when there is no warning", () => {
    expect(withWarning(applied, undefined)).toBe(applied);
  });
});
