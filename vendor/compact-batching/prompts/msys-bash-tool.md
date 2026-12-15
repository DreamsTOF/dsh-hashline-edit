Run a command with the bundled MSYS2 bash on Windows. Each call is a fresh shell; pass
workdir instead of using cd. To run a script file, write it first and pass its path
inside command as a Windows path such as "D:/x.sh"; a "/d/x" form is not a mount on
every MSYS2 install. For a command expected to take long — builds, installs, test
suites (cargo build, npm install) — pass run_in_background: true up front so it never
holds the program. Anything that ends up in the background answers with the job id
alone: a run_in_background call, a foreground command still running after about 30
seconds (it is kept as its background job and the call returns its id), and a
sandbox escalation (the approval is asked in the background). The id is the whole
result — output, approval outcome and exit status all come from job_output
(wait: true with timeout_ms to block until it settles), or end it with job_kill. Managed `$DSH_*`
variables expose current harness environment facts. Long output is truncated to its tail;
the full stream is saved to a file whose path is reported. Before any delete or move, verify
the resolved absolute target path is the intended one; never run it against a computed path
you have not checked. An unset variable expands to an empty string, so guard variables in such
paths with `${VAR:?}`. Commands may run under the file sandbox; a blocked file operation is a
policy denial, so do not retry another way.
