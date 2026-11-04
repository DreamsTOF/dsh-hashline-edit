/**
 * A9-07 prompt vocabulary consistency: the retired edit tool must not leak into the prompts that
 * describe read/apply_patch/undo, and undo must state its whole-batch + lifecycle scope.
 *
 * @module dsh-hashline-edit/test/apply-patch/prompt-consistency
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

async function prompt(name: string): Promise<string> {
  return readFile(join(repoRoot, "prompts", name), "utf-8");
}

describe("A9-07 prompt vocabulary and schema consistency", () => {
  it("read prompt speaks apply_patch identity anchors, not the retired edit tool", async () => {
    const text = await prompt("read.md");
    expect(text).toContain("apply_patch");
    expect(text).toContain("identity anchor");
    expect(text).not.toContain("the `edit` anchor");
    expect(text).not.toContain("(edit to insert)");
  });

  it("read guidelines speak apply_patch calls, not edit calls", async () => {
    const text = await prompt("read-guidelines.md");
    expect(text).toContain("apply_patch");
    expect(text).not.toMatch(/\bedit\b/u);
  });

  it("undo prompt declares whole-batch and lifecycle scope", async () => {
    const text = await prompt("undo-last-edit.md");
    const guide = await prompt("undo-last-edit-guidelines.md");
    const snippet = await prompt("undo-last-edit-snippet.md");
    for (const value of [text, guide, snippet]) {
      expect(value).toContain("apply_patch");
      expect(value).not.toMatch(/\bedit\b/u);
    }
    expect(text).toContain("whole batch");
    expect(text).toContain("lifecycle");
    expect(guide).toContain("every member");
    expect(guide).toContain("add/delete/move");
  });
});
