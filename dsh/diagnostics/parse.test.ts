/**
 * The compiler-output parsers: what a diagnostic is, and what is skipped.
 *
 * The fixtures are the exact shapes the two toolchains print — cargo's JSON-lines records
 * and `tsc --pretty false` text — so a case pins both what is read and what is deliberately
 * left unparsed rather than guessed over.
 */
import { describe, expect, it } from "vitest";

import { parseCargoOutput, parseDiagnostics, parseTscOutput } from "./parse.js";

/** One cargo `compiler-message` record, as cargo prints it. */
function cargoRecord(message: Record<string, unknown>): string {
  return JSON.stringify({ reason: "compiler-message", id: "x", message });
}

/** A span record, with the fields the parser reads. */
function span(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    file_name: "crates/x/src/queue.rs",
    line_start: 41,
    line_end: 41,
    column_start: 9,
    column_end: 14,
    is_primary: true,
    label: "expected `u32`, found `&str`",
    ...overrides,
  };
}

describe("cargo output parsing", () => {
  it("reads level, code, message and the primary span", () => {
    const stdout = [
      cargoRecord({
        level: "error",
        message: "mismatched types",
        code: { code: "E0308", explanation: null },
        spans: [span()],
      }),
    ].join("\n");
    expect(parseCargoOutput(stdout)).toEqual([
      {
        level: "error",
        code: "E0308",
        message: "mismatched types",
        file: "crates/x/src/queue.rs",
        line: 41,
        column: 9,
        label: "expected `u32`, found `&str`",
      },
    ]);
  });

  it("takes the primary span when a message lists several", () => {
    const stdout = cargoRecord({
      level: "warning",
      message: "unused variable: `x`",
      code: { code: "unused_variables" },
      spans: [
        span({ file_name: "secondary.rs", line_start: 2, is_primary: false, label: null }),
        span({ file_name: "primary.rs", line_start: 7, column_start: 3 }),
      ],
    });
    const [diagnostic] = parseCargoOutput(stdout);
    expect(diagnostic?.file).toBe("primary.rs");
    expect(diagnostic?.line).toBe(7);
    expect(diagnostic?.column).toBe(3);
    expect(diagnostic?.code).toBe("unused_variables");
    expect(diagnostic?.label).toBe("expected `u32`, found `&str`");
  });

  it("defaults a missing column to 1 and drops an absent label and code", () => {
    const stdout = cargoRecord({
      level: "error",
      message: "aborting due to 1 previous error",
      code: null,
      spans: [span({ column_start: undefined, label: null })],
    });
    const [diagnostic] = parseCargoOutput(stdout);
    expect(diagnostic?.column).toBe(1);
    expect(diagnostic?.label).toBeUndefined();
    expect(diagnostic?.code).toBeUndefined();
  });

  it("skips everything that is not a parseable diagnostic", () => {
    const stdout = [
      "   Compiling x v0.1.0 (/tmp/x)",
      "",
      '{"reason":"build-finished","success":false}',
      '{"reason":"compiler-message","message":{"level":"error","message":"no span here","spans":[]}}',
      '{"reason":"compiler-message","message":{"level":"error","message":"primary without a file","spans":[{"is_primary":true,"line_start":3}]}}',
      '{"reason":"compiler-message"',
      "not json at all",
      cargoRecord({
        level: "error",
        message: "mismatched types",
        code: { code: "E0308" },
        spans: [span()],
      }),
    ].join("\n");
    const parsed = parseCargoOutput(stdout);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.message).toBe("mismatched types");
  });
});

describe("tsc output parsing", () => {
  const STDOUT = [
    "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
    "  The expected type comes from property 'count' which is declared here on type 'Counter'.",
    "  Types of property 'count' are incompatible.",
    "src/b.ts(10,1): warning TS6385: 'deprecated' is deprecated.",
    "",
    "error TS18003: No inputs were found in config file 'tsconfig.json'.",
  ].join("\n");

  it("reads each diagnostic and folds its indented continuation into it", () => {
    const parsed = parseTscOutput(STDOUT);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      level: "error",
      code: "TS2322",
      message: "Type 'string' is not assignable to type 'number'.",
      file: "src/a.ts",
      line: 3,
      column: 7,
      detail: [
        "  The expected type comes from property 'count' which is declared here on type 'Counter'.",
        "  Types of property 'count' are incompatible.",
      ],
    });
    expect(parsed[1]?.level).toBe("warning");
    expect(parsed[1]?.code).toBe("TS6385");
    expect(parsed[1]?.detail).toBeUndefined();
  });

  it("skips a diagnostic-shaped line that carries no location", () => {
    const parsed = parseTscOutput("error TS18003: No inputs were found in config file.\n");
    expect(parsed).toEqual([]);
  });
});

describe("toolchain dispatch", () => {
  it("routes each toolchain to its own parser", () => {
    const cargo = cargoRecord({
      level: "error",
      message: "mismatched types",
      code: { code: "E0308" },
      spans: [span()],
    });
    const tsc = "src/a.ts(3,7): error TS2322: type mismatch.\n";
    expect(parseDiagnostics("cargo-check", cargo)).toHaveLength(1);
    expect(parseDiagnostics("cargo-clippy", tsc)).toEqual([]);
    expect(parseDiagnostics("tsc", tsc)).toHaveLength(1);
    expect(parseDiagnostics("tsc", cargo)).toEqual([]);
  });
});
