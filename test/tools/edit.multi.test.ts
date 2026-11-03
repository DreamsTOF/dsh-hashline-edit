import { describe, expect, it } from "vitest";
import { Compile } from "typebox/compile";
import { readFile, writeFile } from "fs/promises";
import { lineHashes } from "../../src/hashline/hash-identity.js";
import { join } from "path";
import { editToolSchema } from "../../src/edit";
import { createEditTool } from "../../src/edit-tool.js";
import { prepareEditArguments } from "../../src/edit-normalize";
import {
  withTempDir,
  withTempFile,
  setupIntegrationTest,
  getText,
  extractHash,
} from "../support/fixtures";

/** The atomicity trailer every item rejection of a multi-item call must carry (spec §3.2.3). */
const ATOMICITY_TRAILER =
  "The whole edit call was rejected and NOTHING was written — the file is unchanged and earlier items in the call were NOT applied.";

async function doRead(ctx: any, readTool: any, path: string) {
  await readTool.execute("r1", { file: path }, undefined, undefined, ctx);
}

describe("edit multi-item tool", () => {
  it("applies disjoint same-file ranges in order", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\neee\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\nddd\neee\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
            { anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "CCC" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited 1 file(s)");
      expect(getText(result)).toContain("2 of 2 edit(s) applied");
      expect(await readFile(path, "utf-8")).toBe("AAA\nbbb\nCCC\nddd\neee\n");
      expect(result.details.diff).toContain("│AAA");
      expect(result.details.diff).toContain("│CCC");
    });
  });

  it("matches single-edit behavior for a one-item payload", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited 1 file(s)");
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
      expect(result.details.diff).toContain("│BBB");
    });
  });

  it("rejects the whole call with nothing written when one item has a stale anchor", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", path);
      await doRead(ctx, readTool, "sample.ts");

      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
              { anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "two" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      // The failing item keeps its OWN code — the retired lease is what the model must fix — plus the
      // atomicity trailer; `[E_BATCH_ABORT]` is reserved for overlapping/nested spans.
      expect(rejection.message).toContain("[E_TARGET_LOST]");
      expect(rejection.message).toContain("edit[1] (sample.ts) failed");
      expect(rejection.message).not.toContain("[E_BATCH_ABORT]");
      expect(rejection.message).toContain(ATOMICITY_TRAILER);

      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\n");
    });
  });

  it("serves a fresh read when an item's boundary anchor went stale", async () => {
    await withTempFile("sample.ts", "alpha\nbeta\ngamma\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("alpha\nbeta\ngamma\n", path);
      await doRead(ctx, readTool, "sample.ts");

      await writeFile(path, "alpha\nBETA\ngamma\n", "utf-8");

      const err = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
              { anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "BETA\ngamma" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_UNVERIFIED_RANGE]");
      expect(err.message).toContain("edit[1] (sample.ts) failed");
      expect(err.message).not.toContain("[E_BATCH_ABORT]");
      expect(err.message).toContain(ATOMICITY_TRAILER);
      expect(err.message).toContain("Current range (fresh read):");

      const servedBeta = err.message.split("\n").find((l) => /^[A-Za-z0-9]{4}│BETA$/.test(l));
      expect(servedBeta).toBeDefined();
      expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\n");

      const servedHash = extractHash(servedBeta!);
      const followUp = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ anchor_from: servedHash, anchor_to: servedHash, text: "beta" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("alpha\nbeta\ngamma\n");
    });
  });

  it("rejects overlapping items with nothing written", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
              { anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "XX" },
            ],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/\[E_BATCH_ABORT\] Overlapping spans in sample\.ts/);

      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("reports a noop item without failing the call", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
            { anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "ccc" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("1 of 2 edit(s) applied (1 noop)");
      expect(getText(result)).toContain("was a noop");
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
      expect(result.details.metrics.classification).toBe("applied");
    });
  });

  it("reports no changes for an all-noop call", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "bbb" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("No changes made");
      expect(result.details.metrics.classification).toBe("noop");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("edits two files in one call and reports one unified response", async () => {
    await withTempDir("edit-multifile-", async (dir) => {
      const first = join(dir, "a.txt");
      const second = join(dir, "b.txt");
      await writeFile(first, "alpha\nbeta\n", "utf-8");
      await writeFile(second, "gamma\ndelta\n", "utf-8");
      const { ctx, readTool, editTool } = setupIntegrationTest(dir);
      const aHashes = await lineHashes("alpha\nbeta\n", first);
      const bHashes = await lineHashes("gamma\ndelta\n", second);
      await doRead(ctx, readTool, "a.txt");
      await readTool.execute("r2", { file: "b.txt" }, undefined, undefined, ctx);

      const result = await editTool.execute(
        "e1",
        {
          file: "a.txt",
          edits: [
            { anchor_from: aHashes[1]!, anchor_to: aHashes[1]!, text: "BETA" },
            { file: "b.txt", anchor_from: bHashes[0]!, anchor_to: bHashes[0]!, text: "GAMMA" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );

      expect(getText(result)).toContain("Successfully edited 2 file(s)");
      expect(getText(result)).toContain("2 of 2 edit(s) applied");
      expect(await readFile(first, "utf-8")).toBe("alpha\nBETA\n");
      expect(await readFile(second, "utf-8")).toBe("GAMMA\ndelta\n");
      // ONE response whose sections cover BOTH files.
      expect(result.details.diff).toContain("--- a.txt ---");
      expect(result.details.diff).toContain("--- b.txt ---");
      expect(result.details.servedByPath?.map((entry: { path: string }) => entry.path)).toEqual([
        "a.txt",
        "b.txt",
      ]);
    });
  });

  it("previews every file a multi-file call would rewrite", async () => {
    await withTempDir("edit-multifile-preview-", async (dir) => {
      const first = join(dir, "a.txt");
      const second = join(dir, "b.txt");
      await writeFile(first, "alpha\nbeta\n", "utf-8");
      await writeFile(second, "gamma\ndelta\n", "utf-8");
      const { ctx, readTool } = setupIntegrationTest(dir);
      const aHashes = await lineHashes("alpha\nbeta\n", first);
      const bHashes = await lineHashes("gamma\ndelta\n", second);
      await doRead(ctx, readTool, "a.txt");
      await readTool.execute("r2", { file: "b.txt" }, undefined, undefined, ctx);

      const tool = createEditTool();
      const preview = await tool.preview(
        {
          file: "b.txt",
          edits: [
            // WHY: the primary file's item is a noop and the OTHER file changes — the call is still a
            // WHY: change, so the preview shows it instead of "no changes made".
            { anchor_from: bHashes[1]!, anchor_to: bHashes[1]!, text: "delta" },
            { file: "a.txt", anchor_from: aHashes[0]!, anchor_to: aHashes[0]!, text: "ALPHA" },
          ],
        },
        dir,
        ctx,
      );
      expect("diff" in preview).toBe(true);
      if ("diff" in preview) {
        expect(preview.diff).toContain("--- a.txt ---");
        expect(preview.diff).toContain("ALPHA");
      }
      // A preview writes nothing.
      expect(await readFile(first, "utf-8")).toBe("alpha\nbeta\n");
      expect(await readFile(second, "utf-8")).toBe("gamma\ndelta\n");
    });
  });

  it("writes NOTHING when one file's anchor no longer resolves", async () => {
    await withTempDir("edit-multifile-stale-", async (dir) => {
      const first = join(dir, "a.txt");
      const second = join(dir, "b.txt");
      await writeFile(first, "alpha\nbeta\n", "utf-8");
      await writeFile(second, "gamma\ndelta\nepsilon\n", "utf-8");
      const { ctx, readTool, editTool } = setupIntegrationTest(dir);
      const aHashes = await lineHashes("alpha\nbeta\n", first);
      const bHashes = await lineHashes("gamma\ndelta\nepsilon\n", second);
      await doRead(ctx, readTool, "a.txt");
      await readTool.execute("r2", { file: "b.txt" }, undefined, undefined, ctx);
      // b.txt moves under the served anchors; a.txt stays valid.
      await writeFile(second, "gamma\ndelta\nEPSILON\n", "utf-8");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "a.txt",
            edits: [
              { anchor_from: aHashes[1]!, anchor_to: aHashes[1]!, text: "BETA" },
              { file: "b.txt", anchor_from: bHashes[0]!, anchor_to: bHashes[0]!, text: "GAMMA" },
              { file: "b.txt", anchor_from: bHashes[2]!, anchor_to: bHashes[2]!, text: "EPSILON" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("[E_TARGET_LOST]");
      // WHY: the item number is the CALLER's (the third item), not the per-file plan's second.
      expect(rejection.message).toContain("edit[2] (b.txt) failed");
      expect(rejection.message).toContain(ATOMICITY_TRAILER);
      expect(await readFile(first, "utf-8")).toBe("alpha\nbeta\n");
      expect(await readFile(second, "utf-8")).toBe("gamma\ndelta\nEPSILON\n");
    });
  });

  it("restores every file of a multi-file call through one undo", async () => {
    await withTempDir("edit-multifile-undo-", async (dir) => {
      const first = join(dir, "a.txt");
      const second = join(dir, "b.txt");
      await writeFile(first, "alpha\nbeta\n", "utf-8");
      await writeFile(second, "gamma\ndelta\n", "utf-8");
      const { ctx, readTool, editTool, getTool } = setupIntegrationTest(dir);
      const undoTool = getTool("undo_last_edit");
      const aHashes = await lineHashes("alpha\nbeta\n", first);
      const bHashes = await lineHashes("gamma\ndelta\n", second);
      await doRead(ctx, readTool, "a.txt");
      await readTool.execute("r2", { file: "b.txt" }, undefined, undefined, ctx);

      await editTool.execute(
        "e1",
        {
          file: "a.txt",
          edits: [
            { anchor_from: aHashes[0]!, anchor_to: aHashes[0]!, text: "ALPHA" },
            { file: "b.txt", anchor_from: bHashes[0]!, anchor_to: bHashes[0]!, text: "GAMMA" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(await readFile(first, "utf-8")).toBe("ALPHA\nbeta\n");
      expect(await readFile(second, "utf-8")).toBe("GAMMA\ndelta\n");

      // ONE undo reverts BOTH files: the undo rows carry the transaction's correlation.
      const undone = await undoTool.execute("u1", { path: "a.txt" }, undefined, undefined, ctx);
      expect(undone.isError).toBeFalsy();
      expect(await readFile(first, "utf-8")).toBe("alpha\nbeta\n");
      expect(await readFile(second, "utf-8")).toBe("gamma\ndelta\n");
    });
  });

  it("treats an item file repeating the call's file as the single-file case", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [
            { file: "sample.ts", anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
          ],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited 1 file(s)");
      expect(await readFile(path, "utf-8")).toBe("AAA\nbbb\n");
    });
  });

  it("rejects malformed envelopes with [E_BAD_PAYLOAD] without touching files", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const validator = Compile(editToolSchema);
      expect(
        validator.Check({
          file: "sample.ts",
          edits: [
            {
              anchor_from: hashes[0]!,
              anchor_to: hashes[0]!,
              text: "AAA",
            },
          ],
        }),
      ).toBe(true);
      expect(
        validator.Check({
          file: "sample.ts",
          edits: [
            {
              // WHY: the illegal-key exemplar is `op` (the wire has no verbs, ADR-0007 line 26);
              // WHY: `file` is a legal item slot now, so it cannot play that role any more.
              op: "insert",
              anchor_from: hashes[0]!,
              anchor_to: hashes[0]!,
              text: "AAA",
            },
          ],
        }),
      ).toBe(false);

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              {
                op: "insert",
                anchor_from: hashes[0]!,
                anchor_to: hashes[0]!,
                text: "AAA",
              },
            ],
          } as any,
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);
      await expect(
        editTool.execute("e1", { file: "sample.ts", edits: [] }, undefined, undefined, ctx),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);

      await expect(editTool.execute("e1", "nope", undefined, undefined, ctx)).rejects.toThrow(
        /E_BAD_PAYLOAD/,
      );

      await expect(
        editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [[hashes[0]!, hashes[0]!]],
          },
          undefined,
          undefined,
          ctx,
        ),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);

      const validItem = [hashes[0]!, hashes[0]!, "AAA"];
      const tooMany = Array.from({ length: 33 }, () => validItem);
      await expect(
        editTool.execute("e1", { file: "sample.ts", edits: tooMany }, undefined, undefined, ctx),
      ).rejects.toThrow(/E_BAD_PAYLOAD/);

      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("edits with an explicit file and carries no inference warning", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");
      expect(
        result.details.warnings?.some((w: string) => w.includes('missing "file" resolved to')) ??
          false,
      ).toBe(false);
      expect(await readFile(path, "utf-8")).toBe("AAA\nbbb\n");
    });
  });

  it("applies item autocorrections (reversed range swap) like single edit", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const result = await editTool.execute(
        "e1",
        {
          file: "sample.ts",
          edits: [{ anchor_from: hashes[2]!, anchor_to: hashes[0]!, text: "XX" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(result)).toContain("Successfully edited");
      expect(result.details.warnings?.some((w: string) => w.includes("[W_REVERSED_ANCHORS]"))).toBe(
        true,
      );
      expect(await readFile(path, "utf-8")).toBe("XX\n");
    });
  });

  it("reports drift outside the edited range on a successful call", async () => {
    await withTempFile(
      "sample.ts",
      "alpha\nbeta\ngamma\ndelta\nepsilon\n",
      async ({ cwd, path }) => {
        const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
        const hashes = await lineHashes("alpha\nbeta\ngamma\ndelta\nepsilon\n", path);
        await doRead(ctx, readTool, "sample.ts");

        await writeFile(path, "alpha\nbeta\ngamma\ndelta\nEPSILON\n", "utf-8");

        const result = await editTool.execute(
          "e1",
          {
            file: "sample.ts",
            edits: [{ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BETA" }],
          },
          undefined,
          undefined,
          ctx,
        );
        expect(getText(result)).toContain("Successfully edited");
        expect(result.details.driftNotice).toContain("drift:");
        expect(result.details.driftNotice).toContain("EPSILON");
        expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\ndelta\nEPSILON\n");
      },
    );
  });

  it("applies the noop-loop guard to repeated all-noop calls", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const payload = {
        file: "sample.ts",
        edits: [{ anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "bbb" }],
      };

      const first = await editTool.execute("e1", payload, undefined, undefined, ctx);
      expect(first.details.metrics.classification).toBe("noop");
      expect(getText(first)).not.toContain("[E_NOOP_LOOP]");

      const second = await editTool.execute("e2", payload, undefined, undefined, ctx);
      expect(getText(second)).toContain("[W_NOOP]");

      await expect(editTool.execute("e3", payload, undefined, undefined, ctx)).rejects.toThrow(
        /\[E_NOOP_LOOP\]/,
      );
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("serves the failing item's current range as usable anchors after a rejection", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const err = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "BBB" },
              { anchor_from: hashes[1]!, anchor_to: hashes[1]!, text: "XX" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("[E_BATCH_ABORT]");

      const servedRow = err.message.split("\n").find((l) => l.includes(`│${"bbb"}`))!;
      const servedHash = extractHash(servedRow);

      const followUp = await editTool.execute(
        "e2",
        {
          file: "sample.ts",
          edits: [{ anchor_from: servedHash, anchor_to: servedHash, text: "BBB" }],
        },
        undefined,
        undefined,
        ctx,
      );
      expect(getText(followUp)).toContain("Successfully edited");
      expect(await readFile(path, "utf-8")).toBe("aaa\nBBB\nccc\n");
    });
  });
});
describe("edit multi-item batch error aggregation", () => {
  it("reports every failing span together instead of failing fast on the first", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\nddd\neee\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\nddd\neee\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
              { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "xx" },
              { anchor_from: hashes[2]!, anchor_to: hashes[2]!, text: "CCC" },
              { anchor_from: "QQQQ", anchor_to: "QQQQ", text: "yy" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      // Both invalid items are named in ONE rejection — no fix-one-resubmit-and-fail-again turn.
      expect(rejection.message).toContain("- edit[1]: ");
      expect(rejection.message).toContain("- edit[3]: ");
      expect(rejection.message).toContain("[E_UNKNOWN_ANCHOR]");
      expect(rejection.message).not.toContain("- edit[0]: ");
      expect(rejection.message).not.toContain("- edit[2]: ");
      expect(rejection.message).toContain(ATOMICITY_TRAILER);
      // Uniform code is preserved on the envelope so the failure keeps its typed route.
      expect((rejection as { code?: unknown }).code).toBe("E_UNKNOWN_ANCHOR");
      // Atomicity: zero bytes written.
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\nddd\neee\n");
    });
  });

  it("keeps the single-failure envelope unchanged when only one item fails", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
              { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "xx" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("edit[1] (sample.ts) failed");
      expect(rejection.message).toContain(ATOMICITY_TRAILER);
      // Exactly one failing item — no aggregation separator for a second item.
      expect((rejection.message.match(/\(sample\.ts\) failed/g) ?? []).length).toBe(1);
      expect(rejection.message).not.toContain("; edit[");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("aggregates multiple malformed anchors with each code inline", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "AAA" },
              { anchor_from: "!!", anchor_to: "!!", text: "xx" },
              { anchor_from: "##", anchor_to: "##", text: "yy" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("- edit[1]: ");
      expect(rejection.message).toContain("- edit[2]: ");
      expect((rejection.message.match(/\[E_MALFORMED_ANCHOR\]/g) ?? []).length).toBe(2);
      expect(rejection.message).toContain(ATOMICITY_TRAILER);
      expect((rejection as { code?: unknown }).code).toBe("E_MALFORMED_ANCHOR");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });

  it("pins mixed error codes: first item's domain code, suppressed details, unioned serve rows", async () => {
    await withTempFile(
      "sample.ts",
      "alpha\nbeta\ngamma\ndelta\nepsilon\n",
      async ({ cwd, path }) => {
        const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
        const hashes = await lineHashes("alpha\nbeta\ngamma\ndelta\nepsilon\n", path);
        await doRead(ctx, readTool, "sample.ts");

        await writeFile(path, "alpha\nBETA\ngamma\ndelta\nepsilon\n", "utf-8");

        const rejection = (await editTool
          .execute(
            "e1",
            {
              file: "sample.ts",
              edits: [
                { anchor_from: hashes[0]!, anchor_to: hashes[0]!, text: "ALPHA" },
                { anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "BETA\ngamma" },
                { anchor_from: "ZZZZ", anchor_to: "ZZZZ", text: "xx" },
              ],
            },
            undefined,
            undefined,
            ctx,
          )
          .catch((error: unknown) => error)) as Error & {
          code?: unknown;
          details?: unknown;
          servedRows?: { position: number; hash: string }[];
          servedBlock?: unknown;
        };

        expect(rejection.message).toContain("- edit[1]: ");
        expect(rejection.message).toContain("- edit[2]: ");
        expect(rejection.message).toContain(ATOMICITY_TRAILER);
        // First failure's code routes the envelope; every item keeps its own code inline.
        expect(rejection.code).toBe("E_UNVERIFIED_RANGE");
        expect(rejection.message).toContain("[E_UNVERIFIED_RANGE]");
        expect(rejection.message).toContain("[E_UNKNOWN_ANCHOR]");
        // Disagreeing diagnoses suppress details — neither item's cause is promoted to the envelope.
        expect(rejection.details).toBeUndefined();
        // The stale range's retry rows survive aggregation (union, in item order).
        expect(Array.isArray(rejection.servedRows) && rejection.servedRows.length > 0).toBe(true);
        expect(typeof rejection.servedBlock === "string" && rejection.servedBlock.length > 0).toBe(
          true,
        );
        expect(await readFile(path, "utf-8")).toBe("alpha\nBETA\ngamma\ndelta\nepsilon\n");
      },
    );
  });

  it("names both conflicting ranges when spans overlap", async () => {
    await withTempFile("sample.ts", "aaa\nbbb\nccc\n", async ({ cwd, path }) => {
      const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
      const hashes = await lineHashes("aaa\nbbb\nccc\n", path);
      await doRead(ctx, readTool, "sample.ts");

      const rejection = (await editTool
        .execute(
          "e1",
          {
            file: "sample.ts",
            edits: [
              { anchor_from: hashes[0]!, anchor_to: hashes[1]!, text: "X" },
              { anchor_from: hashes[1]!, anchor_to: hashes[2]!, text: "Y" },
            ],
          },
          undefined,
          undefined,
          ctx,
        )
        .catch((error: unknown) => error)) as Error;

      expect(rejection.message).toContain("[E_BATCH_ABORT]");
      expect(rejection.message).toContain("edit[0]");
      expect(rejection.message).toContain("edit[1]");
      // Both conflicting intervals are shown so the caller sees the overlap.
      expect(rejection.message).toContain("lines 1-2");
      expect(rejection.message).toContain("lines 2-3");
      expect(await readFile(path, "utf-8")).toBe("aaa\nbbb\nccc\n");
    });
  });
});
describe("prepareEditArguments normalization", () => {
  it("keeps the canonical object-root payload unchanged", () => {
    const args = {
      file: "a.ts",
      edits: [{ anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
    };
    expect(prepareEditArguments(args)).toEqual(args);
  });

  it("accepts an item-level file and still gates the item key set", () => {
    const validator = Compile(editToolSchema);
    const twoFiles = {
      file: "a.ts",
      edits: [{ file: "b.ts", anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
    };
    expect(validator.Check(twoFiles)).toBe(true);
    expect(prepareEditArguments(twoFiles)).toEqual(twoFiles);

    // An explicit null reads as absent (the ticket-67 folding rule), so the item falls back to the
    // call's own `file` and the folded item carries no `file` key at all.
    const explicitNull = {
      file: "a.ts",
      edits: [{ file: null, anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
    };
    expect(validator.Check(explicitNull)).toBe(true);
    expect(prepareEditArguments(explicitNull)).toEqual({
      file: "a.ts",
      edits: [{ anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
    });

    // The key-set gate is EQUALITY, not superset: `file` is a legal slot, an unknown key is not, and
    // an empty item file is refused at its own field.
    expect(() =>
      prepareEditArguments({
        file: "a.ts",
        edits: [{ op: "x", anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
      }),
    ).toThrow(/\[E_BAD_PAYLOAD\]/);
    expect(() =>
      prepareEditArguments({
        file: "a.ts",
        edits: [{ file: "", anchor_from: "AAA", anchor_to: "BBB", text: "x" }],
      }),
    ).toThrow(/\[E_BAD_PAYLOAD\]/);
  });

  it("rejects a null file fail-closed", () => {
    expect(() =>
      prepareEditArguments({
        file: null,
        edits: [
          { anchor_from: "AAA", anchor_to: "BBB", text: "x" },
          { anchor_from: "CCC", anchor_to: "DDD", text: "" },
        ],
      }),
    ).toThrow(/\[E_BAD_PAYLOAD\]/);
  });

  it("rejects malformed shapes with an actionable E_BAD_PAYLOAD hint", () => {
    for (const args of [
      undefined,
      {},
      "a.ts",
      { file: "a.ts" },
      { file: "a.ts", edits: [] },
      { file: "a.ts", edits: "nope" },
      { file: "a.ts", edits: [["AAA"]] },
      { edit: ["a.ts", ["AAA", "BBB"], "x"] },
      ["a.ts", ["AAA", "BBB"], "x"],
    ]) {
      expect(() => prepareEditArguments(args)).toThrow(/\[E_BAD_PAYLOAD\]/);
      expect(() => prepareEditArguments(args)).toThrow(
        /canonical payload|it is exactly \{ file|an item is exactly/,
      );
    }
  });
});
