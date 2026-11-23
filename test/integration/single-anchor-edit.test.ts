/**
 * End-to-end pins for an item that names only `anchor_from` (ADR-0024).
 *
 * The wire may omit `anchor_to`; the target is then the single line the anchor names. These
 * pins exercise the whole path — admission, lease resolution, splice and the file on disk — so
 * the single-anchor form is proven to be the SAME edit as the closed pair it replaces, not just
 * an admission relaxation.
 *
 * @module dsh-hashline-edit/test/integration/single-anchor-edit
 */
import { readFile } from "fs/promises";
import { join } from "path";
import { describe, expect, it } from "vitest";

import { lineHashes } from "../../src/hashline/hash-identity.js";
import { setupIntegrationTest, useTestHome, withTempFile } from "../support/fixtures";

useTestHome();

describe("edit — a single anchor is a single-line target", () => {
  it("replaces exactly the line anchor_from names", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      await editTool.execute(
        "e1",
        { file: "sample.ts", edits: [{ anchor_from: hashes[1]!, text: "BBB" }] },
        undefined,
        undefined,
        ctx,
      );

      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
    });
  });

  it("produces the same file as the closed anchor_from === anchor_to pair", async () => {
    const run = async (item: Record<string, unknown>): Promise<string> => {
      let content = "";
      await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
        const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
        const hashes = await lineHashes("aaa\nbbb\nccc\n", join(cwd, "sample.ts"));
        await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
        await editTool.execute(
          "e1",
          { file: "sample.ts", edits: [{ ...item, anchor_from: hashes[1]!, text: "BBB" }] },
          undefined,
          undefined,
          ctx,
        );
        content = await readFile(path, "utf-8");
      });
      return content;
    };

    expect(await run({ anchor_to: null })).toBe(await run({}));
  });

  it("still edits the whole span when anchor_to is present", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\nddd\n", join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "MID" }],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(await readFile(path, "utf-8")).toBe("aaa\nMID\nddd\n");
    });
  });

  it('inserts before the single line with at: "before" and no repeated anchor', async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", join(cwd, "sample.ts"));
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      await editTool.execute(
        "e1",
        { file: "sample.ts", edits: [{ anchor_from: hashes[1]!, at: "before", text: "ins" }] },
        undefined,
        undefined,
        ctx,
      );

      expect(await readFile(path, "utf-8")).toBe("aaa\nins\nbbb\n");
    });
  });
});
