/**
 * Unit pins for the range-edit admission contract.
 *
 * The analyzer is the single gate every edit path crosses (`normReq`,
 * `prepareEditArguments`, `assertReq`), and its refusal text is the model's only
 * repair hint — so each branch is pinned with the message shape it produces.
 *
 * @module dsh-hashline-edit/test/tools/edit.payload-contract
 */
import { describe, expect, it } from "vitest";

import { HASH_LEN } from "../../src/hashline/alphabet.js";
import { DomainError } from "../../src/domain-errors.js";
import { assertReq, normReq, prepareEditArguments } from "../support/payload-contract.js";

const A = "A".repeat(HASH_LEN);
const B = "B".repeat(HASH_LEN);
const item = { anchor_from: A, anchor_to: A, text: "x" };
const request = { file: "a.ts", edits: [item] };

describe("prepareEditArguments — request-level refusals", () => {
  it.each([
    [undefined, /Received no arguments/],
    [null, /Received null/],
    ["a.ts", /Received a bare string/],
    [{}, /requires "file"/],
    [{ ...request, extra: true }, /unsupported field\(s\) "extra"/],
    [{ ...request, mode: "bogus" }, /"mode" must be "general" or "literal"/],
    [{ ...request, file: 7 }, /"file" must be a non-empty string/],
    [{ ...request, file: "" }, /"file" must be a non-empty string/],
    [{ file: "a.ts" }, /non-empty "edits" array/],
    [{ file: "a.ts", edits: [] }, /non-empty "edits" array/],
    [{ file: "a.ts", edits: "no" }, /non-empty "edits" array/],
  ])("refuses %#", (input, message) => {
    expect(() => prepareEditArguments(input)).toThrow(message);
    // WHY: every refusal is the same typed code, so a caller switches on `code`, not on text.
    expect(() => prepareEditArguments(input)).toThrow(DomainError);
  });

  it("keeps the raw payload message beside the rendered one", () => {
    try {
      prepareEditArguments({ file: "a.ts" });
    } catch (error) {
      expect((error as DomainError).code).toBe("E_BAD_PAYLOAD");
      expect((error as DomainError).message).toContain("requires a non-empty");
      return;
    }
    throw new Error("expected a refusal");
  });
});

describe("prepareEditArguments — item-level refusals", () => {
  it.each([
    [{ edits: ["x"] }, /must be an object/],
    [
      {
        edits: [
          {
            anchor_from: A,
            anchor_to: A,
            text: "x",
            text_ref: { anchor_from: A, anchor_to: A, mode: "copy" },
          },
        ],
      },
      /both "text" and "text_ref"/,
    ],
    [{ edits: [{ anchor_from: A, anchor_to: A }] }, /carries no payload/],
    [
      { edits: [{ anchor_from: A, anchor_to: A, text: "x", file: "b.ts" }] },
      /unsupported field\(s\) "file"/,
    ],
    [{ edits: [{ anchor_to: A, text: "x" }] }, /missing required field\(s\) "anchor_from"/],
    [{ edits: [{ anchor_from: 1, anchor_to: A, text: "x" }] }, /"anchor_from" must be a bare /],
    [{ edits: [{ anchor_from: A, anchor_to: 1, text: "x" }] }, /"anchor_to" must be a bare /],
    [
      { edits: [{ anchor_from: A, anchor_to: A, at: "in_place", text: "x" }] },
      /the canonical spelling is "in-place"/,
    ],
    [
      { edits: [{ anchor_from: A, anchor_to: A, at: "middle", text: "x" }] },
      /"at" must be "in-place", "before" or "after"/,
    ],
    [{ edits: [{ anchor_from: A, anchor_to: A, text: 5 }] }, /"text" must be a string/],
    [{ edits: [{ anchor_from: A, anchor_to: A, text_ref: 5 }] }, /"text_ref" must be an object/],
    [
      { edits: [{ anchor_from: A, anchor_to: A, text_ref: { anchor_from: A, anchor_to: A } }] },
      /requires "mode"/,
    ],
    [
      {
        edits: [
          {
            anchor_from: A,
            anchor_to: A,
            text_ref: { anchor_from: A, anchor_to: A, mode: "move" },
          },
        ],
      },
      /"mode" must be "copy" or "cut"/,
    ],
    [
      {
        edits: [
          {
            anchor_from: A,
            anchor_to: A,
            text_ref: { anchor_from: A, anchor_to: A, mode: "copy", op: "x" },
          },
        ],
      },
      /unsupported field\(s\) "op"/,
    ],
    [
      {
        edits: [
          {
            anchor_from: A,
            anchor_to: A,
            text_ref: { anchor_from: A, anchor_to: A, mode: "copy", file: 5 },
          },
        ],
      },
      /"text_ref" "file" must be a string/,
    ],
    [
      {
        edits: [
          {
            anchor_from: A,
            anchor_to: A,
            text_ref: { anchor_from: A, anchor_to: A, mode: "copy", file: "" },
          },
        ],
      },
      /"text_ref" "file" must name a served file/,
    ],
    [
      {
        edits: [
          {
            anchor_from: A,
            anchor_to: A,
            text_ref: { anchor_from: 1, anchor_to: A, mode: "copy" },
          },
        ],
      },
      /"text_ref" "anchor_from"\/"anchor_to" must be bare/,
    ],
  ])("refuses %#", (patch, message) => {
    expect(() => prepareEditArguments({ ...request, ...patch })).toThrow(message);
  });

  it("names the offending field on an item that also carries no payload", () => {
    expect(() =>
      prepareEditArguments({ file: "a.ts", edits: [{ anchor_from: A, anchor_to: A, op: "x" }] }),
    ).toThrow(/carries no payload.*unsupported field\(s\) "op"/);
  });
});

