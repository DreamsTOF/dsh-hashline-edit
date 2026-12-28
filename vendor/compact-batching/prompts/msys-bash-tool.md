Run a command in a fresh MSYS2 Bash shell on Windows. For long builds, installs or
test suites, set run_in_background: true. Await the launch, keep the returned jobId
and continue independent work immediately. A foreground command that runs past
about 30 seconds may also return a jobId. An awaitingApproval job is pending.
Do not relaunch it or treat a launch as success.

The host normally sends a completion notice. Do not immediately call job_output,
poll, sleep or attach a blocking wait to a parallel branch. Finish useful work and
let the program return so the notice can reach you. Use the notice's result when
sufficient. For missing output, call job_output with the same job_id and wait: false.
Use wait: true only when a required result blocks all remaining progress and you
must wait explicitly. Verify the final status before claiming success. Use job_kill
only to cancel a job that is no longer needed.

timeoutMs is an optional await threshold in milliseconds: a foreground command
that outlives it keeps running as a background job. Long tasks should set
run_in_background: true instead of relying on timeoutMs.

Paths: MSYS tools accept both /d/x and D:/x. Windows-native tools (node, python,
rg, git, java, mvn, psql, pnpm, docker, ...) need D:/x; the adapter rewrites path
arguments for known Windows-native tools automatically, but inside inline scripts
(node -e, python -c, heredocs) use D:/x or $(pwd -W). Pass workdir instead of using
cd. To run a script file, write it first and pass its Windows path inside command,
e.g. "D:/x.sh".

Encoding: stdout/stderr are decoded to UTF-8 (UTF-8/GBK/UTF-16 fallback). If output
is still garbled, use the pwsh tool or write the result to a file and read it.

Commands: unzip, diff, cmp, xxd and python3 are provided via shims; make may be
unavailable, so use the project's own build tool.

PowerShell: for Windows system management (processes, ports, services, registry,
scheduled tasks, launching GUI apps) use the pwsh tool. Do NOT embed
powershell -Command in msys_bash: bash expands $ and quotes. If unavoidable, wrap
the command in single quotes or run a .ps1 file with -File / -EncodedCommand.

Quoting: use single-quoted heredocs (<<'PY') for inline Python/Node; write complex
scripts to a file and run bash D:/x.sh or python D:/x.py.

Managed `$DSH_*` variables expose current harness environment facts. For truncated
output, use the reported spill path when available. Before any delete or move, verify
the resolved absolute target path is the intended one; never run it against a computed path
you have not checked. An unset variable expands to an empty string, so guard variables in such
paths with `${VAR:?}`. Commands may run under the file sandbox; a blocked file operation is a
policy denial, so do not retry another way.
