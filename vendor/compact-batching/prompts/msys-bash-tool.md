Execute a bash command (`bash -c`) in MSYS2 Bash on Windows and return its stdout/stderr.
Each call runs in a fresh shell; pass `workdir` instead of using `cd`. Managed `$DSH_*`
variables expose current harness environment facts. Provide `description` before
`command`. For long builds or tests set `run_in_background: true`; keep the jobId,
continue other work, and use the completion notice — do not poll. Commands may run under
a file sandbox: a blocked file operation is a policy denial — do not retry another way.
Before any delete or move, verify the resolved absolute target path; an unset variable
expands to an empty string, so guard such paths with `${VAR:?}`.
