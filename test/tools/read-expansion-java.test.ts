import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { regRead } from "../support/reg-read";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider";
import {
  GRAMMAR_MANIFEST,
  grammarLanguageForFile,
} from "../../src/read-expansion/grammar-manifest";
import type { GrammarManifest } from "../../src/read-expansion/grammar-manifest";
import {
  anchorRows,
  getText,
  makeFakePiRegistry,
  testSessionManager,
  withTempFile,
} from "../support/fixtures";

const FIXTURE = fileURLToPath(
  new URL("../fixtures/grammars/tree-sitter-java.wasm.gz", import.meta.url),
);

type ReadResult = {
  content: Array<{ text?: string }>;
  details?: { widened?: unknown };
};

/** Serve the pinned Java grammar from the local gzip fixture; verify still checks its digest. */
function fixtureFetch(): typeof fetch {
  return (async () => {
    const bytes = gunzipSync(readFileSync(FIXTURE));
    // SAFETY: Node's fetch accepts a Uint8Array body at runtime; the DOM BodyInit union narrows it.
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

function offlineFetch(): typeof fetch {
  return (async () => {
    throw new Error("offline");
  }) as typeof fetch;
}

function mismatchFetch(): typeof fetch {
  return (async () => {
    const bytes = new TextEncoder().encode("not the pinned java grammar");
    // SAFETY: Node's fetch accepts a Uint8Array body at runtime; the DOM BodyInit union narrows it.
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

function reader(
  cacheRoot: string,
  fetchImpl: typeof fetch = fixtureFetch(),
  manifest?: GrammarManifest,
) {
  const { pi, getTool } = makeFakePiRegistry();
  regRead(pi, {
    spanProvider: createReadSpanProvider({
      cacheRoot,
      fetchImpl,
      ...(manifest === undefined ? {} : { manifest }),
    }),
  });
  return getTool("read") as {
    execute(
      callId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ): Promise<ReadResult>;
  };
}

/** A pin whose digest names no shipped asset, so only a fetch can satisfy it. */
function unbundledManifest() {
  const entry = GRAMMAR_MANIFEST.java!;
  return { java: { ...entry, sha256: "00".repeat(32) } };
}

function plainReader() {
  const { pi, getTool } = makeFakePiRegistry();
  regRead(pi);
  return getTool("read") as ReturnType<typeof reader>;
}

function runRead(
  tool: ReturnType<typeof reader>,
  cwd: string,
  params: unknown,
): Promise<ReadResult> {
  return tool.execute("read-expansion-java", params, undefined, undefined, {
    cwd,
    sessionManager: testSessionManager,
  });
}

function lines(result: ReadResult): string[] {
  return anchorRows(getText(result)).map((row) => row.slice(row.indexOf("│") + 1));
}

function notes(result: ReadResult): string[] {
  return getText(result)
    .split("\n")
    .filter((line) => line.includes("[widened "));
}

async function withRealGrammar(run: (cacheRoot: string) => Promise<void>): Promise<void> {
  const cacheRoot = await mkdtemp(join(tmpdir(), "pbe-java-expansion-"));
  try {
    await run(cacheRoot);
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

const CLASS_SOURCE = `public class Demo {\n    private int value;\n\n    /** Adds two numbers. */\n    public int add(int a, int b) {\n        return a + b;\n    }\n}\n`;

describe("read expansion: Java boundaries", () => {
  it("pins the official Java grammar and maps .java files to it", () => {
    expect(GRAMMAR_MANIFEST.java).toEqual({
      language: "java",
      version: "0.23.5",
      url: "https://github.com/tree-sitter/tree-sitter-java/releases/download/v0.23.5/tree-sitter-java.wasm",
      sha256: "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4",
    });
    expect(grammarLanguageForFile("Demo.java")).toBe("java");
  });

  it("includes the JavaDoc block and widens to the method", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Demo.java", CLASS_SOURCE, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 6, limit: 1 }],
        });

        expect(lines(result)).toEqual([
          "    /** Adds two numbers. */",
          "    public int add(int a, int b) {",
          "        return a + b;",
          "    }",
        ]);
        expect(notes(result)).toEqual(["[widened 6-6 -> 4-7, method add]"]);
        expect(result.details?.widened).toBeUndefined();
      });
    });
  });

  it("widens to a constructor with its own protocol kind", async () => {
    const source = `public class Demo {\n    private int value;\n\n    public Demo(int value) {\n        this.value = value;\n    }\n}\n`;
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Constructor.java", source, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 5, limit: 1 }],
        });

        expect(lines(result)).toEqual([
          "    public Demo(int value) {",
          "        this.value = value;",
          "    }",
        ]);
        expect(notes(result)).toEqual(["[widened 5-5 -> 4-6, constructor Demo]"]);
      });
    });
  });

  it("widens a class-body field probe to the class", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Demo.java", CLASS_SOURCE, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 2, limit: 1 }],
        });

        expect(lines(result)[0]).toBe("public class Demo {");
        expect(lines(result).at(-1)).toBe("}");
        expect(notes(result)).toEqual(["[widened 2-2 -> 1-8, class Demo]"]);
      });
    });
  });

  it("leaves a package declaration and import line exact", async () => {
    const source = `package demo;\n\nimport java.util.List;\n\npublic class Demo {\n    void run() {}\n}\n`;
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Demo.java", source, async ({ cwd, path }) => {
        const tool = reader(cacheRoot);
        for (const offset of [1, 3]) {
          const result = await runRead(tool, cwd, { file: path, windows: [{ offset, limit: 1 }] });
          expect(lines(result)).toEqual([source.split("\n")[offset - 1]]);
          expect(notes(result)).toEqual([]);
        }
      });
    });
  });

  it("refuses a method above the 80-line code cap and serves the exact window", async () => {
    const body = Array.from({ length: 82 }, (_, index) => `        int value${index} = ${index};`);
    const source = `public class Big {\n    void run() {\n${body.join("\n")}\n    }\n}\n`;
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Big.java", source, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 40, limit: 1 }],
        });

        expect(lines(result)).toEqual(["        int value37 = 37;"]);
        expect(notes(result)).toEqual([]);
      });
    });
  });

  it("returns the exact pre-change bytes when no grammar can be obtained", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Demo.java", CLASS_SOURCE, async ({ cwd, path }) => {
        const params = { file: path, windows: [{ offset: 6, limit: 1 }] };
        const baseline = await runRead(plainReader(), cwd, params);

        for (const fetchImpl of [offlineFetch(), mismatchFetch()]) {
          const result = await runRead(
            reader(cacheRoot, fetchImpl, unbundledManifest()),
            cwd,
            params,
          );
          expect(getText(result)).toBe(getText(baseline));
          expect(notes(result)).toEqual([]);
        }
      });
    });
  });
});
