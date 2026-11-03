# ADR-0014. UTF-8 Only: Remove the Multi-Encoding Governance

Date: 2026-11-03

## Status

Accepted

## Context

M1 introduced a VS Code-style encoding model on top of the UTF-8 core: an explicit `read({ encoding })` hint, BOM sniffing, a strict-UTF-8 admission step, an `autoGuessEncoding` gate with a Top-3 candidate preview, a version-gated per-target encoding memo, a save-side codec (`encodeForSave`) and a staging bridge that decoded `edit`/`undo_last_edit` members to UTF-8 before the core ran and re-encoded them after commit. That model assumed a workload of legacy code pages (GBK, Big5, Shift_JIS, EUC-KR, Windows-1251, ISO-8859-1) and UTF-16 files.

The daily workload is not that. The host's own built-in `write` speaks UTF-8, the model reads and writes UTF-8, and the multi-encoding surface earned its keep only on rare files while adding a codec dependency, a per-target state machine, an `edit`/`undo` staging bridge, and a class of retry turns caused by wrong-hint decodes and degraded saves. The maintainer decision (2026-11-03) is to keep UTF-8 only and to make a non-UTF-8 file a model-facing refusal that asks the user how to handle it.

## Decision

The dsh host reads and writes UTF-8 only. `decodeUtf8Strict` (`src/file-content/detection.ts`) is the one admission: a leading UTF-8 BOM (`EF BB BF`) is stripped, then the bytes must pass a fatal UTF-8 decode. A non-UTF-8 target is refused with `E_UNSUPPORTED_FILE` whose description contains the file path and the instruction to ask the user how to handle the file.

We will delete `dsh/encoding.ts`, `dsh/encoding-bridge.ts` and the three encoding suites; remove the `read` schema's `encoding` parameter, the auto-guess gate, the Top-3 preview, the encoding-state memo, the save-side re-encode, the lossy-degrade warning, and the `edit`/`undo_last_edit` staging bridge. `edit` and `undo_last_edit` use the core's own UTF-8 path; a file whose bytes do not round-trip UTF-8 is still refused there (`E_LOSSY_TEXT`). `iconv-lite` leaves `package.json`, the lockfile and the bundle externals.

### Considered Options

- **Keep the full encoding governance** — rejected: it is a second, process-local state machine over every mutation, it pulls a codec dependency, and its failure modes (wrong hint, degraded save) are exactly the retry turns this fork is trying to remove.
- **Keep the explicit hint but drop auto-guess and the memo** — rejected: a legacy code page still needs decode/encode around the UTF-8-only core, so the staging bridge and its version gating stay. Half a codec is the same complexity as a full one.
- **Silently auto-detect and convert** — rejected: a wrong guess writes lossy bytes into the user's file; refusing and asking the user is the only fail-safe direction.

## Consequences

- A non-UTF-8 file cannot be read or edited here. The refusal names the path and tells the model to ask the user; converting the file with an external tool is a user decision.
- UTF-16/UTF-32 BOMs are still named by kind detection (`UTF-16LE encoded text`, …) inside the refusal, so the model sees what the bytes are even though they are not decoded.
- A UTF-8 BOM file round-trips byte-for-byte: the BOM is stripped at admission and re-attached by the core's own write path.
- The package and bundle lose `iconv-lite`; the host layer no longer has an encoding module or bridge to keep in sync with the core.
- `README.md` "Encoding: UTF-8 only", `dsh/README.md` "UTF-8 admission", `GLOSSARY.md`'s host-layer entry, and ADR-0012's read-port wording describe the new contract. The superseded promises (GBK round-trip, UTF-16LE BOM retention, Top-3 preview, `read({ encoding })`) are deleted.
