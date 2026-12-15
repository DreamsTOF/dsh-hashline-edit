/**
 * Pre-parse patch normalization tests.
 *
 * Covers the pure normalization rules (dangling `}` context line after a +/- line, the
 * `*** End of Patch` terminator alias, all-or-nothing conservative refusals, idempotence), the
 * exactly-once seam before parsing in the direct use case, and the nested dsh apply_patch
 * tool — the same path a `run_code` dispatch takes.
 *
 * @module dsh-hashline-edit/test/apply-patch/normalize
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildApplyPatchTool } from "../../dsh/tools/apply-patch.js";
import { parseApplyPatch } from "../../src/apply-patch/grammar.js";
import { normalizePatch } from "../../src/apply-patch/normalize.js";
import { createApplyPatchTool } from "../../src/apply-patch/tool.js";
import type {
  ParsePatchResult,
  PatchDocument,
  PlanPatchResult,
} from "../../src/apply-patch/types.js";
import { initHasher } from "../../src/hashline/hash-identity.js";
import { shutdownHashStore } from "../../src/hash-store.js";
import { makeExec, nodeFileIO, permissiveSandbox } from "./acceptance-helpers.js";

const roots: string[] = [];

beforeAll(async () => {
  await initHasher();
});

afterAll(async () => {
  shutdownHashStore();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dsh-normalize-"));
  roots.push(dir);
  return dir;
}

/** The malformed conventional patch: a bare `}` context line and the `End of Patch` alias. */
const RAW_PATCH = [
  "*** Begin Patch",
  "*** Update File: fn.ts",
  "@@",
  " function f() {",
  "-  return 1;",
  "+  return 2;",
  "}",
  "*** End of Patch",
].join("\n");

/** What that patch becomes: only the brace line and the closing marker change. */
const NORMALIZED_PATCH = [
  "*** Begin Patch",
  "*** Update File: fn.ts",
  "@@",
  " function f() {",
  "-  return 1;",
  "+  return 2;",
  " }",
  "*** End Patch",
].join("\n");

const SYNTAX_PROBLEMS: ParsePatchResult = {
  ok: false,
  problems: [{ code: "E_PATCH_SYNTAX", patchLine: 1, message: "stub" }],
};

describe("normalizePatch — pure rules", () => {
  it("repairs a bare `}` after a +/- line and normalizes the End of Patch alias", () => {
    expect(normalizePatch(RAW_PATCH)).toBe(NORMALIZED_PATCH);
  });

  it("repairs a `}` directly after a removal line", () => {
    const input = "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n}\n*** End Patch";
    expect(normalizePatch(input)).toBe(
      "*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n }\n*** End Patch",
    );
  });

  it("is idempotent and preserves trailing newline presence", () => {
    expect(normalizePatch(NORMALIZED_PATCH)).toBe(NORMALIZED_PATCH);
    expect(normalizePatch(normalizePatch(RAW_PATCH))).toBe(NORMALIZED_PATCH);
    expect(normalizePatch(`${RAW_PATCH}\n`)).toBe(`${NORMALIZED_PATCH}\n`);
    expect(normalizePatch(`${NORMALIZED_PATCH}\n`)).toBe(`${NORMALIZED_PATCH}\n`);
  });

  it("repairs every update section while keeping additions, deletions and names byte-identical", () => {
    const input = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ context",
      " keep",
      "-old",
      "+new",
      "}",
      "*** Update File: src/b.ts",
      "@@",
      "-x",
      "+y",
      "}",
      "*** End of Patch",
    ].join("\n");
    const expected = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ context",
      " keep",
      "-old",
      "+new",
      " }",
      "*** Update File: src/b.ts",
      "@@",
      "-x",
      "+y",
      " }",
      "*** End Patch",
    ].join("\n");
    expect(normalizePatch(input)).toBe(expected);
  });

  it("repairs a `}` before `*** End of File` and normalizes a clean End of Patch marker", () => {
    const input = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@",
      "-old",
      "+new",
      "}",
      "*** End of File",
      "*** End Patch",
    ].join("\n");
    expect(normalizePatch(input)).toBe(input.replace("\n}", "\n }"));

    const clean = "*** Begin Patch\n*** Update File: a.ts\n@@\n }\n*** End of Patch";
    expect(normalizePatch(clean)).toBe(
      "*** Begin Patch\n*** Update File: a.ts\n@@\n }\n*** End Patch",
    );
  });

  it("leaves additions, deletions, `-}`/`+}` lines and ordinary context untouched", () => {
    const ordinary = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@",
      "-}",
      "+}",
      " }",
      "*** End Patch",
    ].join("\n");
    expect(normalizePatch(ordinary)).toBe(ordinary);

    const add = "*** Begin Patch\n*** Add File: a.txt\n+}\n*** End of Patch";
    expect(normalizePatch(add)).toBe(add);

    const del = "*** Begin Patch\n*** Delete File: a.txt\n*** End of Patch";
    expect(normalizePatch(del)).toBe(del);

    const mixed = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@",
      "-x",
      "+y",
      "}",
      "*** Add File: b.txt",
      "+hello",
      "*** End of Patch",
    ].join("\n");
    expect(normalizePatch(mixed)).toBe(mixed);
  });

  it("returns any non-conforming input unchanged", () => {
    const blankAfterBegin = [
      "*** Begin Patch",
      "",
      "*** Update File: a.ts",
      "@@",
      "-x",
      "+y",
      "}",
      "*** End Patch",
    ].join("\n");
    expect(normalizePatch(blankAfterBegin)).toBe(blankAfterBegin);

    const braceAfterContext = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@",
      " x",
      "}",
      "*** End Patch",
    ].join("\n");
    expect(normalizePatch(braceAfterContext)).toBe(braceAfterContext);

    const identityHunk = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@ab",
      "+new",
      "*** End of Patch",
    ].join("\n");
    expect(normalizePatch(identityHunk)).toBe(identityHunk);

    const crlf = RAW_PATCH.replaceAll("\n", "\r\n");
    expect(normalizePatch(crlf)).toBe(crlf);

    const noEnd = RAW_PATCH.replace("\n*** End of Patch", "");
    expect(normalizePatch(noEnd)).toBe(noEnd);

    const trailingGarbage = `${RAW_PATCH}\nextra`;
    expect(normalizePatch(trailingGarbage)).toBe(trailingGarbage);

    const notAPatch = "hello";
    expect(normalizePatch(notAPatch)).toBe(notAPatch);
  });
});

