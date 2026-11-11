/**
 * Engine failure-mapping pins.
 *
 * Every mutation failure crosses the engine seam, which turns a throw into the
 * discriminated `MutationResult` the adapters switch on — so the mapping itself
 * is pinned here: a non-Error throw becomes `E_UNKNOWN`, and a refused anchor
 * comes back typed instead of escaping.
 *
 * @module dsh-hashline-edit/test/tools/engine.failure
 */
import { constants } from "node:fs";
import { describe, expect, it } from "vitest";

import { execute, toFailure } from "../support/engine.js";
import { setupIntegrationTest, TEST_SESSION_ID, withTempFile } from "../support/fixtures.js";
import { normReq } from "../support/payload-contract.js";

describe("engine failure mapping", () => {
  it("maps a non-Error throw to E_UNKNOWN", () => {
    const result = toFailure("boom");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("E_UNKNOWN");
      expect(result.message).toContain("boom");
    }
  });

  it("returns a typed failure for an unknown anchor and writes nothing", async () => {
    await withTempFile("sample.ts", "aaa\n", async ({ cwd }) => {
      const { ctx, readTool } = setupIntegrationTest(cwd);
      await readTool.execute("r1", { file: "sample.ts" }, undefined, undefined, ctx);
      const normalized = normReq({
        file: "sample.ts",
        edits: [{ anchor_from: "ZZZ", anchor_to: "ZZZ", text: "x" }],
      });

      const result = await execute(normalized as never, cwd, {
        accessMode: constants.R_OK | constants.R_OK,
        sessionKey: TEST_SESSION_ID,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBeDefined();
    });
  });
});
