# ADR-0038: msys_bash Command Adapter — Command-Aware Paths, Raw-Byte Output and Child-Only Environment

Date: 2026-12-28

## Status

Accepted — amends [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) (the configuration surface: adds the volatile `msysAdapter` key), and relates to [ADR-0014](0014-utf8-only-remove-multi-encoding-governance.md) (file admission stays UTF-8-only; this record decodes shell output bytes only), [ADR-0037](0037-output-format-native.md) (output format is orthogonal), [ADR-0001](0001-content-addressed-line-identity-cas-mvcc.md) (sandbox path mapping) and [ADR-0011](0011-shell-view-pwsh-alignment-value-rewrite.md) (shell views).

## Context

The vendored MSYS2 `msys_bash` tool failed 1,578 of 28,856 calls (5.47%) in the measured corpus, and 1,402 calls (4.9%) returned text containing U+FFFD. The failures clustered around a small set of mechanics rather than the tasks themselves:

- **Path semantics split.** The child runs with `MSYS_NO_PATHCONV=1` and `MSYS2_ARG_CONV_EXCL=*`, so MSYS tools accept both `/d/x` and `D:/x`, but Windows-native executables (`node`, `python`, `rg`, `git`, `java`, `mvn`, `psql`, `pnpm`, `docker`, ...) read `/d/x` as `D:\d\x` — a real shadow directory `D:\d\dsh-pulgn` existed on the measured host — and `node /c/...` failed with `Cannot find module 'C:\c\...'`.
- **Encoding loss.** Bash printed UTF-8, while Python and Windows PowerShell printed GBK/cp936. The host subprocess collected output by decoding raw bytes as UTF-8, so GBK became U+FFFD before the tool renderer ever saw it.
- **Missing or shadowed commands.** `unzip` (56), `diff` (55), `cmp` (23), `xxd` (6), `redis-cli` (5) and `corepack` (4) were absent; `python3` resolved to the WindowsApps stub; `make` was missing; Oracle DB and an unrelated `msys64\mingw64\bin` leaked into `PATH`.
- **Parameter schema friction.** 116 calls failed `INVALID_ARGS` on `timeoutMs` (90), `timeout` (20), `timeout_ms` (5) and `timeouteMs` (1); a handful of `workdir` calls used `/tmp` or `/cygdrive/f/...`, which the legacy `toWindowsPath` refused.
- **PowerShell inside bash.** 721 calls invoked `powershell` inside a bash string (84 failed, 11.65%): bash ate `$env:` expansions and quoting was fragile. The host's native `tool-pwsh` was historically present in the compact-batching preset and later removed; restoring that visibility is owned by another plugin, not by this repository. On Windows, `powershell` inside MSYS2 resolves to Windows PowerShell 5.1 while `pwsh` resolves to PowerShell 7, so those calls ran 5.1 even where 7 was installed.

The host `dsh-subprocess-local` supports `stdout: 'pipe'` / `stderr: 'pipe'`, exposing raw `Readable` streams, so the tool can collect bytes itself instead of relying on the host's UTF-8-only collector. `TextDecoder('gbk')` is available in the supported Node runtime.

## Decision

We add one command adapter owned by this plugin (`dsh/msys/`), mounted into the vendored `msys_bash` executor through a live config hook, and gated by one volatile row-config key `msysAdapter` (default `true`). With the adapter off, the executor keeps its legacy path handling and host-collected UTF-8 streams.

