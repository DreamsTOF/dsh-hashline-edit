/**
 * Preview pins for the range-edit use case.
 *
 * `createEditTool().preview` is the no-persist seam behind a diff pane: it must
 * return the projected diff, say so when nothing would change, and carry the
 * typed refusal when the anchors cannot resolve — without writing the file.
 *
 * @module dsh-hashline-edit/test/tools/edit.preview
 */
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { createEditTool } from "../../src/edit-tool.js";
import { lineHashes } from "../../src/hashline/hash-identity.js";
import { setupIntegrationTest, withTempDir, withTempFile } from "../support/fixtures.js";

describe("edit preview", () => {
  it("projects the diff without writing the file", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", path);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const result = await createEditTool().preview(
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" }],
        },
        cwd,
        ctx,
      );

      expect("diff" in result).toBe(true);
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\n");
    });
  });

  it("reports a no-op preview as an error", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", path);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);

      const result = await createEditTool().preview(
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "aaa" }],
        },
        cwd,
        ctx,
      );

      expect("error" in result).toBe(true);
      if ("error" in result) expect(result.error).toContain("No changes made");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\n");
    });
  });

  it("returns the engine refusal when the target is missing", async () => {
    await withTempDir("edit-preview-missing-", async (cwd) => {
      const { ctx } = setupIntegrationTest(cwd);
      const result = await createEditTool().preview(
        { file: "missing.ts", edits: [{ anchor_from: "AAA", anchor_to: "AAA", text: "x" }] },
        cwd,
        ctx,
      );
      expect("error" in result).toBe(true);
    });
  });
});
