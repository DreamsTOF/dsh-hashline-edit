Run a bash command (`bash -c`) in MSYS2 Bash on Windows. Fresh shell each call;
pass `workdir` instead of `cd`. Long tasks: `run_in_background: true`, keep the jobId,
continue other work and use the completion notice — do not poll. Sandbox denial is a
policy refusal, not to be bypassed. Guard delete paths with `${VAR:?}`.
