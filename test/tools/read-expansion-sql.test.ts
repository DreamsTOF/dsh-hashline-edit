/**
 * The SQL gate decision (2026-11-03): SQL and TQL are deliberately absent from the grammar
 * manifest after the feasibility experiment recorded in
 * `docs/spec/sql-vue-feasibility-gate.md`.
 *
 * WHY this is a pin and not a provider test: the candidates failed the two preconditions a lazy
 * grammar needs here — a published `.wasm` artifact that can be hash-pinned, and parse coverage of
 * this repository's real Oracle/TiDB DDL. `@derekstride/tree-sitter-sql` has no wasm release asset;
 * its self-built grammar parses 29/46 real source .sql files; the PostgreSQL-only m-novikov grammar
 * parses no real statement. `.tql` is a Java code-generation template language, not SQL. Reopening
 * the decision means replacing this pin, not silently widening the extension map.
 */
import { describe, expect, it } from "vitest";
import {
  GRAMMAR_MANIFEST,
  grammarLanguageForFile,
} from "../../src/read-expansion/grammar-manifest";

describe("read expansion: SQL gate", () => {
  it("keeps SQL and TQL extensions unclaimed", () => {
    expect(GRAMMAR_MANIFEST).not.toHaveProperty("sql");
    expect(GRAMMAR_MANIFEST).not.toHaveProperty("tql");
    expect(grammarLanguageForFile("migration/V1__baseline.sql")).toBeUndefined();
    expect(grammarLanguageForFile("templates/query.tql")).toBeUndefined();
  });

  it("does not shadow existing non-SQL language mappings", () => {
    expect(grammarLanguageForFile("src/app.ts")).toBe("typescript");
    expect(grammarLanguageForFile("src/lib.rs")).toBe("rust");
    expect(grammarLanguageForFile("README.md")).toBeUndefined();
  });
});
