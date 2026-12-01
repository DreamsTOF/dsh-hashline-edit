/**
 * A9R2 repair-round-3 regressions: candidate evidence rows and workspace boundary races.
 *
 * @module dsh-hashline-edit/test/apply-patch/repair-round3
 */
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { commitPlan } from "../../src/apply-patch/commit.js";
import { createApplyPatchTool } from "../../src/apply-patch/tool.js";
import { initHasher } from "../../src/hashline/hash-identity.js";

import {
  anchorRows,
  captureRefusal,
  makeApplyContext,
  makeApplyPatchTool,
  makeWorkspace,
  pathExists,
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
      // best-effort temp cleanup
    }
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

beforeAll(async () => {
  await initHasher();
});

function patch(body: string): string {
  return "*** Begin Patch\n" + body + "\n*** End Patch";
}

function context(cwd: string, session = "ap4-repair-round3"): ReturnType<typeof makeApplyContext> {
  return makeApplyContext(cwd, session);
}

describe("A9R2-01 ambiguity candidates stay per-row", () => {
  it("serves far-apart candidates and lets both retry without a read", async () => {
    const cwd = await workspace("ap4-r3-far-");
    const lines = Array.from({ length: 500 }, (_, index) => "line" + (index + 1));
    lines[0] = "dup";
    lines[499] = "dup";
    await writeFile(join(cwd, "far.txt"), lines.join("\n") + "\n", "utf-8");
    const tool = makeApplyPatchTool();
    const refusal = await captureRefusal(() =>
      tool.execute(patch("*** Update File: far.txt\n@@\n dup"), context(cwd, "r3-far")),
    );
    expect(refusal.code).toBe("E_UNIQUE_MATCH");
    const candidates = anchorRows(refusal.servedBlock).filter((row) => row.content === "dup");
    expect(candidates.length).toBe(2);
    expect(candidates[0]!.hash).not.toBe(candidates[1]!.hash);

    const first = await tool.execute(
      patch("*** Update File: far.txt\n@@" + candidates[0]!.hash + "\n+DUP-FIRST"),
      context(cwd, "r3-far"),
    );
    expect(first.content[0]?.text).toContain("far.txt");
    const second = await tool.execute(
      patch("*** Update File: far.txt\n@@" + candidates[1]!.hash + "\n+DUP-LAST"),
      context(cwd, "r3-far"),
    );
    expect(second.content[0]?.text).toContain("far.txt");
    const result = await readFile(join(cwd, "far.txt"), "utf-8");
    expect(result.startsWith("DUP-FIRST\n")).toBe(true);
    expect(result.endsWith("DUP-LAST\n")).toBe(true);
  });
});

describe("A9R2-02 link components and commit-time boundary", () => {
  it("rejects an inside-workspace junction ancestor before Add File", async () => {
    const cwd = await workspace("ap4-r3-inside-");
    const realdir = join(cwd, "realdir");
    await (await import("node:fs/promises")).mkdir(realdir, { recursive: true });
    const link = join(cwd, "linkdir");
    await symlink(realdir, link, process.platform === "win32" ? "junction" : "dir");
    junctions.push(link);
    const tool = makeApplyPatchTool();
    const refusal = await captureRefusal(() =>
      tool.execute(patch("*** Add File: linkdir/inside.txt\n+owned"), context(cwd, "r3-inside")),
    );
    expect(refusal.code).toBe("E_PATCH_SYNTAX");
    expect(await pathExists(join(realdir, "inside.txt"))).toBe(false);
  });

  it("re-asserts the boundary at commit time after a junction appears post-plan", async () => {
    const cwd = await workspace("ap4-r3-race-");
    const outside = await workspace("ap4-r3-out-");
    const tool = createApplyPatchTool({
      commit: async (plan, options) => {
        const link = join(cwd, "linkdir");
        await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
        junctions.push(link);
        return commitPlan(plan, options);
      },
    });
    const refusal = await captureRefusal(() =>
      tool.execute(patch("*** Add File: linkdir/escape.txt\n+owned"), context(cwd, "r3-race")),
    );
    expect(refusal.code).toBe("E_PATCH_SYNTAX");
    expect(await pathExists(join(outside, "escape.txt"))).toBe(false);
  });
});
