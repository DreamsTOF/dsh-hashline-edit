/**
 * End-to-end pins for `indent: "auto"` (ADR-0030).
 *
 * The edit tool writes the payload at the depth the anchor line sits at, reports what it applied in
 * the warnings channel, and refuses `indent` where it cannot mean anything (a copied served span).
 * Every case drives the real dsh `edit` tool over a real file so the bytes on disk are the evidence.
 */
import { readFile } from "node:fs/promises";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { beforeAll, describe, expect, it } from "vitest";
import type { SandboxController, ToolDependencies } from "../contracts.js";
import { createLocalFileIO } from "../fs.js";
import { initHasher, lineHashes } from "../../src/hashline/hash-identity.js";
import { withTempFile } from "../../test/support/fixtures.js";
import { buildEditTool } from "./edit.js";
import { buildReadTool } from "./read.js";

const sandbox: SandboxController = {
  escalationModes: [],
  schemaFields: () => ({
    sandbox_permissions: { type: "string" },
    justification: { type: "string" },
  }),
  resolve: async () => ({ kind: "unconfined" }),
  mapError: (error) => error,
};

function execFor(cwd: string): ToolRunContext {
  const agent = {
    id: "indent-test-session",
    session: { header: { cwd } },
    ctx: { get: (name: string) => (name === "workingDirectory" ? { get: () => cwd } : undefined) },
  };
  return {
    callId: "call-indent",
    rootCallId: "call-indent",
    name: "edit",
    arguments: {},
    signal: new AbortController().signal,
    agent,
    token: Symbol("indent"),
    deferContext: () => {},
    concludeTurn: () => {},
  } as unknown as ToolRunContext;
}

function buildTools(): {
  read: ReturnType<typeof buildReadTool>;
  edit: ReturnType<typeof buildEditTool>;
} {
  const deps: ToolDependencies = { io: createLocalFileIO(), sandbox };
  return { read: buildReadTool(deps), edit: buildEditTool(deps) };
}

async function textOf(path: string): Promise<string> {
  return readFile(path, "utf-8");
}

beforeAll(async () => {
  await initHasher();
});

describe("edit indent: auto", () => {
  it("indents a flush-left multi-line replacement under a nested anchor", async () => {
    const original = "head\n    nested\n    tail\n";
    await withTempFile("sample.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.txt" }, execFor(cwd));
      const result = (await edit.execute(
        {
          file: "sample.txt",
          edits: [{ anchor_from: hashes[1]!, text: "first\nsecond", indent: "auto" }],
        },
        execFor(cwd),
      )) as { content: Array<{ text: string }> };

      expect(await textOf(path)).toBe("head\n    first\n    second\n    tail\n");
      const text = result.content[0]!.text;
      expect(text).toContain('"indent": "auto" re-indented 2 line(s)');
      expect(text).toContain("4 spaces");
    });
  });

  it("strips only the payload's shared prefix when the snippet is uniformly indented", async () => {
    const original = "  anchor\n";
    await withTempFile("sample.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.txt" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.txt",
          edits: [{ anchor_from: hashes[0]!, text: "      alpha\n        beta", indent: "auto" }],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe("  alpha\n    beta\n");
    });
  });

  it("preserves tabs literally rather than converting them", async () => {
    const original = "\t\tfoo\n";
    await withTempFile("sample.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.txt" }, execFor(cwd));
      await edit.execute(
        { file: "sample.txt", edits: [{ anchor_from: hashes[0]!, text: "a\nb", indent: "auto" }] },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe("\t\ta\n\t\tb\n");
    });
  });

  it("leaves blank payload lines untouched", async () => {
    const original = "  a\n";
    await withTempFile("sample.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.txt" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.txt",
          edits: [{ anchor_from: hashes[0]!, text: "l1\n\nl2", indent: "auto" }],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe("  l1\n\n  l2\n");
    });
  });

  it("indents a single-line payload as one line", async () => {
    const original = "  anchor\n";
    await withTempFile("sample.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.txt" }, execFor(cwd));
      await edit.execute(
        {
          file: "sample.txt",
          edits: [{ anchor_from: hashes[0]!, text: "- item", indent: "auto" }],
        },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe("  - item\n");
    });
  });

  it("writes the payload verbatim when indent is absent (as-is default)", async () => {
    const original = "    anchor\n";
    await withTempFile("sample.txt", original, async ({ cwd, path }) => {
      const { read, edit } = buildTools();
      const hashes = await lineHashes(original, path);
      await read.execute({ path: "sample.txt" }, execFor(cwd));
      await edit.execute(
        { file: "sample.txt", edits: [{ anchor_from: hashes[0]!, text: "flush\nleft" }] },
        execFor(cwd),
      );

      expect(await textOf(path)).toBe("flush\nleft\n");
    });
  });

  it("refuses indent on a text_ref payload", async () => {
    const { edit } = buildTools();
    await expect(
      edit.execute(
        {
          file: "a.ts",
          edits: [
            {
              anchor_from: "A".repeat(4),
              text_ref: {
                anchor_from: "A".repeat(4),
                anchor_to: "B".repeat(4),
                mode: "copy",
              },
              indent: "auto",
            },
          ],
        },
        execFor(process.cwd()),
      ),
    ).rejects.toMatchObject({ code: "E_BAD_PAYLOAD" });
  });
});
