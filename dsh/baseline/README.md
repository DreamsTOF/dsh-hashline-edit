# Baseline — M0

Captured 2026-11-02 on the target platform (Windows is the only supported environment).

| Field | Value |
| --- | --- |
| Platform | `win32 x64` |
| Node | `26.12.1` |
| pnpm | `12.0.0` |
| Upstream cursor | `673964c568a304ef2dcc71b4bf7b631c46616ffb` (`pi-better-edit@v2.16.0`) |

## Gate

```sh
pnpm test:win
```

`vitest.config.windows.ts` excludes twelve POSIX-only suites by file (bash view,
pi-lens hygiene, python3-gated release tooling, path-separator scanners, and the
200s VACUUM test). The exclusion list and its reasons live in the config; the
list must shrink as M4 replaces the bash view with the pwsh view.

## Reference run (not the gate)

`pnpm test` runs the untouched upstream suite. On Windows it reports the
POSIX-only failures that motivated the gate; the numbers are recorded in
`m0.json` as `upstreamFullSuite` so later milestones can show the delta.

## Behaviour metrics

The JSONL sink and summarizer are in `dsh/metrics/`:

```sh
# opt in per process
DSH_HASHLINE_METRICS=C:/tmp/hashline-events.jsonl <run the tool>

# aggregate
node dsh/metrics/summary.ts C:/tmp/hashline-events.jsonl --out C:/tmp/summary.json
```

Behaviour numbers (token volume, first-attempt success, p95 latency) start at
M1, when the dsh adapter can drive the tools. M0 records only the build/test
baseline.
