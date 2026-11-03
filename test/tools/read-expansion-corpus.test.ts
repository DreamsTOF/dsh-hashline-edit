/**
 * Real-corpus boundary verification for the Java/Vue read-expansion providers.
 *
 * WHY it lives in the suite: the fixture tests prove the tables, not that a real repository's
 * node shapes and line boundaries hold. This test scans read-only source trees, parses every file
 * with the pinned grammar and drives the same `findEnclosingScope` selection the read path uses.
 *
 * WHY it skips without the corpora: the sample trees live on this workstation, not in CI. Roots are
 * overridable with READ_EXPANSION_VUE_CORPUS / READ_EXPANSION_JAVA_CORPUS (semicolon-separated); a
 * machine without them reports the corpus tests as skipped instead of failing.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  findEnclosingScope,
  scopeLineRange,
  type SyntaxNodeLike,
} from "../../src/read-expansion/ast-span";
import { loadWebTreeSitterGrammar } from "../../src/read-expansion/grammar-runtime";
import { JAVA_DECORATION, JAVA_SPAN_KINDS } from "../../src/read-expansion/java-decoration";
import { createScopeDecorator } from "../../src/read-expansion/scope-decoration";
import { VUE_DECORATION, VUE_SPAN_KINDS } from "../../src/read-expansion/vue-decoration";

const VUE_FIXTURE = fileURLToPath(
  new URL("../fixtures/grammars/tree-sitter-vue.wasm.gz", import.meta.url),
);
const JAVA_FIXTURE = fileURLToPath(
  new URL("../fixtures/grammars/tree-sitter-java.wasm.gz", import.meta.url),
);

const DEFAULT_VUE_ROOTS =
  "E:\\code\\hospital-workorder-system\\frontend;C:\\code\\donate\\donate-pc";
const DEFAULT_JAVA_ROOTS = "D:\\backend-base\\RuoYi-Vue-Plus";

const VUE_FILE_CAP = 240;
const JAVA_FILE_CAP = 320;

/** WHY these names: generated or vendored trees hold no author-written boundary shapes. */
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "target",
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".idea",
  "coverage",
]);

function corpusRoots(variable: string, fallback: string): string[] {
  const raw = process.env[variable] ?? fallback;
  return raw
    .split(";")
    .map((value) => value.trim())
    .filter((value) => value !== "");
}

function collectFiles(root: string, extension: string, out: string[], cap: number): void {
  if (out.length >= cap) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= cap) return;
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectFiles(path, extension, out, cap);
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      out.push(path);
    }
  }
}

function collectCorpus(roots: readonly string[], extension: string, cap: number): string[] {
  const found: string[] = [];
  for (const root of roots) collectFiles(root, extension, found, cap);
  return found.sort();
}

const VUE_ROOTS = corpusRoots("READ_EXPANSION_VUE_CORPUS", DEFAULT_VUE_ROOTS);
const JAVA_ROOTS = corpusRoots("READ_EXPANSION_JAVA_CORPUS", DEFAULT_JAVA_ROOTS);
// WHY only existsSync at module scope: the full walk runs once inside each test, so the suite's
// many worker processes do not each re-scan the corpus roots on import.
const VUE_ROOTS_PRESENT = VUE_ROOTS.some((root) => existsSync(root));
const JAVA_ROOTS_PRESENT = JAVA_ROOTS.some((root) => existsSync(root));

const VUE_BLOCK_TYPES = new Set(["template_element", "script_element", "style_element"]);
const JAVA_MEMBER_TYPES = new Set([
  "method_declaration",
  "constructor_declaration",
  "compact_constructor_declaration",
]);
const JAVA_TYPE_TYPES = new Set([
  "class_declaration",
  "interface_declaration",
  "enum_declaration",
  "record_declaration",
]);

function collectTyped(
  root: SyntaxNodeLike,
  types: ReadonlySet<string>,
  out: SyntaxNodeLike[],
): void {
  if (types.has(root.type)) out.push(root);
  for (const child of root.namedChildren) collectTyped(child, types, out);
}

function nodeKey(node: SyntaxNodeLike): string {
  const { startLine, endLine } = scopeLineRange(node);
  return `${startLine}:${node.startPosition.column}-${endLine}:${node.endPosition.column}`;
}

