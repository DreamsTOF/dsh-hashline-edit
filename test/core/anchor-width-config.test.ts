import { describe, expect, it } from "vitest";
import {
  ANCHOR_WIDTH_ENV_VAR,
  HASH_LEN,
  HASH_RE,
  resolveAnchorWidth,
} from "../../src/hashline/alphabet.js";
import {
  ANCHOR_GENERATION,
  HASH_SPACE,
  USABLE_HASH_SPACE,
  anchorGenerationFor,
} from "../../src/hashline/hash-identity.js";

// WHY: the anchor width is a build-time switch (ADR-0020). `resolveAnchorWidth` is the pure resolver
// behind the module-load value, so these unit tests exercise the ladder without mutating process.env
// or re-importing a fresh module (the effective `HASH_LEN` is frozen at import time by design).
describe("anchor width configuration (ADR-0020)", () => {
  it("resolves the width from the environment, defaulting to 4", () => {
    expect(resolveAnchorWidth({})).toBe(4);
    expect(resolveAnchorWidth({ [ANCHOR_WIDTH_ENV_VAR]: "" })).toBe(4);
    expect(resolveAnchorWidth({ [ANCHOR_WIDTH_ENV_VAR]: "   " })).toBe(4);
    expect(resolveAnchorWidth({ [ANCHOR_WIDTH_ENV_VAR]: "4" })).toBe(4);
    expect(resolveAnchorWidth({ [ANCHOR_WIDTH_ENV_VAR]: "3" })).toBe(3);
    expect(resolveAnchorWidth({ [ANCHOR_WIDTH_ENV_VAR]: " 3 " })).toBe(3);
  });

  it("rejects any unsupported width at load so a typo cannot pick a stale width", () => {
    for (const bad of ["5", "2", "0", "abc", "33", "4.0"]) {
      expect(() => resolveAnchorWidth({ [ANCHOR_WIDTH_ENV_VAR]: bad })).toThrow(
        /PI_BETTER_EDIT_ANCHOR_WIDTH must be 3 or 4/,
      );
    }
  });

  it("keys the anchor generation to the width so a switch is a hard cache miss", () => {
    expect(anchorGenerationFor(4)).toBe(1);
    expect(anchorGenerationFor(3)).toBe(2);
    expect(anchorGenerationFor(5)).toBe(105);
  });

  it("keeps the effective width, space and shape self-consistent", () => {
    expect(HASH_SPACE).toBe(62 ** HASH_LEN);
    expect(USABLE_HASH_SPACE).toBe(HASH_SPACE - 10 ** HASH_LEN);
    expect(ANCHOR_GENERATION).toBe(anchorGenerationFor(HASH_LEN));
    const sample = "a".repeat(HASH_LEN);
    expect(HASH_RE.test(sample)).toBe(true);
    expect(HASH_RE.test(`${sample}a`)).toBe(false);
    // A clean test process sets no build define or env override, so the effective width is 4.
    if (process.env[ANCHOR_WIDTH_ENV_VAR] === undefined) {
      expect(HASH_LEN).toBe(4);
      expect(ANCHOR_GENERATION).toBe(1);
    }
  });
});
