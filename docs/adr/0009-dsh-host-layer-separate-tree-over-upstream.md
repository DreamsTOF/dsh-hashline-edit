# ADR-0009. dsh Host Layer as a Separate Tree over the Upstream Semantic Source

Date: 2026-11-03

## Status

Accepted

## Context

`pi-better-edit` is the semantic source for the hashline core: its `src/**` tree contains the line-identity model, the read/edit/undo engines, the SQLite store, and the tests that pin their behavior. The dsh fork needs the same semantics behind a different host surface: Cordis plugin registration, `ctx.fs`, the dsh tool registry, sandbox policy, prompt injection, and shell post-execute hooks. Those host services do not exist in pi, and the pi extension entry (`index.ts`) must not be loaded by dsh.

Two directions were available. A semantic port would re-express the core against dsh-native services, section by section, and maintain a second implementation and test suite. A separate host tree would keep upstream as the base and add only the adapter that dsh needs. The fork targets Windows only, and the upstream history must remain available as the source of truth for future semantic changes.

## Decision

We will keep upstream history and `src/**` as the semantic source, and add the dsh host layer as a separate `dsh/` tree over it. `dsh/` is owned by this fork, is never merged from upstream, and is never merged back into `src/`; semantic changes travel upstream first. The branch follows the upstream cursor recorded in [`dsh/UPSTREAM.md`](../../dsh/UPSTREAM.md), and Windows is the only supported target.

1. **Upstream-as-base.** The git branch retains the upstream history and tree. `src/**` and the upstream `index.ts` are not forked; the dsh build excludes the pi extension entry and aliases the host-compatible shims where the core expects pi utilities.
2. **Separate `dsh/` tree.** `dsh/` contains only dsh wiring: plugin registration, per-agent tool installs, local filesystem seams, sandbox and approval plumbing, shell interception, UTF-8-only admission, guidance, and metrics. `dsh/README.md` defines the ownership boundary; a change meaningful to a pi user belongs in upstream, not in `dsh/`.
3. **Windows-only target.** The supported platform is Windows. Platform fixes and their rationale are recorded in the `dsh/UPSTREAM.md` Windows adaptation table; the gate is `pnpm test:win`, and excluded suites must shrink rather than grow.
4. **Selective upstream intake.** A sync fetches upstream, classifies the commits since the cursor as semantic or scaffold/CI, picks the semantic bug fixes, merges upstream into the dsh branch where useful, resolves only the intentional Windows/adapter conflict points in `dsh/`, reruns typecheck and the Windows suite, and advances the cursor in `dsh/UPSTREAM.md` with a history row. This fork does not promise a commit-for-commit sync.
5. **Tool surface.** `dsh/index.ts` installs `read`, `edit`, and `undo_last_edit` on each agent's own scope via `agent.ctx.effect`, shadowing the preset's built-in `read`/`edit` for that agent. The built-in `write` remains in place and is integrated by the host write hook.

### Considered Options

- **Semantic port of the core to dsh-native services** — rejected. It would duplicate the line-identity, store, read, edit, and undo semantics in a second implementation, fork the tests, and make every upstream fix a manual re-port. The host differences are narrow enough to isolate in an adapter; the semantic core is not.
- **Vendoring `src/**` into `dsh/` and editing it there** — rejected. It destroys the upstream cursor, makes semantic fixes merge conflicts, and blurs the rule that `dsh/` contains wiring only.
- **Patching upstream files in place on the dsh branch** — rejected for core behavior. Platform patches are recorded as deliberate Windows adaptation points; semantic behavior remains upstream and is brought in through the cursor rather than edited on the fork.
- **Separate branch with no upstream history** — rejected. It would make future syncs orphaned imports rather than merges and would lose the provenance needed to classify a semantic change against its tests.

## Consequences

- The fork has a small, reviewable host layer with an explicit ownership boundary and an auditable upstream provenance.
- Upstream semantic changes are adopted deliberately through the cursor; the adapter and its Windows patches must be rechecked after each sync.
- `dsh/` can diverge in host behavior without contaminating the semantic source, at the cost of maintaining the boundary and the Windows patch table.
- The adapter cannot assume pi services: optional dsh services are resolved with `ctx.get`, and a minimal composition must still load against the local fallback.
- Deep background is in [`dsh/UPSTREAM.md`](../../dsh/UPSTREAM.md) and [`dsh/README.md`](../../dsh/README.md).