function rangeKeyOf(node: SyntaxNodeLike): string {
  const { startLine, endLine } = scopeLineRange(node);
  return `${startLine}:${endLine}`;
}

function contains(outer: SyntaxNodeLike, inner: SyntaxNodeLike): boolean {
  const a = scopeLineRange(outer);
  const b = scopeLineRange(inner);
  return a.startLine <= b.startLine && b.endLine <= a.endLine;
}

/** WHY max is capped: a probe per line on a 2,000-line file multiplies the tree walk needlessly. */
function sampleLines(start: number, end: number, max: number): number[] {
  const span = end - start + 1;
  if (span <= max) return Array.from({ length: span }, (_, index) => start + index);
  const lines = new Set<number>();
  for (let index = 0; index < max; index++) {
    lines.add(start + Math.round((index * (span - 1)) / (max - 1)));
  }
  return [...lines].sort((left, right) => left - right);
}

interface NestedSample {
  readonly file: string;
  readonly line: number;
  readonly selectedType: string;
  readonly selectedRange: string;
  readonly selectedKindAndName: string;
  readonly topLevelBlock: string;
  readonly selectedIsNested: boolean;
}

interface VueCorpusSummary {
  readonly roots: readonly string[];
  files: number;
  analysedFiles: number;
  filesWithNested: number;
  parseFailures: string[];
  parseErrorDetails: string[];
  topLevelBlocks: { template: number; script: number; style: number };
  blockProbes: number;
  blockProbesWithinBlocks: number;
  blockProbeNulls: number;
  wideningOutsideBlocks: number;
  topLevelSelections: number;
  nestedSelections: number;
  outsideProbes: number;
  outsideWidened: number;
  nestedProbeSelections: { nested: number; topLevel: number };
  nestedElements: number;
  nestedSamples: NestedSample[];
  nestedLabelSamples: string[];
}

interface JavaMismatch {
  readonly file: string;
  readonly line: number;
  readonly expected: string;
  readonly selected: string;
  readonly selectedKind: string;
}

interface JavaCorpusSummary {
  readonly roots: readonly string[];
  files: number;
  parseFailures: string[];
  methods: number;
  constructors: number;
  types: number;
  filesWithMethod: number;
  filesWithConstructor: number;
  filesWithJavadoc: number;
  memberProbes: number;
  memberMatches: number;
  typeProbes: number;
  typeMatches: number;
  javadocProbes: number;
  javadocMatches: number;
  outsideProbes: number;
  outsideWidened: number;
  memberMismatches: JavaMismatch[];
  typeMismatches: JavaMismatch[];
}