describe("prepareEditArguments — wording helpers", () => {
  it("truncates a huge received payload in the refusal", () => {
    const huge = `x${"y".repeat(700)}`;
    try {
      prepareEditArguments({ ...request, extra: huge });
    } catch (error) {
      expect((error as DomainError).message).toContain("+truncated, full file+edits in tool input");
      return;
    }
    throw new Error("expected a refusal");
  });

  it("folds null-valued optional slots onto the absent reading", () => {
    const admitted = prepareEditArguments({
      file: "a.ts",
      edits: [{ anchor_from: A, anchor_to: A, text: "x", at: null, text_ref: null }],
      mode: null,
    });
    expect((admitted as { edits: Array<Record<string, unknown>> }).edits[0]).toEqual(item);
    expect(admitted).not.toHaveProperty("mode");
  });

  it("reads a null nested file as absent", () => {
    const admitted = prepareEditArguments({
      file: "a.ts",
      edits: [
        {
          anchor_from: A,
          anchor_to: A,
          text_ref: { anchor_from: A, anchor_to: A, mode: "copy", file: null },
        },
      ],
    });
    expect(admitted).toHaveProperty("edits");
  });

  it("accepts an explicit null root mode as absent", () => {
    expect(prepareEditArguments({ ...request, mode: "general" })).toHaveProperty("mode", "general");
    expect(prepareEditArguments({ ...request, mode: "literal" })).toHaveProperty("mode", "literal");
  });
});

describe("prepareEditArguments — path sanitising", () => {
  it.each([
    ["│a.ts│", "a.ts"],
    ["|a.ts|", "a.ts"],
    ['"a.ts"', "a.ts"],
    ["'a.ts'", "a.ts"],
    ["`a.ts`", "a.ts"],
    ["<|>a.ts<|>", "a.ts"],
    ["<|>a.ts", "a.ts"],
    ["a.ts<|>", "a.ts"],
  ])("unwraps %s from the path", (input, expected) => {
    const admitted = prepareEditArguments({ ...request, file: input });
    expect((admitted as { file: string }).file).toBe(expected);
  });
});

