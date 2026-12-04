import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getText, setupIntegrationTest, withTempFile } from "../support/fixtures";

describe("edit string replacement (native str_replace style)", () => {
  it("replaces a unique substring inside a line (character-level)", async () => {
    await withTempFile("s.ts", "alpha\nbeta gamma\n", async ({ cwd, path }) => {
      const { ctx, editTool } = setupIntegrationTest(cwd);
      const res = await editTool.execute(
        "e1",
        { file: "s.ts", edits: [{ old_string: "beta", new_string: "BETA" }] },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(res as { content: Array<{ text?: string }> })).toContain(
        "Successfully edited",
      );
      expect(readFileSync(path, "utf-8")).toBe("alpha\nBETA gamma\n");
    });
  });

  it("deletes the matched text with an empty new_string", async () => {
    await withTempFile("s.ts", "alpha\nbeta gamma\n", async ({ cwd, path }) => {
      const { ctx, editTool } = setupIntegrationTest(cwd);
      await editTool.execute(
        "e1",
        { file: "s.ts", edits: [{ old_string: "beta ", new_string: "" }] },
        undefined,
        undefined,
        ctx,
      );
      expect(readFileSync(path, "utf-8")).toBe("alpha\ngamma\n");
    });
  });

  it("replaces a multi-line old_string", async () => {
    await withTempFile("s.ts", "a\nb\nc\n", async ({ cwd, path }) => {
      const { ctx, editTool } = setupIntegrationTest(cwd);
      await editTool.execute(
        "e1",
        { file: "s.ts", edits: [{ old_string: "b\nc", new_string: "B\nC" }] },
        undefined,
        undefined,
        ctx,
      );
      expect(readFileSync(path, "utf-8")).toBe("a\nB\nC\n");
    });
  });

  it("treats old_string === new_string as a no-op that writes nothing", async () => {
    await withTempFile("s.ts", "a\nb\n", async ({ cwd, path }) => {
      const { ctx, editTool } = setupIntegrationTest(cwd);
      await editTool.execute(
        "e1",
        { file: "s.ts", edits: [{ old_string: "b", new_string: "b" }] },
        undefined,
        undefined,
        ctx,
      );
      expect(readFileSync(path, "utf-8")).toBe("a\nb\n");
    });
  });

  it("refuses an ambiguous match (E_UNIQUE_MATCH), writing nothing", async () => {
    await withTempFile("s.ts", "x\nx\n", async ({ cwd, path }) => {
      const { ctx, editTool } = setupIntegrationTest(cwd);
      await expect(
        editTool.execute(
          "e1",
          { file: "s.ts", edits: [{ old_string: "x", new_string: "y" }] },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_UNIQUE_MATCH/);
      expect(readFileSync(path, "utf-8")).toBe("x\nx\n");
    });
  });

  it("refuses a missing match (E_UNIQUE_MATCH), writing nothing", async () => {
    await withTempFile("s.ts", "alpha\n", async ({ cwd, path }) => {
      const { ctx, editTool } = setupIntegrationTest(cwd);
      await expect(
        editTool.execute(
          "e1",
          { file: "s.ts", edits: [{ old_string: "zzz", new_string: "y" }] },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_UNIQUE_MATCH/);
      expect(readFileSync(path, "utf-8")).toBe("alpha\n");
    });
  });

  it("mixes an anchor item with a string item in one call, applied in order", async () => {
    await withTempFile("s.ts", "one\ntwo\nthree\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const read = (await readTool.execute("r1", { file: "s.ts" }, undefined, undefined, ctx)) as {
        content: Array<{ text?: string }>;
      };
      const oneRef = getText(read)
        .split("\n")
        .find((line) => line.includes("│one"))!
        .split("│")[0]!;
      const res = await editTool.execute(
        "e1",
        {
          file: "s.ts",
          edits: [
            { anchor_from: oneRef, text: "ONE" },
            { old_string: "three", new_string: "THREE" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(res as { content: Array<{ text?: string }> })).toContain(
        "Successfully edited",
      );
      expect(readFileSync(path, "utf-8")).toBe("ONE\ntwo\nTHREE\n");
    });
  });
});