describe.skipIf(!VUE_ROOTS_PRESENT)("read expansion corpus: Vue files", () => {
  it("parses and widens only inside the top-level SFC blocks", async (context) => {
    const files = collectCorpus(VUE_ROOTS, ".vue", VUE_FILE_CAP);
    if (files.length < 100) {
      context.skip();
      return;
    }
    const handle = await loadWebTreeSitterGrammar(gunzipSync(readFileSync(VUE_FIXTURE)));
    expect(handle).toBeDefined();
    const decorate = createScopeDecorator(VUE_DECORATION);
    const summary: VueCorpusSummary = {
      roots: VUE_ROOTS,
      files: files.length,
      analysedFiles: 0,
      filesWithNested: 0,
      parseFailures: [],
      parseErrorDetails: [],
      topLevelBlocks: { template: 0, script: 0, style: 0 },
      blockProbes: 0,
      blockProbesWithinBlocks: 0,
      blockProbeNulls: 0,
      wideningOutsideBlocks: 0,
      topLevelSelections: 0,
      nestedSelections: 0,
      nestedProbeSelections: { nested: 0, topLevel: 0 },
      outsideProbes: 0,
      outsideWidened: 0,
      nestedElements: 0,
      nestedSamples: [],
      nestedLabelSamples: [],
    };

    for (const file of files) {
      const source = readFileSync(file, "utf-8");
      const tree = handle!.parse(source);
      if (tree === null) {
        summary.parseFailures.push(file);
        continue;
      }
      const root = tree.rootNode;
      if (root.hasError) {
        summary.parseFailures.push(file);
        const error = firstErrorNode(root);
        summary.parseErrorDetails.push(
          error === undefined
            ? `${file}: hasError with no ERROR node`
            : `${file}:${error.startPosition.row + 1}:${error.startPosition.column} ${error.type}`,
        );
        // WHY skip: the provider declines a whole file whose root has an error, so this file can
        // never contribute a widened window.
        continue;
      }
      summary.analysedFiles++;

      const blocks = root.namedChildren.filter((child) => VUE_BLOCK_TYPES.has(child.type));
      for (const block of blocks) {
        if (block.type === "template_element") summary.topLevelBlocks.template++;
        else if (block.type === "script_element") summary.topLevelBlocks.script++;
        else summary.topLevelBlocks.style++;
      }
      const topLevelKeys = new Set(blocks.map((block) => nodeKey(block)));

      for (const block of blocks) {
        const range = scopeLineRange(block);
        for (const line of sampleLines(range.startLine, range.endLine, 12)) {
          summary.blockProbes++;
          const selected = findEnclosingScope(root, line, line, VUE_SPAN_KINDS);
          if (selected === null) {
            summary.blockProbeNulls++;
            continue;
          }
          const enclosing = blocks.find(
            (candidate) =>
              scopeLineRange(candidate).startLine <= line &&
              line <= scopeLineRange(candidate).endLine,
          );
          if (enclosing === undefined || !contains(enclosing, selected)) {
            summary.wideningOutsideBlocks++;
            continue;
          }
          summary.blockProbesWithinBlocks++;
          if (topLevelKeys.has(nodeKey(selected))) {
            summary.topLevelSelections++;
            continue;
          }
          summary.nestedSelections++;
          const decorated = decorate(selected);
          const label =
            decorated.kind === undefined || decorated.name === undefined
              ? "no-label"
              : `${decorated.kind} ${decorated.name}`;
          if (summary.nestedLabelSamples.length < 25) {
            summary.nestedLabelSamples.push(
              `${file.split("\\").slice(-2).join("/")}:${line} -> ${nodeKey(selected)} (${label}) inside ${nodeKey(enclosing)}`,
            );
          }
        }
      }

      const nestedBlocks: SyntaxNodeLike[] = [];
      collectTyped(root, VUE_BLOCK_TYPES, nestedBlocks);
      const nestedInFile = nestedBlocks.filter((nested) => !topLevelKeys.has(nodeKey(nested)));
      if (nestedInFile.length > 0) summary.filesWithNested++;
      for (const nested of nestedInFile) {
        summary.nestedElements++;
        const range = scopeLineRange(nested);
        const line = range.startLine + Math.floor((range.endLine - range.startLine) / 2);
        const selected = findEnclosingScope(root, line, line, VUE_SPAN_KINDS);
        if (selected === null) continue;
        const decorated = decorate(selected);
        const topLevel = blocks.find((block) => contains(block, nested));
        const selectedIsNested = !topLevelKeys.has(nodeKey(selected));
        if (selectedIsNested) summary.nestedProbeSelections.nested++;
        else summary.nestedProbeSelections.topLevel++;
        if (summary.nestedSamples.length >= 25) continue;
        summary.nestedSamples.push({
          file,
          line,
          selectedType: selected.type,
          selectedRange: nodeKey(selected),
          selectedKindAndName:
            decorated.kind === undefined || decorated.name === undefined
              ? "no-label"
              : `${decorated.kind} ${decorated.name}`,
          topLevelBlock: topLevel === undefined ? "none" : rangeKeyOf(topLevel),
          selectedIsNested,
        });
      }

      const totalLines = source.split("\n").length;
      let outside = 0;
      for (let line = 1; line <= totalLines && outside < 10; line++) {
        const inside = blocks.some((block) => {
          const range = scopeLineRange(block);
          return range.startLine <= line && line <= range.endLine;
        });
        if (inside) continue;
        outside++;
        summary.outsideProbes++;
        if (findEnclosingScope(root, line, line, VUE_SPAN_KINDS) !== null) {
          summary.outsideWidened++;
        }
      }
    }

    console.log(`[corpus:vue] ${JSON.stringify(summary)}`);

    // WHY the bounds are asserted rather than printed: a regression in the block tables or in the
    // scope walk must fail this test, not merely change a number in the log. Files whose root node
    // has an error are skipped, exactly as the provider declines them.
    expect(summary.analysedFiles).toBeGreaterThanOrEqual(100);
    expect(summary.parseErrorDetails.length).toBe(summary.parseFailures.length);
    expect(summary.blockProbeNulls).toBe(0);
    expect(summary.wideningOutsideBlocks).toBe(0);
    expect(summary.outsideWidened).toBe(0);
    expect(summary.topLevelBlocks.template).toBeGreaterThan(0);
    expect(summary.filesWithNested).toBeGreaterThan(0);
    // WHY pinned: every probe inside a nested template selects that nested fragment, and the
    // label still reads `section template`. That is the documented tradeoff of the innermost-scope
    // rule, not an accident a future edit may change silently.
    expect(summary.nestedElements).toBeGreaterThanOrEqual(20);
    expect(summary.nestedProbeSelections.nested).toBe(summary.nestedElements);
    expect(summary.nestedProbeSelections.topLevel).toBe(0);
    expect(summary.nestedSamples.length).toBeGreaterThanOrEqual(20);
  }, 300_000);
});

