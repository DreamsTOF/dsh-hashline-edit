import { afterEach, describe, expect, it } from "vitest";
import { HASH_LEN } from "../../src/hashline/alphabet.js";
import {
  ROW_GUTTER_DEFAULT,
  ROW_GUTTER_ENV_VAR,
  applyConfigRowGutter,
  getRowGutter,
  resolveRowGutter,
} from "../../src/hashline/row-mode.js";
import { lineGutter, rangeGutter, stripLineGutter } from "../../src/hashline/gutter.js";
import { formatServedRow } from "../../src/served-session/serve-render.js";
import {
  USABLE_HASH_SPACE,
  HASH_SPACE,
  anchorGenerationFor,
  configureAnchorSpace,
} from "../../src/hashline/hash-identity.js";
import { withTempFile, setupReadTest } from "../support/fixtures";

describe("row gutter: bare (no line numbers + full base62)", () => {
  afterEach(() => {
    applyConfigRowGutter("arrow");
    configureAnchorSpace();
  });

  it("resolves bare from the environment and rejects unknown values", () => {
    expect(ROW_GUTTER_DEFAULT).toBe("arrow");
    expect(resolveRowGutter({ [ROW_GUTTER_ENV_VAR]: "bare" })).toBe("bare");
    expect(resolveRowGutter({ [ROW_GUTTER_ENV_VAR]: "native" })).toBe("native");
    expect(() => resolveRowGutter({ [ROW_GUTTER_ENV_VAR]: "nope" })).toThrow(/must be/);
  });

  it("renders bare rows (no gutter) and an empty range gutter", () => {
    applyConfigRowGutter("bare");
    configureAnchorSpace();
    expect(getRowGutter()).toBe("bare");
    expect(lineGutter(12)).toBe("");
    expect(rangeGutter(12, 30)).toBe("");
    const hash = "a".repeat(HASH_LEN);
    const row = formatServedRow(3, hash, "hello");
    expect(row).toBe(hash + "│hello");
    expect(stripLineGutter(row)).toBe(row);
  });

  it("uses the full base62 space (no reservation) and a distinct generation", () => {
    applyConfigRowGutter("bare");
    configureAnchorSpace();
    expect(USABLE_HASH_SPACE).toBe(HASH_SPACE);
    expect(anchorGenerationFor(4, "bare")).toBe(6);
    expect(anchorGenerationFor(3, "bare")).toBe(5);
    applyConfigRowGutter("arrow");
    configureAnchorSpace();
    expect(USABLE_HASH_SPACE).toBe(HASH_SPACE - 10 ** HASH_LEN);
  });

  it("a served read in bare mode has no line-number gutter", async () => {
    await withTempFile("bare.ts", "alpha\nbeta\n", async ({ cwd }) => {
      applyConfigRowGutter("bare");
      configureAnchorSpace();
      const { readTool, ctx } = setupReadTest(cwd);
      const read = (await readTool.execute(
        "r1",
        { file: "bare.ts" },
        undefined,
        undefined,
        ctx,
      )) as {
        content: Array<{ text: string }>;
      };
      const rows = read.content[0]!.text.split("\n").filter((line) => line.includes("│"));
      expect(rows.length).toBeGreaterThan(0);
      const bareRow = new RegExp("^[A-Za-z0-9]{" + HASH_LEN + "}│");
      for (const line of rows) {
        expect(line).not.toMatch(/^[0-9]+(?:\.[0-9]+)?(?:: |→)/);
        expect(line).toMatch(bareRow);
      }
    });
  });
});