1. **Keep `MSYS_NO_PATHCONV=1` and `MSYS2_ARG_CONV_EXCL=*`.** MSYS runtime conversion is all-or-nothing and mangles URLs, regular expressions and single-letter flags such as `taskkill /F`. Conversion happens in JavaScript, before `sandbox.confine(argv, ...)`, so the sandbox still sees the final argv. MSYS tools accept Windows-form paths, so the converted form is the common denominator.
2. **Convert only Windows-native executables, only where the tool reads a path.** `dsh/msys/command-parser.ts` is a fail-open bash-lite parser: words with spans, quote style and a dynamic flag; assignments; redirections; heredoc bodies; `$(...)`, backticks and `<(...)`/`>(...)` nested commands; `bash -c` scripts are parsed recursively. `dsh/msys/windows-tools.ts` classifies the executable (static table, then PATH resolution; inside the prepared MSYS prefix means MSYS, an outside `.exe`/`.cmd`/`.bat`/`.com`/`.ps1` means Windows-native, unresolved means untouched) and carries a per-tool rule table for positional paths, path flags, path lists, `--flag=path`, `-Dkey=path` (Maven), `host:container` volumes (Docker), prefix flags (`-I/dir`) and remote `scp` targets. Inline code (`node -e`, `python -c`, `bash -c`, `psql -c`, `powershell -Command`, `cmd /c`), patterns (`rg` first positional, `git -m`, `git --grep`, `gcc -D`), dynamic words (`$VAR`, command substitutions), URLs and single-letter flags are never rewritten. The executable word of a `powershell` invocation is the one deliberate rewrite (decision 10). Any parse error leaves the command byte-for-byte untouched.
3. **Map POSIX paths through the prepared prefix, and resolve workdirs up front.** `dsh/msys/path-map.ts` maps `/x/...` and `/cygdrive/x/...` to `X:/...` only when drive `X:` exists, maps `/tmp`, `/home`, `/usr`, `/etc`, `/var` and `/` through the prepared payload prefix, and maps `~/` and `~/...` to the real profile. `workdir` accepts Windows paths, drive paths, `/cygdrive/...`, the MSYS mount points, `~/...` and paths relative to the session directory; a missing directory fails before spawn with `INVALID_ARGS` naming the accepted forms.
4. **Collect raw bytes and decode with a strict fallback chain.** When the adapter is active, the executor spawns with `stdout: 'pipe'` and `stderr: 'pipe'`, attaches a `ByteCollector` per stream, and feeds both foreground results and background job readers from the collector. The collector retains the tail up to the output cap, spills complete output to a private temp file lazily (dropping the spill when it would exceed the spill cap), exposes absolute byte offsets and `lossy`, aligns truncated reads to UTF-8 character boundaries, and decodes with `decodeBytes`: UTF-8 BOM, UTF-16LE/BE BOM, strict UTF-8, strict GBK, then non-fatal UTF-8 marked `mixed`. The result carries an optional `encoding` field and one `[output decoded from ...]` line when it is not UTF-8. The legacy collect mode is unchanged when the adapter is off.
5. **Pin child-only encoding variables and curate the child PATH.** `dsh/msys/env.ts` sets `PYTHONIOENCODING=utf-8` (not `PYTHONUTF8=1`, which would change Python's default file encoding), `LC_MESSAGES=C` (ASCII database diagnostics), `PGCLIENTENCODING=UTF8`, and appends UTF-8 JVM flags to `MAVEN_OPTS` without overwriting caller values. It prepends the shim directory and the prepared `root/bin`, drops the Oracle DB home and `C:\msys64\mingw64\bin` entries, collapses case-insensitive duplicates and keeps WindowsApps behind the `python3` shim. Only the child environment is touched; `HOME`/`USERPROFILE` pinning and the proxy overlay keep their order (msys env → HOME → restricted runtime env → proxy overlay → adapter env).
6. **Materialize missing-command shims under the DSH home.** `dsh/msys/shims.ts` writes `python3`, `python3.cmd`, `unzip` (over `bsdtar`), `diff` (over `git diff --no-index` with `cygpath -w`), `cmp` + `cmp-shim.mjs` (Node), `xxd` (over `od`) and `make` (over `mingw32-make`, exit 127 otherwise) into `<dshHome>/dsh-compact-batching/msys-shims/v1`, guarded by a version file and atomic renames. The materializer is idempotent, tolerates failure by returning `undefined`, and never changes the payload archive or global environment.
7. **Accept timeout aliases and normalize the parameter surface.** `timeoutMs` is an optional foreground await threshold, clamped to `[1000, 600000]`; `timeout` and `timeout_ms` are accepted as aliases; unknown keys are still rejected, but the error lists every accepted key. `timeoutMs` overrides `promoteAfterMs` only for the foreground await/promote threshold; background runs ignore it. The output schema only gains optional `encoding` and `hints`.
8. **Render actionable hints.** The adapter adds `[hint: powershell rewritten to pwsh (PowerShell 7); ...]` when it rewrote a `powershell` invocation, `[hint: powershell kept as Windows PowerShell 5.1 because pwsh (PowerShell 7) is not on PATH; ...]` when it could not, `[hint: pwsh invoked inside bash; ...]` when only `pwsh` was called, and `[hint: inline script uses a POSIX path; ...]` when inline code contains a drive path. The tool description (`vendor/compact-batching/prompts/msys-bash-tool.md`) is a plain bash tool description — fresh MSYS2 Bash, `workdir`, background jobs, sandbox safety — and stays under a third of the prose it replaced. The adapter absorbs every Windows difference (path conversion, encoding, `powershell` → `pwsh`, shims), so the model is unaware of the handling rules.
9. **One kill switch, read live.** `Config` adds `msysAdapter: boolean` (default `true`, volatile); `compact-tools.ts` exposes the adapter through `liveConfig.msysAdapter` as a getter, like `bashProxyEnv`. Turning it off restores legacy workdir mapping and host collection while the vendored hook points and prompt update remain.
10. **Rewrite `powershell` to `pwsh` (PowerShell 7).** When the child PATH resolves `pwsh` (including a Microsoft Store app-execution alias, which `lstat` sees where `existsSync` gets EACCES), the adapter rewrites the executable word of every `powershell` / `powershell.exe` invocation — bare, quoted, absolute-path, wrapped by `env`/`timeout`/..., or inside `bash -c` and `$(...)` — to `pwsh`; the arguments are classified by the `pwsh` rule and the rest of the command is untouched. The rewrite is fail-open: without a resolvable `pwsh` the command stays `powershell` and the hint says why. `pwsh` itself, dynamic words (`$PS`), argument positions (`where powershell`) and `cmd /c` inline scripts are never rewritten.
11. **Explicit non-goals.** This repository does not implement a `pwsh` tool and does not modify `dsh-compact-batching` or any file under the user's `~/.dsh` configuration. The visibility of the host's native `tool-pwsh` in compact-batching sessions is handled by another plugin.

## Considered Options

- **Restore MSYS global argument conversion** — rejected: it rewrites URL paths, regex patterns and single-letter switches, and has no knowledge of which argument is a path.
- **Convert paths for every tool, including MSYS tools** — rejected: MSYS tools accept both forms; rewriting them adds risk with no benefit (and breaks MSYS-specific flags and globs).
- **Keep host collection and post-process UTF-8 text** — rejected: once the host decodes GBK bytes as UTF-8, the original bytes are gone and U+FFFD is unrecoverable.
- **Use `PYTHONUTF8=1`** — rejected: it changes Python's default file encoding and can alter programs' behavior; `PYTHONIOENCODING=utf-8` fixes stdio only.
- **Put shims on the user's global PATH or edit `~/.dsh` config** — rejected by the user's constraints; the child PATH is the only surface, and the shim directory is plugin runtime data.
- **Implement a `pwsh` tool here or change the compact-batching preset** — rejected: the user's other plugin owns that shadowing change; this repository owns only the `msys_bash` adapter and its routing prompt.
- **Leave `powershell` alone and only hint at PowerShell 7** — rejected: the measured calls kept running 5.1; a hint does not change which engine executes the command.
- **Rewrite `powershell` to `pwsh` unconditionally** — rejected: a machine without PowerShell 7 would fail the command; gating on the child PATH keeps the rewritten command runnable.
- **Reject unknown timeout spellings strictly** — rejected: 116 measured calls failed on near-miss timeout keys; accepting the two documented aliases and listing accepted keys removes the friction without widening the schema arbitrarily.

## Consequences

### What becomes easier

- `node /d/x`, `python /c/x`, `rg pattern /d/x`, `git -C /d/repo`, `mvn -f /d/pom.xml -D...=/d/out`, `java -cp /d/a;/d/b`, `docker -v /d/x:/data` and `bash -c 'node /d/x'` work without the model rewriting paths per executable.
- GBK and UTF-16 output from Python, PowerShell, psql and javac is decoded losslessly for both foreground results and background job reads, with the encoding named in the result.
- `timeout`, `timeout_ms` and `timeoutMs` are accepted; `/tmp`, `/home`, `/cygdrive/...` and `~/...` workdirs resolve before spawn; missing commands (`unzip`, `diff`, `cmp`, `xxd`, `python3`, `make`) resolve through child-only shims.
- PowerShell calls inside `msys_bash` run on PowerShell 7 (`pwsh`) without the model changing its command; the prompt and hints still steer system administration to the native `pwsh` tool and inline scripts toward Windows paths, while the adapter fails open on anything it cannot parse (including a missing `pwsh`).

### Costs and risks

- The adapter adds one parser pass and executable classification per command; classification results are cached and parsing is linear, so the expected cost is far below the 5 ms budget.
- The parser is a bash-lite subset: unusual constructs (heredocs inside command substitutions, dynamic executable names, aliases/functions) are left untouched rather than guessed. This is deliberate fail-open behavior.
- Path conversion is table-driven: a new Windows-native tool whose positional arguments are not paths may need a rule entry; unknown tools default to converting only path-looking positionals.
- `LC_MESSAGES=C` changes child diagnostic language to English for tools that honor it; the alternative (GBK mojibake) was worse.
- Pipe collection moves tail/spill semantics into this plugin; the collector is covered by unit tests and the foreground/job integration tests, but host subprocess behavior remains a dependency.
- The shim directory lives under `<dshHome>/dsh-compact-batching/msys-shims/v1`; changing a generated script requires bumping the version constant so existing directories are rewritten.

## References

- Design and measurements: [docs/spec/msys-bash-root-fix.md](../spec/msys-bash-root-fix.md), evidence in `.tmp/bash-failure-analysis.json` and `.tmp/bash-failure-deep.json`.
- [ADR-0036](0036-bare-only-served-rows-and-remove-graph-diagnostics.md) — configuration surface amended by `msysAdapter`.
- [ADR-0037](0037-output-format-native.md) — orthogonal output-format key.
- [ADR-0014](0014-utf8-only-remove-multi-encoding-governance.md) — file admission remains UTF-8-only; this record governs shell output bytes only.
- [ADR-0001](0001-content-addressed-line-identity-cas-mvcc.md) — sandbox path mapping; conversion runs before `sandbox.confine`.
- Implementation: `dsh/msys/adapter.ts`, `command-parser.ts`, `path-map.ts`, `windows-tools.ts`, `env.ts`, `encoding.ts`, `collector.ts`, `shims.ts`, `index.ts`; `dsh/compact-tools.ts`; `dsh/index.ts`; `vendor/compact-batching/lib/msys-bash.js`; `vendor/compact-batching/prompts/msys-bash-tool.md`; tests in `test/msys/`.
