# diagnostics guidelines

- Prefer `diagnostics` over re-reading a build log: one call turns a compiler's or linter's errors and warnings into anchored rows for the files it names.
- Every block is served as `HASH│content` rows (each prefixed by a display-only line-number gutter) and is therefore already read: fix the file with those anchors instead of reading it again.
- The row a diagnostic points at is named in the header above its block (`— path:line:col`); the rows stay byte-identical to a `read` page, so the marker never appears inside them.
- `tool` picks the toolchain: `cargo-check` and `cargo-clippy` for Rust, `tsc` for TypeScript. Run it from — or pass `cwd` as — the directory the toolchain expects: the cargo workspace root, or the one holding `tsconfig.json`.
- Narrow the report with `maxDiagnostics` and widen each snippet with `contextLines` (1-10) rather than reading a whole file around one error.
- A result that reports a missing toolchain, a missing `tsconfig.json` or no parseable output is guidance, not a failure: fix the invocation or ask the user how the project is built instead of retrying blindly.
