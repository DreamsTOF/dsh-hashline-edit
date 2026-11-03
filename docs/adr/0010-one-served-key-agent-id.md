# ADR-0010. One Served Key: agent.id Across Read, Edit, Undo, and Shell

Date: 2026-11-03

## Status

Accepted

## Context

The core stores served rows and leases in a session-keyed table: `(session, file, anchor)` is the lookup that lets an edit resolve a line the read tool served earlier. The key is opaque to the core. dsh exposes two nearby identities: `exec.agent.id`, the agent identity that persists for the life of the tool-owning agent, and `exec.agent.session.id`, the host session object's own id. They are not interchangeable, and different host surfaces may materialize either one.

The failure mode is deceptively quiet. If the read path records leases under `agent.id` and a later edit or shell hook looks them up under `session.id`, the lookup finds no row, so the core correctly reports that the anchor was never served: `[MODEL] [E_UNKNOWN_ANCHOR]`. The content is unchanged and the anchor is real, but the model sees a never-served rejection and has no way to infer that the root cause is a host key mismatch. The same trap applies to a per-tool choice: read, edit, undo, and shell each deriving their own key would make anchors work only within the tool that served them.

## Decision

We will use exactly one served key across every read/write consumer: `String(exec.agent.id)`, resolved once at the dsh tool boundary.

1. **Central resolution.** `dsh/tools/context.ts` is the single mapping from a dsh execution to the upstream context. `resolveToolContext` returns `sessionKey: String(agent.id)` and `upstreamContext` exposes it through the core's `sessionManager.getSessionId()`; no tool derives a key independently.
2. **Same key in the shell path.** The `tools/post-execute` shell hook also reads `agent.id` directly from the execution's agent (`dsh/shell-hook.ts`), so a shell-served row is leased under the same key a following `edit` uses.
3. **Missing agent is a composition error.** If an execution carries no agent, the boundary throws the explicit composition error instead of minting a key. A minted key would make every lease lookup miss and would surface `E_UNKNOWN_ANCHOR` for a problem the model cannot fix.
4. **No fallback to `session.id`.** `session.id` is a host object identifier, not the served-session identity. It may appear in unrelated host plumbing, but it must never be passed as the core's session key.

### Considered Options

- **Use `exec.agent.session.id` as the core key** — rejected: it is a different identity from the agent that owns the tool; reads recorded under it did not resolve from the edit tool, producing the silent `E_UNKNOWN_ANCHOR` failure above. It also splits shell-view leases from edit leases.
- **Let each tool infer its own key from the execution context** — rejected: per-tool inference is exactly the divergence that makes a valid anchor appear never served. A single central mapping is testable and has one failure mode.
- **Mint a random or process key when no agent is present** — rejected: it turns a composition error into a misleading anchor miss and leaks an unusable lease namespace. Fail loud at the boundary instead.
- **Key by file path only** — rejected: separate sessions must not share leases, and the store schema is already session-keyed for that reason.

## Consequences

- Read → edit → undo and shell view → edit work without a re-read because every consumer addresses the same lease row.
- The regression is pinned in `dsh/shell-hook.test.ts` by deliberately using a different `session.id` from the agent id: a per-tool key would make the following edit fail with a never-served rejection.
- All tools on one agent share the same served state. That is intended; two agents remain isolated even when they operate on the same file.
- Hosts that expose only a session object and no agent id cannot use the hashline tools; this is explicit rather than hidden behind an unreliable fallback.
