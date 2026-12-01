# codegraph guidelines

- Prefer `codegraph_explore` over grep/find for structural questions — architecture, a flow from X to Y, where a symbol lives, what would break — whenever the workspace has a `.codegraph` index: one call returns the relevant source plus the call paths a text search cannot follow.
- Source returned by `codegraph_explore`, `codegraph_node` and `codegraph_context` is served as `HASH│content` rows (each prefixed by a display-only line-number gutter) and is therefore already read: edit it with the anchors it shows instead of reading the file again.
- Use `codegraph_search`, `codegraph_callers`, `codegraph_callees`, `codegraph_impact` and `codegraph_implementations` for one-hop follow-ups; they return locations only, so call `codegraph_node` when a body is needed.
- A call that reports no `.codegraph` index means the workspace is not indexed: do not index it yourself, ask the user first (`codegraph init` in the repository root).
- The `.codegraph` index is derived state: when a call reports stale or empty results, `codegraph sync` in the project root refreshes it.
- Served rows stay editable for the rest of the session while the file is unchanged: anchor leases survive later edits (unchanged lines keep their anchors, changed lines come back with fresh ones), so chain edits without re-reading. An external write to the file, or a different session, invalidates them — a refusal returns the current rows as a fresh serve; the display-only line-number gutter is never part of an anchor.
