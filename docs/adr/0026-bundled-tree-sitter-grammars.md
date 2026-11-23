# ADR-0026 — Ship Every Tree-Sitter Grammar Inside the Package

Date: 2026-11-23

## Status

Accepted

## Context

Read expansion parses a file to widen a read to its enclosing block. The grammars were fetched on
first use, digest-pinned against a committed manifest (`src/read-expansion/grammar-manifest.ts`) and
cached under the state root. That kept the tarball small (521 kB) and one lazy `fetch` cold.

Two costs turned out to dominate. A first read in a fresh profile waits on a network round trip to
GitHub releases, which fails outright behind a proxy that does not proxy Node's `fetch`, on an
air-gapped host, or when GitHub is unreachable — and the degradation is silent: the read simply does
not widen, so the user sees a narrower window with no explanation. The second cost is that
post-edit syntax health (`docs/adr/0027-post-edit-syntax-health.md`) has the same requirement in a
hotter path: an edit must not wait milliseconds, let alone seconds, for a download.

## Decision

All seven pinned grammars ship in the package under `grammars/`, named
`<language>-<version>-<sha256[0..16]>.wasm` — the same naming the cache uses, so one function derives
both paths. `requestGrammar` resolves in this order: verified cache file, then the bundled asset,
then the lazy fetch.

The bundled bytes are verified against the manifest digest exactly like fetched bytes: a truncated
download during publish, a hand-edited file in a repack, or a stale artifact must never reach the
parser. A manifest bump renames the cache file AND the asset, so a shipped copy can never satisfy a
new pin — a miss falls through to the fetch that the pin implies.

`src/bundled-assets.ts` resolves `<package root>/grammars/<name>` from `import.meta.url`. It sits one
level below the package root on purpose: that depth is correct in the source tree (`src/`) and in the
published bundle (`lib/index.js`, where every `src/` module is inlined and `import.meta.url` is the
bundle's own URL). A helper at any other depth would resolve in one world and silently miss in the
other.

## Consequences

- A first read parses offline and immediately; the fetch remains only as the fallback for a language
  that enters the manifest before it enters the tarball.
- The package grows from ~521 kB to ~1.1 MB packed (~7.2 MB unpacked): five megabytes of wasm
  compress well, and this is a developer tool installed once.
- `test/tools/read-expansion-{vue,java}.test.ts` could no longer simulate "no grammar" by making the
  fetch fail, because the bundled copy now answers. They degrade through a bumped-digest manifest
  instead, which is the honest way to express "this pin has no asset".
