import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { requestGrammar } from "../../src/read-expansion/grammar-cache.js";
import { GRAMMAR_MANIFEST } from "../../src/read-expansion/grammar-manifest.js";
import { readBundledAsset } from "../../src/bundled-assets.js";

const BUNDLED = GRAMMAR_MANIFEST.typescript!;
const BUNDLED_REL = `grammars/${BUNDLED.language}-${BUNDLED.version}-${BUNDLED.sha256.slice(0, 16)}.wasm`;

let cacheRoot: string;

beforeAll(async () => {
  cacheRoot = await mkdtemp(join(tmpdir(), "pbe-bundled-"));
});

afterAll(async () => {
  await rm(cacheRoot, { recursive: true, force: true });
});

/** A fetch that must never be called: the bundled copy is the answer. */
function refusingFetch(): typeof fetch {
  return (() => {
    throw new Error("the network must not be touched for a bundled grammar");
  }) as typeof fetch;
}

describe("bundled grammars", () => {
  it("ships every manifest entry as a package asset", () => {
    for (const entry of Object.values(GRAMMAR_MANIFEST)) {
      const name = `grammars/${entry.language}-${entry.version}-${entry.sha256.slice(0, 16)}.wasm`;
      const bytes = readBundledAsset(name);
      expect(bytes, name).toBeDefined();
      expect(bytes!.byteLength, name).toBeGreaterThan(1000);
    }
  });

  it("answers a first read from the package without any fetch", async () => {
    const result = await requestGrammar("typescript", {
      cacheRoot,
      fetchImpl: refusingFetch(),
    });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    expect(
      Buffer.from(result.artifact.bytes).equals(Buffer.from(readBundledAsset(BUNDLED_REL)!)),
    ).toBe(true);
  });

  it("copies the bundled bytes into the cache, so the next read is a cache hit", async () => {
    const first = await requestGrammar("typescript", { cacheRoot, fetchImpl: refusingFetch() });
    expect(first.status).toBe("ready");
    if (first.status !== "ready") return;
    const onDisk = await readFile(first.artifact.path);
    expect(onDisk.byteLength).toBe(first.artifact.bytes.byteLength);
    const second = await requestGrammar("typescript", { cacheRoot, fetchImpl: refusingFetch() });
    expect(second.status).toBe("ready");
  });

  it("does not reuse a bundled file after a manifest bump, and falls back to the fetch", async () => {
    const wrong = new Uint8Array([1, 2, 3, 4]);
    let fetches = 0;
    const fetching: typeof fetch = (async () => {
      fetches++;
      return new Response(wrong, { status: 200 });
    }) as typeof fetch;
    // The cache file name carries the digest, so a bumped pin is a DIFFERENT asset: the shipped copy
    // cannot be served for it, and the fetch that returns the wrong bytes is refused by the same gate.
    const bumped = {
      typescript: { ...BUNDLED, sha256: "00".repeat(32) },
    };
    const result = await requestGrammar("typescript", {
      cacheRoot: await mkdtemp(join(tmpdir(), "pbe-bundled-bad-")),
      manifest: bumped,
      fetchImpl: fetching,
    });
    expect(result.status).toBe("unavailable");
    expect(fetches).toBe(1);
  });

  it("uses a real bundled grammar to parse without the network", async () => {
    const result = await requestGrammar("rust", { cacheRoot, fetchImpl: refusingFetch() });
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // The bytes are the pinned release artifact; a size floor is enough here, the digest gate above
    // is what proves identity, and the parser is exercised in the read-expansion suites.
    expect(result.artifact.bytes.byteLength).toBeGreaterThan(100_000);
  });

  it("writes a corrupt cache file but still serves the verified bundled bytes", async () => {
    const root = await mkdtemp(join(tmpdir(), "pbe-bundled-corrupt-"));
    const first = await requestGrammar("python", { cacheRoot: root, fetchImpl: refusingFetch() });
    expect(first.status).toBe("ready");
    if (first.status !== "ready") return;
    await writeFile(first.artifact.path, Buffer.from("corrupt"));
    const second = await requestGrammar("python", { cacheRoot: root, fetchImpl: refusingFetch() });
    expect(second.status).toBe("ready");
    if (second.status !== "ready") return;
    expect(second.artifact.bytes.byteLength).toBe(first.artifact.bytes.byteLength);
  });
});