describe("normReq / assertReq", () => {
  it("normalizes placement, payload and cross-file reference", () => {
    const normalized = normReq({
      file: "a.ts",
      edits: [
        { anchor_from: A, anchor_to: B, text: "x", at: "before" },
        {
          anchor_from: A,
          anchor_to: B,
          text_ref: { anchor_from: B, anchor_to: B, file: "b.ts", mode: "cut" },
        },
        { anchor_from: A, anchor_to: A, text: "" },
      ],
      mode: "literal",
    });
    expect(normalized).toMatchObject({
      file: "a.ts",
      mode: "literal",
      edits: [
        {
          target: { anchor_from: A, anchor_to: B },
          at: "before",
          payload: { kind: "literal", text: "x" },
        },
        {
          target: { anchor_from: A, anchor_to: B },
          at: "in-place",
          payload: { kind: "reference", mode: "cut" },
        },
        { payload: { kind: "empty" } },
      ],
    });
    expect(() => assertReq(normalized)).not.toThrow();
  });

  it("returns the raw input unchanged when admission refuses", () => {
    expect(normReq(undefined)).toBeUndefined();
    expect(normReq("bad")).toBe("bad");
  });

  it("refuses a raw request that bypassed normReq", () => {
    expect(() => assertReq(request)).toThrow(/reached assertReq without normReq/);
    expect(() => assertReq({ ...request, extra: 1 })).toThrow(/unsupported field/);
  });

  it("refuses a normalized request with an empty literal text", () => {
    const normalized = normReq(request) as Record<string, unknown> & {
      edits: Array<{ payload: { kind: string; text?: string } }>;
    };
    normalized.edits[0]!.payload = { kind: "literal", text: "" };
    expect(() => assertReq(normalized)).toThrow(/must carry at least one line/);
  });

  it("refuses a normalized request with an unshaped item", () => {
    const normalized = normReq(request) as Record<string, unknown> & { edits: unknown[] };
    normalized.edits = [{ target: { anchor_from: A, anchor_to: A }, at: "nope", payload: {} }];
    expect(() => assertReq(normalized)).toThrow(/must be \{ target, at, payload \}/);
  });

  it("refuses a normalized request with a bad mode", () => {
    const normalized = normReq(request) as Record<string, unknown>;
    normalized.mode = "bogus";
    expect(() => assertReq(normalized)).toThrow(/"mode" must be "general" or "literal"/);
  });

  it("refuses a normalized request with an empty edits array", () => {
    const normalized = normReq(request) as Record<string, unknown> & { edits: unknown[] };
    normalized.edits = [];
    expect(() => assertReq(normalized)).toThrow(/requires a non-empty "edits" array/);
  });

  it.each([
    ["a primitive", "x"],
    ["a non-record target", { target: 1, at: "in-place", payload: { kind: "empty" } }],
    [
      "bad anchors",
      { target: { anchor_from: 1, anchor_to: 1 }, at: "in-place", payload: { kind: "empty" } },
    ],
    [
      "a bad placement",
      { target: { anchor_from: A, anchor_to: A }, at: "nope", payload: { kind: "empty" } },
    ],
    [
      "a non-record payload",
      { target: { anchor_from: A, anchor_to: A }, at: "in-place", payload: 1 },
    ],
    [
      "an unknown payload kind",
      { target: { anchor_from: A, anchor_to: A }, at: "in-place", payload: { kind: "x" } },
    ],
  ])("refuses a normalized item that is %s", (_label, bad) => {
    const normalized = normReq(request) as Record<string, unknown> & { edits: unknown[] };
    normalized.edits = [bad];
    expect(() => assertReq(normalized)).toThrow(/must be \{ target, at, payload \}/);
  });
});
describe("prepareEditArguments — anchor_to is optional for a single-line target", () => {
  it.each([
    ["a text payload", { anchor_from: A, text: "x" }],
    ["a text payload with placement", { anchor_from: A, at: "after", text: "x" }],
    [
      "a text_ref payload",
      { anchor_from: A, text_ref: { anchor_from: B, anchor_to: B, mode: "copy" } },
    ],
    ["an explicit null anchor_to", { anchor_from: A, anchor_to: null, text: "x" }],
  ])("admits %s without anchor_to", (_label, item) => {
    expect(() => prepareEditArguments({ file: "a.ts", edits: [item] })).not.toThrow();
  });

  it("folds a missing anchor_to onto anchor_from in the normalized target", () => {
    const normalized = normReq({ file: "a.ts", edits: [{ anchor_from: A, text: "x" }] });
    expect(normalized).toMatchObject({ edits: [{ target: { anchor_from: A, anchor_to: A } }] });
    expect(() => assertReq(normalized)).not.toThrow();
  });

  it("keeps a closed span closed when anchor_to is present", () => {
    const normalized = normReq({
      file: "a.ts",
      edits: [{ anchor_from: A, anchor_to: B, text: "x" }],
    });
    expect(normalized).toMatchObject({ edits: [{ target: { anchor_from: A, anchor_to: B } }] });
  });

  it("still requires both anchors inside a text_ref span", () => {
    expect(() =>
      prepareEditArguments({
        file: "a.ts",
        edits: [{ anchor_from: A, text_ref: { anchor_from: B, mode: "copy" } }],
      }),
    ).toThrow(/"text_ref" "anchor_from"\/"anchor_to" must be bare/);
  });
});
