import { describe, expect, it } from "vitest";
import {
  formatPatchProblem,
  renderFailure,
  renderFileSummary,
  renderServedBlocks,
  renderSuccess,
} from "../../src/apply-patch/render.js";
import type {
  ApplyPatchFailure,
  ApplyPatchSuccess,
  ServedFileBlock,
} from "../../src/apply-patch/types.js";

const SERVED: ServedFileBlock = {
  path: "src/config.ts",
  rows: [
    { position: 0, hash: "aB3x" },
    { position: 1, hash: "k2Mn" },
  ],
  text: "aB3x│  retries: 3,\nk2Mn│  timeoutMs: 30_000,",
};

describe("render: success", () => {
  it("prints the file summary first, then the changed-line new anchors", () => {
    const success: ApplyPatchSuccess = {
      ok: true,
      summary: "",
      diff: "--- diff ---",
      files: [
        { status: "A", path: "src/new.ts", addedLines: 2, removedLines: 0 },
        { status: "M", path: "src/config.ts", addedLines: 1, removedLines: 1 },
        {
          status: "R",
          path: "src/new-name.ts",
          fromPath: "src/old.ts",
          addedLines: 1,
          removedLines: 1,
        },
        { status: "D", path: "src/legacy.ts", addedLines: 0, removedLines: 3 },
      ],
      served: [SERVED],
      warnings: [],
      metrics: { files: 4, hunks: 4, addedLines: 4, removedLines: 5 },
    };
    const rendered = renderSuccess(success);
    const text = rendered.content[0]!.text;
    expect(text).toBe(
      [
        "Updated 4 files:",
        "A src/new.ts",
        "M src/config.ts",
        "R src/old.ts -> src/new-name.ts",
        "D src/legacy.ts",
        "",
        "src/config.ts",
        "aB3x│  retries: 3,",
        "k2Mn│  timeoutMs: 30_000,",
      ].join("\n"),
    );
    expect(rendered.details.servedByPath).toEqual([SERVED]);
    expect(rendered.details.diff).toBe("--- diff ---");
  });

  it("uses the singular file noun for one file", () => {
    expect(renderFileSummary([{ status: "M", path: "a.ts", addedLines: 1, removedLines: 0 }])).toBe(
      "Updated 1 file:\nM a.ts",
    );
  });
});

describe("render: failure", () => {
  it("lists every problem with patch line and code, then the served current rows", () => {
    const failure: ApplyPatchFailure = {
      ok: false,
      code: "E_UNIQUE_MATCH",
      message: "nothing changed",
      problems: [
        {
          code: "E_UNIQUE_MATCH",
          patchLine: 4,
          path: "src/config.ts",
          message: '"retries: 3" matches 2 places',
        },
        {
          code: "E_STALE_ANCHOR",
          patchLine: 12,
          path: "src/b.ts",
          message: "anchor xY9 was superseded",
        },
      ],
      served: [SERVED],
      changedNothing: true,
    };
    const rendered = renderFailure(failure);
    const text = rendered.content[0]!.text;
    expect(text).toBe(
      [
        "Error: nothing changed (2 problems)",
        '- patch line 4 ([E_UNIQUE_MATCH], src/config.ts): "retries: 3" matches 2 places',
        "- patch line 12 ([E_STALE_ANCHOR], src/b.ts): anchor xY9 was superseded",
        "",
        "src/config.ts",
        "aB3x│  retries: 3,",
        "k2Mn│  timeoutMs: 30_000,",
      ].join("\n"),
    );
    expect(rendered.details.files).toEqual([]);
    expect(rendered.details.servedByPath).toEqual([SERVED]);
  });

  it("formats a problem without a path", () => {
    expect(formatPatchProblem({ code: "E_PATCH_SYNTAX", patchLine: 1, message: "bad patch" })).toBe(
      "- patch line 1 ([E_PATCH_SYNTAX]): bad patch",
    );
  });
});

describe("render: served blocks", () => {
  it("joins per-file blocks with a blank line and skips empty blocks", () => {
    expect(renderServedBlocks([SERVED, { path: "src/empty.ts", rows: [], text: "" }])).toBe(
      "src/config.ts\naB3x│  retries: 3,\nk2Mn│  timeoutMs: 30_000,",
    );
  });
});
