import { describe, expect, it } from "vitest";
import { applyPlannedMutations, planApplyPatch } from "../../src/apply-patch/plan.js";
import { renderSuccess } from "../../src/apply-patch/render.js";
import type { ApplyPatchSuccess, PatchFileOp } from "../../src/apply-patch/types.js";
import { fileHashesFor } from "../../src/hashline/hash-identity.js";
import {
  abs,
  baseline,
  fragmentHunk,
  identityHunk,
  MemoryPlanLoader,
  patchDocument,
  referenceHunk,
  updateOp,
} from "./helpers.js";

const CWD = process.cwd();

describe("plan: fragment mode", () => {
  it("rejects two same-text matches with E_UNIQUE_MATCH and serves both candidate rows", async () => {
    const b = await baseline("config.ts", "head\n  retries: 3\nmid\n  retries: 3\ntail\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("config.ts", [
        fragmentHunk({
          headerLine: 3,
          lines: [
            ["-", "  retries: 3"],
            ["+", "  retries: 4"],
          ],
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_UNIQUE_MATCH");
    expect(result.problems[0]?.patchLine).toBe(3);
    expect(result.served).toHaveLength(1);
    expect(result.served[0]?.path).toBe("config.ts");
    expect(result.served[0]?.text).toContain(`${b.hashes[1]}│  retries: 3`);
    expect(result.served[0]?.text).toContain(`${b.hashes[3]}│  retries: 3`);
  });

  it("rejects a byte-inexact hunk with E_UNIQUE_MATCH and serves the file's current rows", async () => {
    const b = await baseline("exact.ts", "alpha\nbeta\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("exact.ts", [
        fragmentHunk({
          headerLine: 2,
          lines: [
            ["-", "alpha "],
            ["+", "ALPHA"],
          ],
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_UNIQUE_MATCH");
    expect(result.served[0]?.text).toContain(`${b.hashes[0]}│alpha`);
    expect(result.served[0]?.text).toContain(`${b.hashes[1]}│beta`);
  });

  it("advances the window so a later hunk cannot re-match an earlier block", async () => {
    const b = await baseline("window.ts", "start\nX\nX\nmid\nX\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("window.ts", [
        fragmentHunk({
          headerLine: 2,
          address: { kind: "context", text: "start" },
          lines: [
            ["-", "X"],
            ["-", "X"],
            ["+", "Y"],
            ["+", "Y"],
          ],
        }),
        fragmentHunk({
          headerLine: 7,
          lines: [
            ["-", "X"],
            ["+", "Z"],
          ],
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mutations = result.plan.files[0]?.mutations ?? [];
    expect(mutations.map((mutation) => mutation.range)).toEqual([
      { startLine: 2, endLine: 3 },
      { startLine: 5, endLine: 5 },
    ]);
  });
});

describe("plan: fragment body context lines (F1)", () => {
  it("keeps context and added lines in body order and drops removed lines", async () => {
    const b = await baseline("ctx-body.ts", "alpha\nbeta\ngamma\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("ctx-body.ts", [
        fragmentHunk({
          headerLine: 2,
          lines: [
            [" ", "beta"],
            ["-", "gamma"],
            ["+", "GAMMA"],
          ],
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mutation = result.plan.files[0]?.mutations[0];
    expect(mutation?.lines).toEqual(["beta", "GAMMA"]);
    expect(
      applyPlannedMutations(["alpha", "beta", "gamma"], result.plan.files[0]!.mutations),
    ).toEqual(["alpha", "beta", "GAMMA"]);
  });

  it("treats a context-only hunk as a no-op", async () => {
    const b = await baseline("ctx-noop.ts", "alpha\nbeta\ngamma\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("ctx-noop.ts", [fragmentHunk({ headerLine: 2, lines: [[" ", "beta"]] })]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.files).toEqual([]);
    expect(result.plan.stats).toEqual({ filesChanged: 0, addedLines: 0, removedLines: 0 });
  });

  it("keeps a body context line when @@ context addressing moved the window", async () => {
    const b = await baseline("ctx-address.ts", "start\nsame\nsame\nend\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("ctx-address.ts", [
        fragmentHunk({
          headerLine: 3,
          address: { kind: "context", text: "start" },
          lines: [
            [" ", "same"],
            ["-", "same"],
            ["+", "SAME"],
          ],
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      applyPlannedMutations(["start", "same", "same", "end"], result.plan.files[0]!.mutations),
    ).toEqual(["start", "same", "SAME", "end"]);
  });
});

describe("plan: path validation", () => {
  it("rejects a path that escapes the workspace", async () => {
    const loader = new MemoryPlanLoader();
    const document = patchDocument(
      updateOp("../escape.ts", [fragmentHunk({ headerLine: 2, lines: [["+", "x"]] })]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_PATCH_SYNTAX");
    expect(result.problems[0]?.message).toContain("..");
  });
});

describe("plan: identity mode", () => {
  it("rejects an unserved anchor with E_STALE_ANCHOR and serves the current rows", async () => {
    const b = await baseline("stale.ts", "one\ntwo\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const document = patchDocument(
      updateOp("stale.ts", [identityHunk({ from: b.hashes[0]!, to: b.hashes[0]! }, ["ONE"], 3)]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_STALE_ANCHOR");
    expect(result.problems[0]?.patchLine).toBe(3);
    expect(result.served[0]?.text).toContain(`${b.hashes[0]}│one`);
    expect(result.served[0]?.text).toContain(`${b.hashes[1]}│two`);
  });

  it("rejects overlapping identity spans with E_BATCH_ABORT", async () => {
    const b = await baseline("overlap.ts", "l1\nl2\nl3\nl4\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    loader.setServed(b.absolutePath, b.hashes);
    const document = patchDocument(
      updateOp("overlap.ts", [
        identityHunk({ from: b.hashes[0]!, to: b.hashes[2]! }, ["A"], 2),
        identityHunk({ from: b.hashes[1]!, to: b.hashes[3]! }, ["B"], 6),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((problem) => problem.code === "E_BATCH_ABORT")).toBe(true);
  });
});

describe("plan: references and lifecycle", () => {
  it("plans a Copy as a target replacement plus a read-only source baseline", async () => {
    const destination = await baseline("copy-dest.ts", "d1\nd2\n");
    const source = await baseline("copy-source.ts", "s1\ns2\n");
    const loader = new MemoryPlanLoader();
    loader.add(destination);
    loader.add(source);
    loader.setServed(destination.absolutePath, destination.hashes);
    loader.setServed(source.absolutePath, source.hashes);
    const document = patchDocument(
      updateOp("copy-dest.ts", [
        referenceHunk({
          headerLine: 3,
          address: {
            kind: "anchors",
            span: { from: destination.hashes[0]!, to: destination.hashes[0]! },
          },
          mode: "copy",
          sourcePath: "copy-source.ts",
          span: { from: source.hashes[0]!, to: source.hashes[1]! },
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.plan.files[0]?.mutations[0]?.lines).toEqual(["s1", "s2"]);
    expect(result.plan.referenceFiles.map((file) => file.path)).toContain("copy-source.ts");
    expect(result.plan.files.some((file) => file.path === "copy-source.ts")).toBe(false);
  });

  it("plans a Cut as a target replacement plus a source deletion member", async () => {
    const destination = await baseline("cut-dest.ts", "d1\nd2\n");
    const source = await baseline("cut-source.ts", "s1\ns2\n");
    const loader = new MemoryPlanLoader();
    loader.add(destination);
    loader.add(source);
    loader.setServed(destination.absolutePath, destination.hashes);
    loader.setServed(source.absolutePath, source.hashes);
    const document = patchDocument(
      updateOp("cut-dest.ts", [
        referenceHunk({
          headerLine: 3,
          address: {
            kind: "anchors",
            span: { from: destination.hashes[0]!, to: destination.hashes[0]! },
          },
          mode: "cut",
          sourcePath: "cut-source.ts",
          span: { from: source.hashes[0]!, to: source.hashes[1]! },
        }),
      ]),
    );
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const sourceMember = result.plan.files.find((file) => file.path === "cut-source.ts");
    expect(sourceMember?.mutations).toEqual([
      { kind: "delete", range: { startLine: 1, endLine: 2 }, lines: [], patchLine: 3 },
    ]);
  });

  it("plans Add, Delete and Move lifecycle members", async () => {
    const loader = new MemoryPlanLoader();
    const existing = await baseline("existing.ts", "a\nb\n");
    loader.add(existing);
    const addOp: PatchFileOp = {
      kind: "add",
      path: "new-file.ts",
      headerLine: 2,
      contentLines: ["export {}", ""],
    };
    const deleteOp: PatchFileOp = { kind: "delete", path: "existing.ts", headerLine: 6 };
    const moveTarget = await baseline("move-dest.ts", "z\n");
    loader.add(moveTarget);
    const moveSource = await baseline("move-source.ts", "m\n");
    loader.add(moveSource);
    const moveOp = updateOp("move-source.ts", [], 9, "move-dest.ts");
    const document = patchDocument(addOp, deleteOp, moveOp);
    const result = await planApplyPatch(document, { cwd: CWD, sessionKey: "session-1", loader });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.some((problem) => problem.code === "E_PATCH_SYNTAX")).toBe(true);
  });

  it("rejects an Add File target that already exists", async () => {
    const loader = new MemoryPlanLoader();
    loader.add(await baseline("exists.ts", "x\n"));
    const addOp: PatchFileOp = {
      kind: "add",
      path: "exists.ts",
      headerLine: 2,
      contentLines: ["y"],
    };
    const result = await planApplyPatch(patchDocument(addOp), {
      cwd: CWD,
      sessionKey: "session-1",
      loader,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems[0]?.code).toBe("E_PATCH_SYNTAX");
  });

  it("plans a clean Add, Delete and Move", async () => {
    const loader = new MemoryPlanLoader();
    const deleteTarget = await baseline("remove.ts", "gone\n");
    const moveSource = await baseline("old-name.ts", "content\n");
    loader.add(deleteTarget);
    loader.add(moveSource);
    const addOp: PatchFileOp = {
      kind: "add",
      path: "added.ts",
      headerLine: 2,
      contentLines: ["new"],
    };
    const deleteOp: PatchFileOp = { kind: "delete", path: "remove.ts", headerLine: 5 };
    const moveOp = updateOp("old-name.ts", [], 8, "renamed.ts");
    const result = await planApplyPatch(patchDocument(addOp, deleteOp, moveOp), {
      cwd: CWD,
      sessionKey: "session-1",
      loader,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const byPath = new Map(result.plan.files.map((file) => [file.path, file]));
    expect(byPath.get("added.ts")?.lifecycle).toEqual({ kind: "add" });
    expect(byPath.get("remove.ts")?.lifecycle).toEqual({ kind: "delete" });
    expect(byPath.get("old-name.ts")?.lifecycle).toMatchObject({
      kind: "move",
      to: "renamed.ts",
    });
  });
});

describe("plan: served anchor round-trip", () => {
  it("a success block's new anchor is directly usable by a second identity call", async () => {
    const b = await baseline("chain.ts", "alpha\nbeta\n");
    const loader = new MemoryPlanLoader();
    loader.add(b);
    const first = await planApplyPatch(
      patchDocument(
        updateOp("chain.ts", [
          fragmentHunk({
            headerLine: 2,
            lines: [
              ["-", "beta"],
              ["+", "BETA"],
            ],
          }),
        ]),
      ),
      { cwd: CWD, sessionKey: "session-1", loader },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const newLines = applyPlannedMutations(["alpha", "beta"], first.plan.files[0]!.mutations);
    const newText = `${newLines.join("\n")}\n`;
    const newHashes = fileHashesFor(abs("chain.ts"), newText);
    const success: ApplyPatchSuccess = {
      ok: true,
      summary: "Updated 1 file:\nM chain.ts",
      diff: "",
      files: [{ status: "M", path: "chain.ts", addedLines: 1, removedLines: 1 }],
      served: [
        {
          path: "chain.ts",
          rows: [{ position: 1, hash: newHashes[1]! }],
          text: `${newHashes[1]}│BETA`,
        },
      ],
      warnings: [],
      metrics: { files: 1, hunks: 1, addedLines: 1, removedLines: 1 },
    };
    const rendered = renderSuccess(success);
    const text = rendered.content[0]?.text ?? "";
    const anchor = /([A-Za-z0-9]{4})│BETA/u.exec(text)?.[1];
    expect(anchor).toBe(newHashes[1]);

    const reloaded = await baseline("chain.ts", newText);
    loader.add(reloaded);
    loader.setServed(reloaded.absolutePath, newHashes);
    const second = await planApplyPatch(
      patchDocument(
        updateOp("chain.ts", [identityHunk({ from: anchor!, to: anchor! }, ["GAMMA"], 4)]),
      ),
      { cwd: CWD, sessionKey: "session-1", loader },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.plan.files[0]?.mutations[0]?.range).toEqual({ startLine: 2, endLine: 2 });
  });
});
