/**
 * Context mapping from a dsh tool call to the host-agnostic hashline core.
 *
 * The upstream seams still speak pi's context shape (`{ cwd, sessionManager }`), so this module is
 * the one place that translates dsh execution facts into it:
 *
 * - `cwd` is the session's LIVE working directory. `session.header.cwd` is where the session was
 *   created and goes stale after a working-directory change, so the committed
 *   `workingDirectory` service wins when the composition mounts it (read with `ctx.get`, the
 *   non-committal lookup, because the host plugin's `inject` does not list it).
 * - the session key is the dsh session id (`exec.agent.id`); the core keys served anchors by
 *   (session, file, anchor) and fails loud when a caller supplies none.
 *
 * @module dsh-hashline-edit/tools/context
 */
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { ToolContext, ToolDependencies } from "../contracts.js";
import { toCwd } from "../../src/paths.js";

/** Structural view of `@deepseek-ai/dsh-working-directory`'s committed read. */
interface WorkingDirectoryLike {
  get(session: unknown): string;
}

/** The pi-shaped context the upstream use cases consume. */
export interface UpstreamContext {
  cwd: string;
  sessionManager: { getSessionId(): string };
}

/**
 * Resolve the execution facts every hashline tool shares.
 *
 * A tool body always runs through an agent in production, so a missing agent is a composition
 * error, not a mode: minting a session key here would make every lease lookup miss and surface a
 * misleading `E_UNKNOWN_ANCHOR` instead of the real cause (the upstream session lookup refuses the
 * same way), and these tools cannot act without a served session anyway.
 * @param exec - the dsh execution context of one accepted tool call.
 * @returns the shared context, with the live directory first and the header cwd as pre-0.2.1 fallback.
 */
export function resolveToolContext(exec: ToolRunContext): ToolContext {
  const agent = exec.agent;
  if (agent === undefined) {
    throw new Error(
      "dsh-hashline-edit: this tool requires an agent session; the call carried no exec.agent",
    );
  }
  return {
    cwd: workingDirectoryOf(agent),
    sessionKey: String(agent.id),
    signal: exec.signal,
  };
}

/** Translate the dsh facts into the pi-shaped context the upstream seams still take. */
export function upstreamContext(ctx: ToolContext): UpstreamContext {
  return {
    cwd: ctx.cwd,
    sessionManager: { getSessionId: () => ctx.sessionKey },
  };
}

function workingDirectoryOf(agent: NonNullable<ToolRunContext["agent"]>): string {
  const service = agent.ctx.get("workingDirectory") as WorkingDirectoryLike | undefined;
  const live = service?.get(agent.session);
  return live ?? agent.session.header.cwd ?? process.cwd();
}

/**
 * Announce, before the core writes them, every request path one mutating call
 * owns.
 *
 * WHY announce and not enforce: these mutations go to `node:fs` and bypass the
 * provider whose guarded write is where an intent would be applied, so the
 * dispatch exists for host bookkeeping. The channel is present only when
 * `ctx.fs` is mounted; without one there is nothing to announce.
 */
export async function announcePluginWrites(
  deps: ToolDependencies,
  requestPaths: readonly string[],
  ctx: ToolContext,
  exec: object,
): Promise<void> {
  const channel = deps.observations;
  if (channel === undefined) return;
  for (const requestPath of requestPaths) {
    await channel.announceWrite(toCwd(requestPath, ctx.cwd), exec, ctx.signal);
  }
}

/**
 * Publish what a successful write left on disk for each path it touched.
 *
 * WHY `fresh`: the version this call saw before writing is stale once the bytes
 * changed, so the channel must re-stat for the version the host's guard is later
 * compared against.
 */
export async function publishPluginWrites(
  deps: ToolDependencies,
  requestPaths: readonly string[],
  ctx: ToolContext,
  exec: object,
): Promise<void> {
  const channel = deps.observations;
  if (channel === undefined) return;
  for (const requestPath of requestPaths) {
    await channel.publish(toCwd(requestPath, ctx.cwd), exec, { fresh: true, signal: ctx.signal });
  }
}
