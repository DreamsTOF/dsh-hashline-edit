/**
 * End-to-end pins for the pure insertion slots (ADR-0025).
 *
 * `after`/`before` carry only the NEW lines; the anchor line is never restated, so these pins
 * assert both the inserted content AND byte-identical preservation of the anchor line — the
 * failure this payload exists to make unrepresentable.
 *
 * @module dsh-hashline-edit/test/integration/insertion-slots
 */
import { readFile } from "fs/promises";
import { join } from "path";
import { describe, expect, it } from "vitest";

import { lineHashes } from "../../src/hashline/hash-identity.js";
import { setupIntegrationTest, useTestHome, withTempFile } from "../support/fixtures";

useTestHome();

const BODY = "fn main() {\n    let x = 1;\n    let y = 2;\n}\n";

async function edit(file: string, base: string, args: Record<string, unknown>) {
  let result = "";
  await withTempFile(file, base, async ({ cwd, path }) => {
    const { ctx, readTool, editTool } = setupIntegrationTest(cwd);
    const hashes = await lineHashes(base, join(cwd, file));
    await readTool.execute("r1", { file }, undefined, undefined, ctx);
    type Row = { line: number } & Record<string, unknown>;
    const items = (args.items as Row[]).map(({ line, ...rest }) => ({
      ...rest,
      // WHY: the `line` in each fixture row is 1-based, like every model-facing anchor.
      anchor_from: hashes[line - 1]!,
    }));
    await editTool.execute("e1", { file, edits: items }, undefined, undefined, ctx);
    result = await readFile(path, "utf-8");
  });
  return result;
}

describe("edit — pure insertion never rewrites the anchor line", () => {
  it("inserts a line below without restating the anchor row", async () => {
    const out = await edit("a.rs", BODY, { items: [{ line: 2, after: "    // note" }] });
    expect(out).toBe("fn main() {\n    let x = 1;\n    // note\n    let y = 2;\n}\n");
  });

  it("inserts a line above without restating the anchor row", async () => {
    const out = await edit("a.rs", BODY, { items: [{ line: 2, before: "    let z = 0;" }] });
    expect(out).toBe("fn main() {\n    let z = 0;\n    let x = 1;\n    let y = 2;\n}\n");
  });

  it("inserts multiple lines in one slot", async () => {
    const out = await edit("a.rs", BODY, {
      items: [{ line: 3, after: "    let a = 3;\n    let b = 4;" }],
    });
    expect(out).toBe(
      "fn main() {\n    let x = 1;\n    let y = 2;\n    let a = 3;\n    let b = 4;\n}\n",
    );
  });

  it("keeps the anchor line byte-identical even when the insert is indented oddly", async () => {
    const out = await edit("a.rs", BODY, { items: [{ line: 2, after: "no-indent" }] });
    // The anchor row survives verbatim; only the new line is added.
    expect(out.split("\n")[1]).toBe("    let x = 1;");
    expect(out).toContain("no-indent");
  });

  it("applies an insertion and a separate rewrite in one call", async () => {
    const out = await edit("a.rs", BODY, {
      items: [
        { line: 2, after: "    // added" },
        { line: 3, text: "    let y = 20;" },
      ],
    });
    expect(out).toBe("fn main() {\n    let x = 1;\n    // added\n    let y = 20;\n}\n");
  });
});
