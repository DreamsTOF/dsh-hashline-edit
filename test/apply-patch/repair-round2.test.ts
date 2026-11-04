/**
 * A9 repair-round-2 regressions: findings from the independent v4 review.
 *
 * Each block drives only public seams (createApplyPatchTool / commitPlan / plan helpers) over
 * real temp files, so a regression in the product path fails here.
 *
 * @module dsh-hashline-edit/test/apply-patch/repair-round2
 */
import { chmod, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { commitPlan } from "../../src/apply-patch/commit.js";
import { applyPlannedMutations } from "../../src/apply-patch/plan.js";
import { createApplyPatchTool } from "../../src/apply-patch/tool.js";
import type { PlannedMutation } from "../../src/apply-patch/types.js";
import { initHasher } from "../../src/hashline/hash-identity.js";

import {
  anchorRows,
  captureRefusal,
  makeApplyContext,
  makeApplyPatchTool,
  makeWorkspace,
  pathExists,
  resultText,
  serveFile,
  servedBlockFor,
} from "./acceptance-helpers.js";

const roots: string[] = [];
const junctions: string[] = [];

async function workspace(prefix: string): Promise<string> {
  const root = await makeWorkspace(prefix);
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const link of junctions.splice(0)) {
    try {
      await rm(link, { recursive: false, force: true });
    } catch {
      // best-effort cleanup of a temp junction
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

beforeAll(async () => {
  await initHasher();
});

function context(cwd: string, session = "ap4-repair-round2"): ReturnType<typeof makeApplyContext> {
  return makeApplyContext(cwd, session);
}

function patch(body: string): string {
  return "*** Begin Patch\n" + body + "\n*** End Patch";
}

function insert(startLine: number, lines: string[], patchLine = 1): PlannedMutation {
  return { kind: "insert", range: { startLine, endLine: startLine - 1 }, lines, patchLine };
}

describe("A9-01 mid-member move+edit rollback", () => {
  it("rolls the rename back when the destination rewrite throws after publication", async () => {
    const cwd = await workspace("ap4-repair-a901-");
    await writeFile(join(cwd, "old.txt"), "alpha\nbeta\n", "utf-8");
    const tool = createApplyPatchTool({
      commit: (plan, options) =>
        commitPlan(plan, {
          ...options,
          onAfterMoveRename: (to) => {
            if (to.endsWith("new.txt")) throw new Error("injected mid-member rewrite failure");
          },
        }),
    });
    const refusal = await captureRefusal(() =>
      tool.execute(
        patch("*** Update File: old.txt\n*** Move to: new.txt\n@@\n alpha\n-beta\n+BETA"),
        context(cwd),
      ),
    );
    expect(refusal.code).toBeTruthy();
    expect(refusal.message).not.toMatch(/nothing changed/i);
    expect(refusal.message).toContain("Recovery: restored [old.txt]");
    expect(await readFile(join(cwd, "old.txt"), "utf-8")).toBe("alpha\nbeta\n");
    expect(await pathExists(join(cwd, "new.txt"))).toBe(false);
  });

  it("read-only source move+edit leaves the source byte-identical (Windows file semantics)", async () => {
    if (process.platform !== "win32") return;
    const cwd = await workspace("ap4-repair-a901-ro-");
    const source = join(cwd, "old.txt");
    await writeFile(source, "alpha\nbeta\n", "utf-8");
    await chmod(source, 0o444);
    try {
      const tool = makeApplyPatchTool();
      const refusal = await captureRefusal(() =>
        tool.execute(
          patch("*** Update File: old.txt\n*** Move to: new.txt\n@@\n alpha\n-beta\n+BETA"),
          context(cwd),
        ),
      );
      expect(refusal.message).not.toMatch(/nothing changed/i);
      expect(await readFile(source, "utf-8")).toBe("alpha\nbeta\n");
      expect(await pathExists(join(cwd, "new.txt"))).toBe(false);
    } finally {
      await chmod(source, 0o666).catch(() => undefined);
    }
  });
});

describe("A9-02 symlink/junction workspace boundary", () => {
  it("rejects Add File through a junction ancestor", async () => {
    const cwd = await workspace("ap4-repair-a902-add-");
    const outside = await workspace("ap4-repair-a902-out-");
    const link = join(cwd, "linked");
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    junctions.push(link);
    const tool = makeApplyPatchTool();
    const refusal = await captureRefusal(() =>
      tool.execute(patch("*** Add File: linked/escape.txt\n+owned"), context(cwd)),
    );
    expect(refusal.code).toBe("E_PATCH_SYNTAX");
    expect(await pathExists(join(outside, "escape.txt"))).toBe(false);
  });

  it("rejects Move to through a junction ancestor", async () => {
    const cwd = await workspace("ap4-repair-a902-move-");
    const outside = await workspace("ap4-repair-a902-out-");
    await writeFile(join(cwd, "source.txt"), "alpha\nbeta\n", "utf-8");
    const link = join(cwd, "linked");
    await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
    junctions.push(link);
    const tool = makeApplyPatchTool();
    const refusal = await captureRefusal(() =>
      tool.execute(
        patch("*** Update File: source.txt\n*** Move to: linked/out.txt\n@@\n alpha\n-beta\n+BETA"),
        context(cwd),
      ),
    );
    expect(refusal.code).toBe("E_PATCH_SYNTAX");
    expect(await pathExists(join(outside, "out.txt"))).toBe(false);
    expect(await pathExists(join(cwd, "source.txt"))).toBe(true);
  });
});

describe("A9-03 changed-line success serves", () => {
  it("returns only the changed row for a single-line edit of a multi-line file", async () => {
    const cwd = await workspace("ap4-repair-a903-");
    const file = join(cwd, "multi.txt");
    const lines = Array.from({ length: 10 }, (_, index) => "line" + (index + 1));
    await writeFile(file, lines.join("\n") + "\n", "utf-8");
    const rows = await serveFile(cwd, "a903", "multi.txt");
    const tool = makeApplyPatchTool();
    const result = await tool.execute(
      patch("*** Update File: multi.txt\n@@" + rows[4]!.hash + "\n+REPLACED"),
      context(cwd, "a903"),
    );
    const block = servedBlockFor(result, "multi.txt");
    expect(block.rows).toHaveLength(1);
    expect(anchorRows(block.text).map((row) => row.content)).toEqual(["REPLACED"]);
    expect(resultText(result)).not.toContain("line1\n");
    expect(resultText(result)).not.toContain("line10");
  });

  it("caps a large changed set at SERVED_ROWS_CAP with an explicit continuation", async () => {
    const cwd = await workspace("ap4-repair-a903-cap-");
    const tool = makeApplyPatchTool();
    const body = Array.from({ length: 200 }, (_, index) => "+line" + (index + 1)).join("\n");
    const result = await tool.execute(
      patch("*** Add File: big.txt\n" + body),
      context(cwd, "a903-cap"),
    );
    const block = servedBlockFor(result, "big.txt");
    expect(block.rows).toHaveLength(150);
    expect(block.text).toMatch(/more — use windows: \[\{ offset: 151 \}\]/u);
  });
});

describe("A9-04 same-point insert order", () => {
  it("applies two zero-width insertions at the same point in submission order", () => {
    const lines = ["a", "b", "c"];
    expect(applyPlannedMutations(lines, [insert(2, ["X"]), insert(2, ["Y"])])).toEqual([
      "a",
      "X",
      "Y",
      "b",
      "c",
    ]);
  });

  it("keeps adjacent insertions in submission order", () => {
    const lines = ["a", "b", "c"];
    expect(applyPlannedMutations(lines, [insert(2, ["X"]), insert(3, ["Y"])])).toEqual([
      "a",
      "X",
      "b",
      "Y",
      "c",
    ]);
  });
});

describe("A9-05 local rejection serve window", () => {
  it("serves rows around a stale anchor in a >150-line file so a retry needs no read", async () => {
    const cwd = await workspace("ap4-repair-a905-");
    const file = join(cwd, "big.txt");
    const lines = Array.from(
      { length: 200 },
      (_, index) => "line" + String(index + 1).padStart(3, "0"),
    );
    await writeFile(file, lines.join("\n") + "\n", "utf-8");
    const rows = await serveFile(cwd, "a905", "big.txt");
    const staleRow = rows[179]!;
    lines[179] = "CHANGED-180";
    await writeFile(file, lines.join("\n") + "\n", "utf-8");

    const tool = makeApplyPatchTool();
    const refusal = await captureRefusal(() =>
      tool.execute(
        patch("*** Update File: big.txt\n@@" + staleRow.hash + "\n+NEW-180"),
        context(cwd, "a905"),
      ),
    );
    expect(refusal.code).toBe("E_STALE_ANCHOR");
    const refusedRows = anchorRows(refusal.servedBlock);
    expect(refusedRows.some((row) => row.content === "CHANGED-180")).toBe(true);
    expect(refusedRows.some((row) => row.content === "line001")).toBe(false);
    const currentRow = refusedRows.find((row) => row.content === "CHANGED-180");
    expect(currentRow).toBeDefined();

    const retry = await tool.execute(
      patch("*** Update File: big.txt\n@@" + currentRow!.hash + "\n+NEW-180"),
      context(cwd, "a905"),
    );
    expect(await readFile(file, "utf-8")).toContain("NEW-180");
    expect(resultText(retry)).toContain("NEW-180");
  });
});

describe("A9-08 EOF add-only", () => {
  it("appends an add-only *** End of File hunk at the real file end", async () => {
    const cwd = await workspace("ap4-repair-a908-");
    await writeFile(join(cwd, "eof.txt"), "a\nb\n", "utf-8");
    const tool = makeApplyPatchTool();
    await tool.execute(
      patch("*** Update File: eof.txt\n@@\n+c\n*** End of File"),
      context(cwd, "a908"),
    );
    expect(await readFile(join(cwd, "eof.txt"), "utf-8")).toBe("a\nb\nc\n");
  });
});

describe("A9-10 context-aware line counts", () => {
  it("does not count fragment context lines as added/removed", async () => {
    const cwd = await workspace("ap4-repair-a910-");
    await writeFile(join(cwd, "count.txt"), "alpha\nbeta\ngamma\n", "utf-8");
    const tool = makeApplyPatchTool();
    const result = await tool.execute(
      patch("*** Update File: count.txt\n@@\n beta\n-gamma\n+GAMMA"),
      context(cwd, "a910"),
    );
    expect(result.details.files[0]?.addedLines).toBe(1);
    expect(result.details.files[0]?.removedLines).toBe(1);
    expect(result.details.metrics.addedLines).toBe(1);
    expect(result.details.metrics.removedLines).toBe(1);
  });
});
