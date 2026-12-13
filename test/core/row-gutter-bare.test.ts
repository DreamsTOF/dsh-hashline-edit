import { describe, expect, it } from "vitest";
import { ANCHOR_WIDTH_ENV_VAR, HASH_LEN } from "../../src/hashline/alphabet.js";
import { ROW_GUTTER_PREFIX, stripLineGutter } from "../../src/hashline/gutter.js";
import {
  ANCHOR_GENERATION,
  HASH_SPACE,
  MAX_HASH_LINES,
  USABLE_HASH_SPACE,
  anchorGenerationFor,
} from "../../src/hashline/hash-identity.js";
import { setupReadTest, withTempFile } from "../support/fixtures";

// WHY: the row gutter is retired — every served row is bare `HASH│content` and no line number is
// WHY: ever rendered again. `gutter.ts` survives only as READ tolerance for rows written while the
// WHY: `arrow`/`native` gutters were live, so the pins below cover both halves of that contract:
// WHY: nothing renders a prefix, and an old row still parses to its anchor.

const HASH = "a".repeat(HASH_LEN);
const BARE_ROW = `${HASH}│content`;

describe("bare rows: the only row shape", () => {
  it("declares one historical gutter shape, single-line and folded", () => {
    expect(ROW_GUTTER_PREFIX).toBe("(?:[0-9]+(?:[.][.][0-9]+)?(?:→|: ))");
    // WHY: the constant is a regex SOURCE that parsers embed as optional, so it must match a
    // WHY: historical gutter and stay out of the way of a row that carries none.
    const optional = new RegExp(`^(?:${ROW_GUTTER_PREFIX})?${HASH}│`);
    expect(optional.test(BARE_ROW)).toBe(true);
    expect(optional.test(`12→${BARE_ROW}`)).toBe(true);
    expect(optional.test(`12: ${BARE_ROW}`)).toBe(true);
  });

  it("strips a historical gutter — arrow, native, and folded ranges", () => {
    expect(stripLineGutter(BARE_ROW)).toBe(BARE_ROW);
    expect(stripLineGutter(`12→${BARE_ROW}`)).toBe(BARE_ROW);
    expect(stripLineGutter(`12: ${BARE_ROW}`)).toBe(BARE_ROW);
    const folded = `${HASH}..${HASH}│gap`;
    expect(stripLineGutter(`12..30→${folded}`)).toBe(folded);
    expect(stripLineGutter(`12..30: ${folded}`)).toBe(folded);
  });

  it("never eats a leading digit run — a bare all-digit anchor is untouched", () => {
    // WHY: bare mode makes every spelling an anchor, so `1234` is a row's anchor, not a line
    // WHY: number. Only a full gutter (digits followed by `→` or `: `) may be stripped, or the
    // WHY: tolerance path would corrupt the very anchors this space allocates.
    const digits = "1234".slice(0, HASH_LEN);
    expect(stripLineGutter(`${digits}│x`)).toBe(`${digits}│x`);
    expect(stripLineGutter("12")).toBe("12");
    expect(stripLineGutter("12 lines")).toBe("12 lines");
    expect(stripLineGutter("12:x")).toBe("12:x");
  });

  it("draws from the full base62 space under the bare generation", () => {
    expect(HASH_SPACE).toBe(62 ** HASH_LEN);
    expect(USABLE_HASH_SPACE).toBe(HASH_SPACE);
    expect(MAX_HASH_LINES).toBe(HASH_SPACE);
    expect(ANCHOR_GENERATION).toBe(anchorGenerationFor(HASH_LEN));
    // WHY: 6 (width 4) / 5 (width 3) are the generations the bare space already ran under, so
    // WHY: retiring the gutter invalidates no stored anchor and forces no re-read.
    if (process.env[ANCHOR_WIDTH_ENV_VAR] === undefined) {
      expect(HASH_LEN).toBe(4);
      expect(ANCHOR_GENERATION).toBe(6);
    }
  });

  it("a served read has no line-number gutter", async () => {
    await withTempFile("bare.ts", "alpha\nbeta\n", async ({ cwd }) => {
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
      const bareRow = new RegExp(`^[A-Za-z0-9]{${HASH_LEN}}│`);
      for (const line of rows) {
        expect(line).not.toMatch(/^[0-9]+(?:\.[0-9]+)?(?:: |→)/);
        expect(line).toMatch(bareRow);
      }
    });
  });
});
