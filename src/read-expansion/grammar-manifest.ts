/**
 * Committed grammar manifest — the pin every fetched grammar is verified against.
 *
 * WHY hashes and versions live in source: a lazy download is only trustworthy when the expected
 * bytes are pinned in the repository, not inferred from the response. `version` also names the
 * cache file, so a manifest bump cannot keep serving the previous grammar.
 *
 * WHY nothing here is imported as a module: the runtime (`web-tree-sitter`) is the only dependency;
 * WHY nothing here is imported as a module: the runtime (`web-tree-sitter`) is the only dependency;
 * the pinned `.wasm` files ship inside this package under `grammars/` (ADR-0026) and are fetched only
 * when that copy is missing, so a first read parses offline and never waits on the network.
 */
export interface GrammarManifestEntry {
  readonly language: string;
  readonly version: string;
  readonly url: string;
  /** Lowercase hex SHA-256 of the exact `.wasm` bytes. */
  readonly sha256: string;
}

export type GrammarManifest = Readonly<Record<string, GrammarManifestEntry>>;

/**
 * Pinned grammars: TypeScript/TSX from the tree-sitter-typescript release, Python/Go/Rust from their
 * own releases, Java from the tree-sitter-java release and Vue from the tree-sitter-vue-wasm npm
 * package. Every entry is fetched from a versioned URL and verified against the committed digest
 * before it reaches the parser.
 */
export const GRAMMAR_MANIFEST: GrammarManifest = {
  typescript: {
    language: "typescript",
    version: "0.23.2",
    url: "https://github.com/tree-sitter/tree-sitter-typescript/releases/download/v0.23.2/tree-sitter-typescript.wasm",
    sha256: "778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d",
  },
  tsx: {
    language: "tsx",
    version: "0.23.2",
    url: "https://github.com/tree-sitter/tree-sitter-typescript/releases/download/v0.23.2/tree-sitter-tsx.wasm",
    sha256: "79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8",
  },
  python: {
    language: "python",
    version: "0.25.0",
    url: "https://github.com/tree-sitter/tree-sitter-python/releases/download/v0.25.0/tree-sitter-python.wasm",
    sha256: "16108b50df4ee9a30168794252ab55e7c93bfc5765d7fa0aa3e335752c515f47",
  },
  go: {
    language: "go",
    version: "0.25.0",
    url: "https://github.com/tree-sitter/tree-sitter-go/releases/download/v0.25.0/tree-sitter-go.wasm",
    sha256: "9504573f352b20be7f2f1911754d710622aedc15afff16d5ed8fb5645681aee7",
  },
  rust: {
    language: "rust",
    version: "0.24.2",
    url: "https://github.com/tree-sitter/tree-sitter-rust/releases/download/v0.24.2/tree-sitter-rust.wasm",
    sha256: "24c89bd9252255e4aebbcbd7d2d308bd92c86dd95a130fdc80efa49577b8d738",
  },
  java: {
    language: "java",
    version: "0.23.5",
    url: "https://github.com/tree-sitter/tree-sitter-java/releases/download/v0.23.5/tree-sitter-java.wasm",
    sha256: "4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4",
  },
  vue: {
    language: "vue",
    version: "0.1.0",
    url: "https://unpkg.com/tree-sitter-vue-wasm@0.1.0/tree-sitter-vue.wasm",
    sha256: "193c01119229352f1a772952e590b2ad59a75ee21eb7244433abdafdaacaea71",
  },
};

const LANGUAGE_BY_EXTENSION = new Map([
  [".ts", "typescript"],
  [".mts", "typescript"],
  [".cts", "typescript"],
  [".tsx", "tsx"],
  [".py", "python"],
  [".go", "go"],
  [".rs", "rust"],
  [".java", "java"],
  [".vue", "vue"],
  // WHY: no .sh/.bash here — bash-provider.ts already serves shell functions through the existing
  // WHY: `unbash` dependency (ADR-0008 decision 10); mapping them here would prefetch a second,
  // WHY: unused parser and contradict the no-new-download decision.
]);

/** The manifest entry for a source path, or undefined when no grammar is supported yet. */
export function grammarLanguageForFile(filePath: string): string | undefined {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return undefined;
  return LANGUAGE_BY_EXTENSION.get(filePath.slice(dot).toLowerCase());
}
