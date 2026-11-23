/**
 * End-to-end pins for `expand: "item"` (ADR-0031).
 *
 * One anchor names the target and the AST decides its end: the whole syntax item — leading doc
 * comment, attributes and the matching closing brace — is replaced, the neighbours outside the node
 * stay byte-identical (including the trailing newline), and an unsupported file or an unservable
 * anchor fails closed. The expansion is also the authorization to replace interior lines the model
 * never saw: a normal edit naming such a line is refused and the same call with `expand` succeeds.
 *
 * The AST provider is the real one over the pinned TypeScript grammar (the shipped wasm fixture), so
 * the decoration walk that attaches the doc comment is exercised, not stubbed.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { createLocalFileIO } from "../fs.js";
import { initHasher, lineHashes } from "../../src/hashline/hash-identity.js";
import { createAstSpanProvider } from "../../src/read-expansion/ast-provider.js";
import type { SpanProvider } from "../../src/read-expansion/span-expansion.js";
import { withTempFile } from "../../test/support/fixtures.js";
import { buildEditTool } from "./edit.js";
import { buildReadTool } from "./read.js";

const FIXTURE_DIR = fileURLToPath(new URL("../../test/fixtures/grammars/", import.meta.url));

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

let grammarRoot = "";
let spanProvider: SpanProvider;

function fixtureFetch(): typeof fetch {
  return (async () => {
    const bytes = gunzipSync(readFileSync(join(FIXTURE_DIR, "tree-sitter-typescript.wasm.gz")));
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

beforeAll(async () => {
  await initHasher();
  grammarRoot = await mkdtemp(join(tmpdir(), "expand-grammars-"));
  spanProvider = createAstSpanProvider({ cacheRoot: grammarRoot, fetchImpl: fixtureFetch() });
});

afterAll(async () => {
  await rm(grammarRoot, { recursive: true, force: true });
});

function execFor(cwd: string): ToolRunContext {
  const agent = {
    id: "expand-test-session",
    session: { header: { cwd } },
    ctx: { get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined) },
  };
  return {
    callId: "call-expand",
    rootCallId: "call-expand",
    name: "edit",
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("expand"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

function buildTools(): {
  read: ReturnType<typeof buildReadTool>;
  edit: ReturnType<typeof buildEditTool>;
} {
  const deps: ToolDependencies = { io: createLocalFileIO(), sandbox };
  return {
    read: buildReadTool(deps),
    edit: buildEditTool(deps, { spanProvider }),
  };
}

async function textOf(path: string): Promise<string> {
  return readFile(path, "utf-8");
}

describe("edit expand: item", () => {
  it("replaces the whole function through an opening-line anchor (doc comment + closing brace)", async () => {
    const original = [
      "/** Adds two numbers. */",
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
      "function keep(): number {",
      "  return 1;",
      "}",
      "",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[1]!,
              text: "function sum(a: number, b: number): number {\n  return a + b;\n}",
              expand: "item",
            },
          ],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(
        [
          "function sum(a: number, b: number): number {",
          "  return a + b;",
          "}",
          "",
          "function keep(): number {",
          "  return 1;",
          "}",
          "",
        ].join("\n"),
      );
    });
  });

  it("expands only the innermost item when the anchor sits inside a class method", async () => {
    const original = [
      "class Box {",
      "  value = 0;",
      "",
      "  /** Read it. */",
      "  read(): number {",
      "    return this.value;",
      "  }",
      "",
      "  keep(): number {",
      "    return 1;",
      "  }",
      "}",
      "",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[4]!,
              text: "  write(): number {\n    return 2;\n  }",
              expand: "item",
            },
          ],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(
        [
          "class Box {",
          "  value = 0;",
          "",
          "  write(): number {",
          "    return 2;",
          "  }",
          "",
          "  keep(): number {",
          "    return 1;",
          "  }",
          "}",
          "",
        ].join("\n"),
      );
    });
  });

  it("keeps a trailing newline and every byte outside the node", async () => {
    const original = [
      "function first() {",
      "  return 1;",
      "}",
      "",
      "function last() {",
      "  return 2;",
      "}",
      "",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[0]!,
              text: "function first() {\n  return 42;\n}",
              expand: "item",
            },
          ],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(
        [
          "function first() {",
          "  return 42;",
          "}",
          "",
          "function last() {",
          "  return 2;",
          "}",
          "",
        ].join("\n"),
      );
    });
  });

  it("keeps a file with no trailing newline byte-identical outside the node", async () => {
    const original = [
      "function first() {",
      "  return 1;",
      "}",
      "",
      "function last() {",
      "  return 2;",
      "}",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[5]!,
              text: "function last() {\n  return 99;\n}",
              expand: "item",
            },
          ],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(
        [
          "function first() {",
          "  return 1;",
          "}",
          "",
          "function last() {",
          "  return 99;",
          "}",
        ].join("\n"),
      );
    });
  });
  it("deletes the whole item when the payload is empty", async () => {
    const original = ["keep();", "function drop() {", "  return 0;", "}", "after();", ""].join(
      "\n",
    );
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));
      await edit.execute(
        { file: "sample.ts", edits: [{ anchor_from: hashes[1]!, text: "", expand: "item" }] },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(["keep();", "after();", ""].join("\n"));
    });
  });

  it("expands a never-served interior line only through expand, not a normal edit", async () => {
    const original = [
      "/** Doc. */",
      "function target(a: number): number {",
      "  const x = a + 1;",
      "  const y = x + 2;",
      "  return y;",
      "}",
      "",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      // Serve only the first two lines: line 4 carries no lease for this session.
      await read.execute({ path: "sample.ts", offset: 1, limit: 2 }, execFor(cwd));

      await expect(
        edit.execute(
          { file: "sample.ts", edits: [{ anchor_from: hashes[3]!, text: "  const z = 0;" }] },
          execFor(cwd),
        ),
      ).rejects.toMatchObject({ code: "E_UNKNOWN_ANCHOR" });

      await edit.execute(
        {
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[1]!,
              text: "function target(a: number): number {\n  return a;\n}",
              expand: "item",
            },
          ],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(
        ["function target(a: number): number {", "  return a;", "}", ""].join("\n"),
      );
    });
  });

  it("refuses an anchor that sits outside every syntax item", async () => {
    const original = [
      'import { x } from "./x.js";',
      "",
      "function read(): number {",
      "  return x;",
      "}",
      "",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));

      await expect(
        edit.execute(
          { file: "sample.ts", edits: [{ anchor_from: hashes[0]!, text: "x", expand: "item" }] },
          execFor(cwd),
        ),
      ).rejects.toMatchObject({ code: "E_EXPAND_UNAVAILABLE" });
      // SAFETY: the refusal wrote nothing.
      expect(await textOf(path)).toBe(original);
    });
  });

  it("refuses expand together with anchor_to", async () => {
    const { edit } = buildTools();
    await expect(
      edit.execute(
        {
          file: "a.ts",
          edits: [{ anchor_from: "AAAA", anchor_to: "BBBB", text: "x", expand: "item" }],
        },
        execFor(process.cwd()),
      ),
    ).rejects.toMatchObject({ code: "E_BAD_PAYLOAD" });
  });

  it("refuses expand on a file with no syntax grammar", async () => {
    const original = "just some text\nover two lines\n";
    await withTempFile("notes.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "notes.txt" }, execFor(cwd));

      await expect(
        edit.execute(
          { file: "notes.txt", edits: [{ anchor_from: hashes[0]!, text: "x", expand: "item" }] },
          execFor(cwd),
        ),
      ).rejects.toMatchObject({ code: "E_EXPAND_UNAVAILABLE" });
      // SAFETY: the refusal wrote nothing.
      expect(await textOf(path)).toBe(original);
    });
  });

  it("applies indent: auto to an expanded replacement", async () => {
    const original = [
      "class Box {",
      "  read(): number {",
      "    return this.value;",
      "  }",
      "}",
      "",
    ].join("\n");
    await withTempFile("sample.ts", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.ts" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[1]!,
              text: "read(): number {\n  return 2;\n}",
              expand: "item",
              indent: "auto",
            },
          ],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe(
        ["class Box {", "  read(): number {", "    return 2;", "  }", "}", ""].join("\n"),
      );
    });
  });
});
