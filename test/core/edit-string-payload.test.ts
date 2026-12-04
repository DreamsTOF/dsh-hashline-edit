import { describe, expect, it } from "vitest";
import { assertReq, normReq, prepareEditArguments } from "../support/payload-contract.js";

describe("edit payload: string replacement shape", () => {
  it("admits a { old_string, new_string } item through admission and the engine gate", () => {
    expect(() =>
      prepareEditArguments({ file: "a.ts", edits: [{ old_string: "x", new_string: "y" }] }),
    ).not.toThrow();
    const normalized = normReq({ file: "a.ts", edits: [{ old_string: "x", new_string: "y" }] }) as {
      edits: Array<{ string?: { old_string: string; new_string: string } }>;
    };
    expect(() => assertReq(normalized)).not.toThrow();
    expect(normalized.edits[0]!.string).toEqual({ old_string: "x", new_string: "y" });
  });

  it('admits an empty new_string as a deletion (like anchor text: "")', () => {
    expect(() =>
      prepareEditArguments({ file: "a.ts", edits: [{ old_string: "x", new_string: "" }] }),
    ).not.toThrow();
    const normalized = normReq({
      file: "a.ts",
      edits: [{ old_string: "x", new_string: "" }],
    }) as { edits: Array<{ string?: { old_string: string; new_string: string } }> };
    expect(() => assertReq(normalized)).not.toThrow();
    expect(normalized.edits[0]!.string).toEqual({ old_string: "x", new_string: "" });
  });

  it('requires new_string, telling the model that "" deletes', () => {
    expect(() => prepareEditArguments({ file: "a.ts", edits: [{ old_string: "x" }] })).toThrow(
      /new_string.*use "" to delete|use "" to delete/,
    );
  });

  it("refuses an empty old_string", () => {
    expect(() =>
      prepareEditArguments({ file: "a.ts", edits: [{ old_string: "", new_string: "y" }] }),
    ).toThrow(/old_string/);
  });

  it("refuses an item mixing old_string with anchor fields", () => {
    expect(() =>
      prepareEditArguments({
        file: "a.ts",
        edits: [{ old_string: "x", new_string: "y", anchor_from: "abc", text: "z" }],
      }),
    ).toThrow(/old_string/);
  });

  it("admits a call mixing an anchor item and a string item", () => {
    expect(() =>
      prepareEditArguments({
        file: "a.ts",
        edits: [
          { anchor_from: "abc", text: "z" },
          { old_string: "x", new_string: "y" },
        ],
      }),
    ).not.toThrow();
  });
});
