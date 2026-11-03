# ADR-0018. Host `fs/observed` Publication for the Built-in Write Guard

Date: 2026-11-03

## Status

Accepted

## Context

The host's `fs-observation-policy` only lets the built-in `write` replace an existing file after this session has observed it through `fs/observed`. The plugin shadows `read` and `edit` with its own tools, and those tools read and write through their own seams; they never touched the provider's write path. The live defect: after this plugin served a file, the built-in `write` still refused to overwrite it with "file has not been read", and re-reading could never clear it because the shadowed `read` published nothing. The plugin also needed to announce intent before it mutated a file so a mounted observation policy could see the write coming.

## Decision

`dsh/fs.ts` owns an observation channel (`createCtxFsObservations`). Every successful plugin `read`, `edit`, `undo_last_edit`, shell view and built-in write publishes `fs/observed` for the file paths it touched, exactly once per call and file, carrying the version the operation actually produced (a write re-stats after its bytes settle). A read that confirms the target is missing publishes `{ kind: "absent" }` before throwing, so the host can distinguish "seen missing" from "never seen". Before a plugin mutation, `dsh/tools/context.ts` dispatches `fs/write-intent` for each member; the built-in write dispatches the host's own intent.

Publication is fail-open by contract: a provider round-trip or listener that throws is caught, reported through the plugin's `warn` sink, and never changes the tool result. The channel is only built when a mounted `ctx.fs` provides `FsTarget`/`FsVersion` values; a local-only composition publishes nothing rather than fabricating an identity.

### Considered Options

- **Re-read through the provider before every built-in write** — rejected: it burns a full read on every write and cannot clear a state the provider never received.
- **Manufacture an `FsTarget`/`FsVersion` locally** — rejected: those values are provider-owned; a fabricated identity could authorize a write against an unrelated version.
- **Let publication failures fail the tool call** — rejected: observation is a host-policy precondition, not a mutation precondition; a broken listener must not turn a successful edit into a failure.
- **Publish only from the write hook** — rejected: a `read` is exactly the operation the guard asks about, and `edit`/`undo`/shell views serve the same files without the write hook.

## Consequences

- After a plugin `read`/`edit`/`undo`/shell view, a built-in `write` can replace the file again; the original live defect is gone.
- A failed publication leaves the host guard refusing the write (the safe direction), and the tool result is unchanged.
- `dsh/fs-observed.test.ts` pins the publish points, the absent arm, once-per-call-per-file dedupe and fail-open behavior; removing a publish point makes 4/10 fail.
- The global metrics observer and the pre-change baseline (`dsh/metrics/pre-w1-observed-baseline.json`) record the observed channel's call mix; `dsh/README.md` "Write hook" and "Metrics" describe both.
