import { readFileSync } from "node:fs";

/**
 * Read an asset that ships inside this package.
 *
 * WHY this module sits one level below the package root: `new URL("../x", import.meta.url)` is
 * resolved from THIS file, so the root is one level up both in the source tree (`src/`) and in the
 * published bundle (`lib/index.js`), where every `src/` module is inlined and `import.meta.url` is
 * the bundle's own URL. A helper at any other depth would resolve correctly in one of the two and
 * silently miss in the other.
 *
 * @param relativePath - path from the package root, e.g. `grammars/typescript-...wasm`.
 * @returns the file's bytes, or undefined when it is absent (a partial install, a stripped build).
 */
export function readBundledAsset(relativePath: string): Uint8Array | undefined {
  try {
    return readFileSync(new URL(`../${relativePath}`, import.meta.url));
  } catch {
    // SAFETY: a missing or unreadable asset is "not bundled", never a failure: every caller has a
    // SAFETY: fallback (a cached copy, a fetch, or simply no parse) and must stay silent.
    return undefined;
  }
}
