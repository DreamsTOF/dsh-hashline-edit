/**
 * Refusal-format pins for the dsh host error conversion (lane M2).
 *
 * dsh has no in-band `isError` result: the adapter must convert every core rejection into a thrown
 * `DshToolError` without rewriting the core's model-facing text. These tests pin the conversion
 * itself — the rendered `[MODEL] [E_*]` header, the trailing `Options:` guidance list, the
 * reject-and-serve rows/block, the `details.cause` diagnosis and the raw payload message — using
 * the core's own refusal builders so the expected text is the core's, never the test's.
 *
 * WHY `E_STALE_ANCHOR` is pinned here rather than through the dsh edit tool: at this base its only
 * producers are the missing-previous-hashes invariant and the foreign-reference fallback, so no
 * deterministic model-reachable edit yields it. The builder below is the same one the core renders
 * for that code, so the conversion contract is still witnessed end to end.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { DomainError } from "../../src/domain-errors.js";
import { attachEnvelope } from "../../src/error-envelope.js";
import { contentOnlyHashes, initHasher } from "../../src/hashline/hash-identity.js";
import { makeStaleAnchorRejection } from "../../src/served-session/serve-render.js";
import { DshToolError, toDshToolError } from "./errors.js";

beforeAll(async () => {
  await initHasher();
});

describe("dsh refusal conversion", () => {
  it("keeps the [MODEL] [E_STALE_ANCHOR] header, serve block and rows", () => {
    const lines = ["alpha", "beta", "gamma"];
    const hashes = contentOnlyHashes(lines.join("\n"));
    const rejection = makeStaleAnchorRejection({
      headline: "anchors are not present in the served leases for probe.ts; nothing was written.",
      startLine: 1,
      endLine: 3,
      snapshot: { fileLines: lines, fileHashes: hashes, filePath: "probe.ts" },
      cause: "never-served",
    });

    const failure = toDshToolError(rejection);

    expect(failure).toBeInstanceOf(DshToolError);
    expect(failure.code).toBe("E_STALE_ANCHOR");
    expect(failure.message.startsWith("[MODEL] [E_STALE_ANCHOR] ")).toBe(true);
    expect(failure.message).toContain("Current range:");
    expect(failure.servedRows).toHaveLength(3);
    expect(failure.servedBlock).toContain(`${hashes[1]}│beta`);
    // The rendered text embeds the block verbatim; a dropped block is a lost retry.
    expect(failure.message).toContain(failure.servedBlock);
    expect(failure.diagnosis).toBe("never-served");
  });

  it("keeps the trailing Options list of E_SUSPICIOUS_TEXT verbatim", () => {
    const rejection = new DomainError("E_SUSPICIOUS_TEXT", {
      target: "edit",
      path: "probe.ts",
      line: 2,
      hash: "wUpX",
      servedLine: 2,
      count: 1,
    });

    const failure = toDshToolError(rejection);

    expect(failure.code).toBe("E_SUSPICIOUS_TEXT");
    expect(failure.message.startsWith("[MODEL] [E_SUSPICIOUS_TEXT] ")).toBe(true);
    expect(failure.message).toContain(
      "Options: omit the anchors from text and retry with the same anchors; or " +
        'declare mode: "literal" to write the lines verbatim.',
    );
  });

  it("keeps the trailing Options list of E_UNDO_UNAVAILABLE verbatim", () => {
    const rejection = new DomainError("E_UNDO_UNAVAILABLE", { path: "probe.ts" });

    const failure = toDshToolError(rejection);

    expect(failure.code).toBe("E_UNDO_UNAVAILABLE");
    expect(failure.message).toContain(
      "Options: retry the edit; or use write if the store stays unavailable.",
    );
  });

  it("carries the envelope of a plain engine rejection without rewriting its text", () => {
    const message = "[MODEL] [E_STALE_RANGE] line 2 in probe.ts differs from what was served.";
    const rejection = new Error(message);
    attachEnvelope(rejection, {
      code: "E_STALE_RANGE",
      cause: "served-range staleness",
      servedRows: [{ position: 1, hash: "b2C3" }],
      servedBlock: "b2C3│beta",
    });

    const failure = toDshToolError(rejection);

    expect(failure.code).toBe("E_STALE_RANGE");
    expect(failure.message).toBe(message);
    expect(failure.diagnosis).toBe("served-range staleness");
    expect(failure.servedRows).toEqual([{ position: 1, hash: "b2C3" }]);
    expect(failure.servedBlock).toBe("b2C3│beta");
  });

  it("carries the raw payload message of a routed E_BAD_PAYLOAD", () => {
    const raw = 'Field "at" ("before") requires a single-line target span.';
    const message = `[MODEL] [E_BAD_PAYLOAD] The payload is not valid: ${raw}`;
    const rejection = new Error(message);
    attachEnvelope(rejection, { code: "E_BAD_PAYLOAD", payloadMessage: raw });

    const failure = toDshToolError(rejection);

    expect(failure.code).toBe("E_BAD_PAYLOAD");
    expect(failure.payloadMessage).toBe(raw);
    expect(failure.message).toBe(message);
  });

  it("falls back to E_UNKNOWN only when the rejection carries no registry code", () => {
    const failure = toDshToolError(new Error("disk went sideways"));

    expect(failure.code).toBe("E_UNKNOWN");
    expect(failure.message).toBe("disk went sideways");
    expect(failure.servedRows).toEqual([]);
    expect(failure.servedBlock).toBe("");
    expect(failure.diagnosis).toBeUndefined();
  });

  it("is idempotent for an already-typed host error", () => {
    const original = new DshToolError("E_TARGET_LOST", "[MODEL] [E_TARGET_LOST] gone.");

    expect(toDshToolError(original)).toBe(original);
  });
});