describe("normalizePatch — parse seam", () => {
  it("normalizes before parse exactly once for plan and execute", async () => {
    const seen: string[] = [];
    const tool = createApplyPatchTool({
      parse: (input: string): ParsePatchResult => {
        seen.push(input);
        return SYNTAX_PROBLEMS;
      },
      plan: async (): Promise<PlanPatchResult> => ({ ok: false, problems: [], served: [] }),
    });
    const ctx = { cwd: process.cwd(), sessionKey: "normalize-parse-spy" };

    const planned = await tool.plan(RAW_PATCH, ctx);
    expect(planned.ok).toBe(false);
    expect(seen).toEqual([NORMALIZED_PATCH]);

    seen.length = 0;
    await expect(tool.execute(RAW_PATCH, ctx)).rejects.toThrow();
    expect(seen).toEqual([NORMALIZED_PATCH]);

    seen.length = 0;
    await tool.plan(NORMALIZED_PATCH, ctx);
    expect(seen).toEqual([NORMALIZED_PATCH]);
  });

  it("lets the real grammar parse the repaired document, where the raw text is refused", async () => {
    const raw = parseApplyPatch(RAW_PATCH);
    expect(raw.ok).toBe(false);
    if (!raw.ok) {
      expect(
        raw.problems.some((problem) => problem.message.includes('invalid fragment body line "}"')),
      ).toBe(true);
    }

    const seen: string[] = [];
    const tool = createApplyPatchTool({
      plan: async (document: PatchDocument): Promise<PlanPatchResult> => {
        seen.push(document.files.map((file) => file.kind).join(","));
        const file = document.files[0];
        const hunk = file !== undefined && file.kind === "update" ? file.hunks[0] : undefined;
        const lines = hunk !== undefined && hunk.kind === "fragment" ? hunk.lines : [];
        seen.push(lines.map((line) => `${line.op}:${line.text}`).join("|"));
        return { ok: false, problems: [], served: [] };
      },
    });
    await tool.plan(RAW_PATCH, { cwd: process.cwd(), sessionKey: "normalize-parse-real" });
    expect(seen).toEqual([
      "update",
      "context:function f() {|remove:  return 1;|add:  return 2;|context:}",
    ]);
  });
});

describe("normalizePatch — apply_patch entry points", () => {
  it("normalizes before parse once through the nested dsh apply_patch tool", async () => {
    const seen: string[] = [];
    const tool = buildApplyPatchTool(
      { io: nodeFileIO, sandbox: permissiveSandbox },
      {
        create: () =>
          createApplyPatchTool({
            parse: (input: string): ParsePatchResult => {
              seen.push(input);
              return SYNTAX_PROBLEMS;
            },
            plan: async (): Promise<PlanPatchResult> => ({ ok: false, problems: [], served: [] }),
          }),
      },
    );
    const dir = await tempDir();
    const { exec } = makeExec(dir, "normalize-nested");

    await expect(tool.execute({ input: RAW_PATCH }, exec)).rejects.toThrow();
    expect(seen).toEqual([NORMALIZED_PATCH]);
  });
});
