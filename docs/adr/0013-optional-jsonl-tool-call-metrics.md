# ADR-0013. Optional JSONL Tool-Call Metrics

Date: 2026-11-03

## Status

Accepted

## Context

The fork needs comparable measurements of token cost, first-attempt success, and p95 latency across milestones. Putting those facts in SQLite would add a schema to the served-state store, a write to every tool call, and a migration problem for an observability concern that is not part of the semantic core. Logging them to the terminal would pollute the model's channel and the operator's UI.

The measurement must also be optional. A production composition that does not set a metrics path should pay no measurable cost, and a telemetry failure must never fail an edit, read, or undo.

## Decision

We will record tool-call metrics through an optional, environment-gated JSONL sink.

1. **Environment gate.** `DSH_HASHLINE_METRICS` names the JSONL file. `metricSinkFromEnv` returns `undefined` when it is unset or blank; the dsh plugin creates the sink once per plugin install and passes `createToolMetrics(sink)` through the optional `metrics` field of `ToolDependencies`.
2. **Zero-overhead default.** Every tool checks `deps.metrics` before starting a timer or allocating event facts. When no sink is configured, the tool path pays one undefined check and never reaches `dsh/metrics/instrument.ts`. The shell hook emits a `shell_view` event only when it actually rewrites a result; a pass-through emits nothing.
3. **Event shape.** One line per event records `ts`, `tool` (`read`, `edit`, `undo_last_edit`, `write`, or `shell_view`), `ok`, `durationMs`, optional `session` and `path`, the first `E_*`/`W_*` code, and the exact counts the tool already holds (`fileLines`, `servedLines`, `changedLines`, `charsIn`, `charsOut`). Character counts are exact; token estimation belongs to the offline summarizer so the reporting ratio is not frozen into the event stream.
4. **Fail-open writes.** `createJsonlSink` creates the parent directory and appends one JSON object per line with `appendFileSync`. A write failure disables the sink, reports the error through the plugin logger, and never propagates into the measured tool call. Telemetry is observability, not a tool precondition.
5. **No store coupling.** Metrics do not add a SQLite table, a migration, or a store lock. The sink is a host-local path; a deployment may rotate or delete it outside the tool process.

### Considered Options

- **A SQLite table beside the served-state store** — rejected: it adds schema and migration work to the core store, serializes telemetry through the store's lock, and couples an optional observability feature to snapshot semantics.
- **Always-on file or console logging** — rejected: unconfigured deployments should not pay I/O or emit noise, and the model's channel is not a telemetry sink.
- **An OpenTelemetry-style dependency** — rejected: it adds a runtime dependency and lifecycle surface for a small local measurement need.
- **No metrics at all** — rejected: the baseline needs measurable token, success, and latency facts to compare milestones.

## Consequences

- A configured deployment gets a simple, append-only JSONL stream that can be summarized offline; no schema changes are required.
- The default path stays allocation- and I/O-free for metrics; the cost is the branch that checks the optional dependency.
- Writes are synchronous when enabled and run on the tool-call path; a slow or failing filesystem disables the sink rather than delaying or failing the tool.
- Events describe tool-call facts, not token counts; token estimates remain a reporting decision in the summarizer.
- Implementation: [`dsh/metrics/events.ts`](../../dsh/metrics/events.ts) and [`dsh/metrics/instrument.ts`](../../dsh/metrics/instrument.ts).
