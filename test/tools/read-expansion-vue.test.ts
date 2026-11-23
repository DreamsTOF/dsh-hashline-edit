import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { regRead } from "../support/reg-read";
import { createReadSpanProvider } from "../../src/read-expansion/read-provider";
import {
  GRAMMAR_MANIFEST,
  grammarLanguageForFile,
} from "../../src/read-expansion/grammar-manifest";
import type { GrammarManifest } from "../../src/read-expansion/grammar-manifest";
import {
  anchorRows,
  getText,
  makeFakePiRegistry,
  testSessionManager,
  withTempFile,
} from "../support/fixtures";

const FIXTURE = fileURLToPath(
  new URL("../fixtures/grammars/tree-sitter-vue.wasm.gz", import.meta.url),
);

type ReadResult = {
  content: Array<{ text?: string }>;
  details?: { widened?: unknown };
};

/** Serve the pinned Vue grammar from the local gzip fixture; verify still checks its digest. */
function fixtureFetch(): typeof fetch {
  return (async () => {
    const bytes = gunzipSync(readFileSync(FIXTURE));
    // SAFETY: Node's fetch accepts a Uint8Array body at runtime; the DOM BodyInit union narrows it.
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

function offlineFetch(): typeof fetch {
  return (async () => {
    throw new Error("offline");
  }) as typeof fetch;
}

function mismatchFetch(): typeof fetch {
  return (async () => {
    const bytes = new TextEncoder().encode("not the pinned vue grammar");
    // SAFETY: Node's fetch accepts a Uint8Array body at runtime; the DOM BodyInit union narrows it.
    return new Response(bytes as unknown as BodyInit);
  }) as typeof fetch;
}

function reader(
  cacheRoot: string,
  fetchImpl: typeof fetch = fixtureFetch(),
  manifest?: GrammarManifest,
) {
  const { pi, getTool } = makeFakePiRegistry();
  regRead(pi, {
    spanProvider: createReadSpanProvider({
      cacheRoot,
      fetchImpl,
      ...(manifest === undefined ? {} : { manifest }),
    }),
  });
  return getTool("read") as {
    execute(
      callId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: unknown,
    ): Promise<ReadResult>;
  };
}

/** A pin whose digest names no shipped asset: the digest decides the cache file name, so a bumped
 *  entry can never be satisfied by the bundled `grammars/` copy and a fetch must answer instead. */
function unbundledManifest() {
  const entry = GRAMMAR_MANIFEST.vue!;
  return { vue: { ...entry, sha256: "00".repeat(32) } };
}

function plainReader() {
  const { pi, getTool } = makeFakePiRegistry();
  regRead(pi);
  return getTool("read") as ReturnType<typeof reader>;
}

function runRead(
  tool: ReturnType<typeof reader>,
  cwd: string,
  params: unknown,
): Promise<ReadResult> {
  return tool.execute("read-expansion-vue", params, undefined, undefined, {
    cwd,
    sessionManager: testSessionManager,
  });
}

function lines(result: ReadResult): string[] {
  return anchorRows(getText(result)).map((row) => row.slice(row.indexOf("│") + 1));
}

function notes(result: ReadResult): string[] {
  return getText(result)
    .split("\n")
    .filter((line) => line.includes("[widened "));
}

async function withRealGrammar(run: (cacheRoot: string) => Promise<void>): Promise<void> {
  const cacheRoot = await mkdtemp(join(tmpdir(), "pbe-vue-expansion-"));
  try {
    await run(cacheRoot);
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
}

const SFC_SOURCE = `<template>\n  <div class="app">{{ msg }}</div>\n</template>\n\n<script setup lang="ts">\nconst msg = 'hi'\n</script>\n\n<style scoped>\n.app { color: red; }\n</style>\n`;

describe("read expansion: Vue single-file-component sections", () => {
  it("pins the tree-sitter-vue-wasm package grammar and maps .vue files to it", () => {
    expect(GRAMMAR_MANIFEST.vue).toEqual({
      language: "vue",
      version: "0.1.0",
      url: "https://unpkg.com/tree-sitter-vue-wasm@0.1.0/tree-sitter-vue.wasm",
      sha256: "193c01119229352f1a772952e590b2ad59a75ee21eb7244433abdafdaacaea71",
    });
    expect(grammarLanguageForFile("App.vue")).toBe("vue");
  });

  it("widens a template probe to the template section", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("App.vue", SFC_SOURCE, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 2, limit: 1 }],
        });

        expect(lines(result)).toEqual([
          "<template>",
          '  <div class="app">{{ msg }}</div>',
          "</template>",
        ]);
        expect(notes(result)).toEqual(["[widened 2-2 -> 1-3, section template]"]);
        expect(result.details?.widened).toBeUndefined();
      });
    });
  });

  it("widens a script probe to the script section without parsing embedded TypeScript", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("App.vue", SFC_SOURCE, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 6, limit: 1 }],
        });

        expect(lines(result)).toEqual([
          '<script setup lang="ts">',
          "const msg = 'hi'",
          "</script>",
        ]);
        expect(notes(result)).toEqual(["[widened 6-6 -> 5-7, section script]"]);
      });
    });
  });

  it("widens a style probe to the style section", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("App.vue", SFC_SOURCE, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 10, limit: 1 }],
        });

        expect(lines(result)).toEqual(["<style scoped>", ".app { color: red; }", "</style>"]);
        expect(notes(result)).toEqual(["[widened 10-10 -> 9-11, section style]"]);
      });
    });
  });

  it("keeps a request spanning two SFC sections exact", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("App.vue", SFC_SOURCE, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 2, limit: 6 }],
        });

        expect(lines(result)).toEqual(SFC_SOURCE.split("\n").slice(1, 7));
        expect(notes(result)).toEqual([]);
      });
    });
  });

  it("selects a nested template fragment and keeps the section template label", async () => {
    const source = `<template>\n  <div class="app">\n    <template v-if="ok">\n      <span>{{ msg }}</span>\n    </template>\n    <p v-else>none</p>\n  </div>\n</template>\n`;
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Nested.vue", source, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 4, limit: 1 }],
        });

        expect(lines(result)).toEqual([
          '    <template v-if="ok">',
          "      <span>{{ msg }}</span>",
          "    </template>",
        ]);
        expect(notes(result)).toEqual(["[widened 4-4 -> 3-5, section template]"]);
      });
    });
  });

  it("returns the exact window for a malformed SFC whose root has an error", async () => {
    const source = `<template>\n  <div>x</div>\n</template>\n\n<style scoped>\n.a { color: red; }\n</style>\n</style>\n`;
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("Broken.vue", source, async ({ cwd, path }) => {
        const result = await runRead(reader(cacheRoot), cwd, {
          file: path,
          windows: [{ offset: 2, limit: 1 }],
        });

        expect(lines(result)).toEqual(["  <div>x</div>"]);
        expect(notes(result)).toEqual([]);
      });
    });
  });

  it("returns the exact pre-change bytes when no grammar can be obtained", async () => {
    await withRealGrammar(async (cacheRoot) => {
      await withTempFile("App.vue", SFC_SOURCE, async ({ cwd, path }) => {
        const params = { file: path, windows: [{ offset: 2, limit: 1 }] };
        const baseline = await runRead(plainReader(), cwd, params);

        for (const fetchImpl of [offlineFetch(), mismatchFetch()]) {
          const result = await runRead(
            reader(cacheRoot, fetchImpl, unbundledManifest()),
            cwd,
            params,
          );
          expect(getText(result)).toBe(getText(baseline));
          expect(notes(result)).toEqual([]);
        }
      });
    });
  });
});