describe.skipIf(!JAVA_ROOTS_PRESENT)("read expansion corpus: Java files", () => {
  it("matches widened boundaries to real member and type boundaries", async (context) => {
    const files = collectCorpus(JAVA_ROOTS, ".java", JAVA_FILE_CAP);
    if (files.length < 200) {
      context.skip();
      return;
    }
    const handle = await loadWebTreeSitterGrammar(gunzipSync(readFileSync(JAVA_FIXTURE)));
    expect(handle).toBeDefined();
    const decorate = createScopeDecorator(JAVA_DECORATION);
    const javadocFiles = new Set<string>();
    const summary: JavaCorpusSummary = {
      roots: JAVA_ROOTS,
      files: files.length,
      parseFailures: [],
      methods: 0,
      constructors: 0,
      types: 0,
      filesWithMethod: 0,
      filesWithConstructor: 0,
      filesWithJavadoc: 0,
      memberProbes: 0,
      memberMatches: 0,
      typeProbes: 0,
      typeMatches: 0,
      javadocProbes: 0,
      javadocMatches: 0,
      outsideProbes: 0,
      outsideWidened: 0,
      memberMismatches: [],
      typeMismatches: [],
    };

    for (const file of files) {
      const source = readFileSync(file, "utf-8");
      const tree = handle!.parse(source);
      if (tree === null) {
        summary.parseFailures.push(file);
        continue;
      }
      const root = tree.rootNode;
      if (root.hasError) {
        summary.parseFailures.push(file);
        continue;
      }

      const members: SyntaxNodeLike[] = [];
      const types: SyntaxNodeLike[] = [];
      collectTyped(root, JAVA_MEMBER_TYPES, members);
      collectTyped(root, JAVA_TYPE_TYPES, types);
      summary.methods += members.filter((node) => node.type === "method_declaration").length;
      summary.constructors += members.filter((node) => node.type !== "method_declaration").length;
      summary.types += types.length;
      if (members.length > 0) summary.filesWithMethod++;
      if (members.some((node) => node.type !== "method_declaration")) {
        summary.filesWithConstructor++;
      }

      const smallestMemberAt = (line: number): SyntaxNodeLike | undefined =>
        members
          .filter((node) => {
            const range = scopeLineRange(node);
            return range.startLine <= line && line <= range.endLine;
          })
          .sort((left, right) => {
            const a = scopeLineRange(left);
            const b = scopeLineRange(right);
            return a.endLine - a.startLine - (b.endLine - b.startLine);
          })[0];

      const smallestTypeAt = (line: number): SyntaxNodeLike | undefined =>
        types
          .filter((node) => {
            const range = scopeLineRange(node);
            return range.startLine <= line && line <= range.endLine;
          })
          .sort((left, right) => {
            const a = scopeLineRange(left);
            const b = scopeLineRange(right);
            return a.endLine - a.startLine - (b.endLine - b.startLine);
          })[0];

      const record = (
        list: JavaMismatch[],
        line: number,
        expected: SyntaxNodeLike,
        selected: SyntaxNodeLike,
      ): void => {
        list.push({
          file,
          line,
          expected: `${expected.type} ${nodeKey(expected)}`,
          selected: `${selected.type} ${nodeKey(selected)}`,
          selectedKind: decorate(selected).kind ?? "none",
        });
      };

      for (const member of members) {
        const range = scopeLineRange(member);
        if (range.endLine <= range.startLine) continue;
        for (const line of sampleLines(range.startLine + 1, range.endLine, 3)) {
          const expected = smallestMemberAt(line);
          if (expected === undefined) continue;
          const selected = findEnclosingScope(root, line, line, JAVA_SPAN_KINDS);
          summary.memberProbes++;
          if (selected === null) {
            record(summary.memberMismatches, line, expected, member);
            continue;
          }
          if (nodeKey(selected) === nodeKey(expected)) summary.memberMatches++;
          else record(summary.memberMismatches, line, expected, selected);
        }
      }

      for (const type of types) {
        const range = scopeLineRange(type);
        const bodyLines = sampleLines(range.startLine, range.endLine, 24).filter(
          (line) => smallestMemberAt(line) === undefined,
        );
        for (const line of bodyLines.slice(0, 3)) {
          const expected = smallestTypeAt(line);
          if (expected === undefined) continue;
          const selected = findEnclosingScope(root, line, line, JAVA_SPAN_KINDS);
          summary.typeProbes++;
          if (selected === null) {
            record(summary.typeMismatches, line, expected, type);
            continue;
          }
          if (nodeKey(selected) === nodeKey(expected)) summary.typeMatches++;
          else record(summary.typeMismatches, line, expected, selected);
        }
      }

      for (const member of members) {
        const decorated = decorate(member);
        const range = scopeLineRange(member);
        if (decorated.startLine >= range.startLine) continue;
        // WHY the doc block itself is not probed: the member node starts at its signature, so a
        // request on the doc line legitimately falls to the enclosing type. The observable
        // contract is that a request inside the member selects the member and the widened span
        // starts at the attached doc block.
        javadocFiles.add(file);
        const line = range.startLine;
        const selected = findEnclosingScope(root, line, line, JAVA_SPAN_KINDS);
        summary.javadocProbes++;
        if (
          selected !== null &&
          nodeKey(selected) === nodeKey(member) &&
          decorate(selected).startLine === decorated.startLine
        ) {
          summary.javadocMatches++;
        } else if (selected !== null) {
          record(summary.memberMismatches, line, member, selected);
        }
      }
      const totalLines = source.split("\n").length;
      let outside = 0;
      for (let line = 1; line <= totalLines && outside < 10; line++) {
        const covered = [...types, ...members].some((node) => {
          const range = scopeLineRange(node);
          return range.startLine <= line && line <= range.endLine;
        });
        if (covered) continue;
        outside++;
        summary.outsideProbes++;
        if (findEnclosingScope(root, line, line, JAVA_SPAN_KINDS) !== null) {
          summary.outsideWidened++;
        }
      }
    }
    summary.filesWithJavadoc = javadocFiles.size;

    console.log(`[corpus:java] ${JSON.stringify(summary)}`);

    expect(summary.files).toBeGreaterThanOrEqual(200);
    expect(summary.parseFailures).toEqual([]);
    expect(summary.outsideWidened).toBe(0);
    expect(summary.filesWithConstructor).toBeGreaterThan(0);
    expect(summary.filesWithJavadoc).toBeGreaterThan(0);
    expect(summary.memberMismatches).toEqual([]);
    expect(summary.typeMismatches).toEqual([]);
    expect(summary.memberMatches).toBe(summary.memberProbes);
    expect(summary.javadocMatches).toBe(summary.javadocProbes);
  }, 600_000);
});

function firstErrorNode(node: SyntaxNodeLike): SyntaxNodeLike | undefined {
  const missing = (node as { isMissing?: boolean }).isMissing === true;
  if (node.type === "ERROR" || missing) return node;
  for (const child of node.namedChildren) {
    const found = firstErrorNode(child);
    if (found !== undefined) return found;
  }
  return undefined;
}
