/**
 * The rg argument and transport contract: argument admission, argv shape, `--json` parsing and the
 * display path a match is reported under.
 *
 * Each case is a fact another module relies on: the argv decides what ripgrep is asked for, the
 * parser is the only reader of ripgrep's transport, and the display path is what the grep view
 * resolves back against disk.
 */
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildRgCommand, displayPath, parseRgArgs, parseRgOutput } from "./command.js";

/** One `rg --json` match record, framed exactly as ripgrep prints it. */
function matchRecord(file: string, lineNumber: number, line: string, terminator = "\n"): string {
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: file },
      lines: { text: line + terminator },
      line_number: lineNumber,
      absolute_offset: 0,
      submatches: [],
    },
  });
}

/** A framed record of one of the non-match types ripgrep interleaves. */
function frameRecord(type: string): string {
  return JSON.stringify({ type, data: {} });
}

describe("parseRgArgs", () => {
  it("accepts the bare pattern and the full switch set", () => {
    expect(parseRgArgs({ pattern: "foo" })).toEqual({ pattern: "foo" });
    expect(
      parseRgArgs({
        pattern: "foo",
        path: "src",
        include: "*.{ts,tsx}",
        ignoreCase: true,
        fixedStrings: true,
        wordMatch: true,
        hidden: true,
        noIgnore: true,
      }),
    ).toEqual({
      pattern: "foo",
      path: "src",
      include: "*.{ts,tsx}",
      ignoreCase: true,
      fixedStrings: true,
      wordMatch: true,
      hidden: true,
      noIgnore: true,
    });
  });

  it("drops an exact empty include and keeps a false switch off", () => {
    expect(parseRgArgs({ pattern: "foo", include: "", ignoreCase: false })).toEqual({
      pattern: "foo",
    });
  });

  it("refuses an empty pattern, a blank path, a bad glob and a non-boolean switch", () => {
    expect(() => parseRgArgs({ pattern: "" })).toThrow(/pattern must be a non-empty string/u);
    expect(() => parseRgArgs({})).toThrow(/pattern must be a non-empty string/u);
    expect(() => parseRgArgs({ pattern: "x", path: "   " })).toThrow(
      /path must be a non-empty string/u,
    );
    expect(() => parseRgArgs({ pattern: "x", include: "   " })).toThrow(
      /include must be a non-empty glob/u,
    );
    expect(() => parseRgArgs({ pattern: "x", include: "!*.ts" })).toThrow(/positive glob filter/u);
    expect(() => parseRgArgs({ pattern: "x", include: "*.ts,*.tsx" })).toThrow(/one glob/u);
    expect(() => parseRgArgs({ pattern: "x", ignoreCase: "yes" })).toThrow(
      /ignoreCase must be a boolean/u,
    );
  });
});

describe("buildRgCommand", () => {
  it("asks for JSON and passes the pattern as an unquoted argv element", () => {
    expect(buildRgCommand({ pattern: "foo bar" })).toEqual(["--json", "--regexp=foo bar"]);
    expect(buildRgCommand({ pattern: "-leading-dash" })).toEqual([
      "--json",
      "--regexp=-leading-dash",
    ]);
  });

  it("maps every switch and puts the target behind --", () => {
    expect(
      buildRgCommand({
        pattern: "foo",
        include: "*.ts",
        ignoreCase: true,
        fixedStrings: true,
        wordMatch: true,
        hidden: true,
        noIgnore: true,
        path: "src",
      }),
    ).toEqual([
      "--json",
      "--regexp=foo",
      "--glob=*.ts",
      "--ignore-case",
      "--fixed-strings",
      "--word-regexp",
      "--hidden",
      "--no-ignore",
      "--",
      "src",
    ]);
  });
});

describe("parseRgOutput", () => {
  it("keeps match records and skips the framing records", () => {
    const stdout = [
      frameRecord("begin"),
      matchRecord("src/a.ts", 3, "alpha"),
      frameRecord("context"),
      matchRecord("src/a.ts", 9, "beta"),
      frameRecord("end"),
      frameRecord("summary"),
    ].join("\n");
    expect(parseRgOutput(stdout)).toEqual([
      { path: "src/a.ts", lineNumber: 3, line: "alpha" },
      { path: "src/a.ts", lineNumber: 9, line: "beta" },
    ]);
  });

  it("returns an empty list for output with no match record", () => {
    expect(parseRgOutput("")).toEqual([]);
    expect(parseRgOutput(frameRecord("summary"))).toEqual([]);
  });

  it("strips a CRLF terminator and placeholder-frames a non-UTF-8 line", () => {
    expect(parseRgOutput(matchRecord("crlf.txt", 2, "beta", "\r\n"))).toEqual([
      { path: "crlf.txt", lineNumber: 2, line: "beta" },
    ]);
    const binary = JSON.stringify({
      type: "match",
      data: { path: { text: "blob.bin" }, lines: { bytes: "AAEC" }, line_number: 1 },
    });
    expect(parseRgOutput(binary)).toEqual([
      { path: "blob.bin", lineNumber: 1, line: "(line is not valid UTF-8)" },
    ]);
  });

  it("fails on a malformed transport instead of returning a partial result", () => {
    expect(() => parseRgOutput("not json")).toThrow(/malformed --json output/u);
    expect(() =>
      parseRgOutput(JSON.stringify({ type: "match", data: { line_number: 1 } })),
    ).toThrow(/no path text/u);
    expect(() =>
      parseRgOutput(JSON.stringify({ type: "match", data: { path: { text: "a.ts" } } })),
    ).toThrow(/no line number/u);
    expect(() =>
      parseRgOutput(
        JSON.stringify({ type: "match", data: { path: { text: "a.ts" }, line_number: 1 } }),
      ),
    ).toThrow(/no line content/u);
  });
});

describe("displayPath", () => {
  const cwd = process.cwd();

  it("strips a ./ prefix and keeps a relative path as printed", () => {
    expect(displayPath("./src/a.ts", cwd)).toBe("src/a.ts");
    expect(displayPath("src/a.ts", cwd)).toBe("src/a.ts");
  });

  it("shows an absolute path inside the working directory relative to it", () => {
    expect(displayPath(join(cwd, "src", "a.ts"), cwd)).toBe(join("src", "a.ts"));
  });

  it("keeps a path outside the working directory absolute", () => {
    const outside = join(dirname(cwd), "outside.ts");
    expect(displayPath(outside, cwd)).toBe(outside);
  });
});
