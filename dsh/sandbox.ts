/**
 * Sandbox escalation for the hashline mutating tools.
 *
 * Mirrors the built-in `@deepseek-ai/dsh-tool-fs` controller (same
 * vocabulary, same fail-closed approval sequence, shared
 * `@deepseek-ai/dsh-sandbox` pieces) so `apply_patch`/`undo_last_edit` ask for wider
 * access exactly like the built-in `write`/`edit`. The differences are
 * deliberate M1 facts:
 *
 * - Services are read through `ctx.get(...)` instead of injected properties.
 *   The host plugin's `inject` is exactly `["tools", "systemPrompt"]`, and M1
 *   has no `ctx.fs` bridge; a composition without `fs` reports no confinement
 *   (empty `escalationModes`) rather than failing to load.
 * - `resolve()` returns a discriminated {@link SandboxDecision} so callers
 *   cannot confuse "unconfined deployment" with "policy resolution failed".
 *
 * @module dsh-hashline-edit/sandbox
 */
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { FsError } from "@deepseek-ai/dsh-fs";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type {
  EscalationApprover,
  SandboxExecutionPolicy,
  SandboxMode,
} from "@deepseek-ai/dsh-sandbox";
import {
  ESCALATION_TARGETS,
  approveEscalation,
  escalationHintMarker,
  sandboxDenialMarker,
  validateEscalationArgs,
} from "@deepseek-ai/dsh-sandbox";
import type { SandboxArgs, SandboxController, SandboxDecision } from "./contracts.js";

/** Structural shape of `@deepseek-ai/dsh-sandbox-policy`'s resolver. */
interface SandboxPolicyLike {
  resolve(request?: { session?: unknown }): SandboxExecutionPolicy;
}

/** Approval seam shape, read structurally because the service is optional. */
type ApprovalLike = EscalationApprover<Agent, string>;

/**
 * Read one optional service without declaring it in `inject`.
 * `ctx.get` is Cordis's non-committal lookup; a missing service is a
 * legitimate composition fact here, not a load failure.
 */
function getService<T>(ctx: Context, name: string): T | undefined {
  const reflect = ctx as unknown as { get?: (key: string) => unknown };
  if (typeof reflect.get !== "function") return undefined;
  return reflect.get(name) as T | undefined;
}

/**
 * The filesystem escalation controller shared by `apply_patch` and `undo_last_edit`
 * for one agent install.
 */
export class FsSandboxController implements SandboxController {
  /** Escalation targets advertised when a confining backend is mounted. */
  readonly escalationModes: readonly SandboxMode[];
  /** Shared per-session policy resolver, present only with a confining backend. */
  private readonly policy: SandboxPolicyLike | undefined;

  constructor(private readonly ctx: Context) {
    const fs = getService<FileSystem>(ctx, "fs");
    const defaultMode = fs?.sandboxMode;
    this.escalationModes = defaultMode === undefined ? [] : [...ESCALATION_TARGETS];
    this.policy =
      defaultMode === undefined ? undefined : getService<SandboxPolicyLike>(ctx, "sandboxPolicy");
    if (defaultMode !== undefined && this.policy === undefined) {
      throw new Error(
        "dsh-hashline-edit: the mounted filesystem confines but ctx.sandboxPolicy is missing",
      );
    }
  }

  /** The two escalation schema fields, spread into a mutating tool's `parameters`. */
  schemaFields(): {
    sandbox_permissions: {
      type: "string";
      enum: string[];
      description: string;
    };
    justification: { type: "string"; description: string };
  } {
    return {
      sandbox_permissions: {
        type: "string",
        enum: [...this.escalationModes],
        description:
          "The wider sandbox mode this file operation needs. Only valid as a one-shot retry " +
          "of an operation the sandbox just denied; requires justification and user approval.",
      },
      justification: {
        type: "string",
        description:
          "Required with sandbox_permissions: one sentence for the user explaining " +
          "why this exact file operation needs the wider access.",
      },
    };
  }

  /**
   * Resolve the sandbox posture for one call before any filesystem mutation.
   * Repeating the standing mode needs no approval; a strictly wider mode is
   * resolved through the approval channel and applies to this call only.
   */
  async resolve(
    toolName: string,
    args: SandboxArgs,
    exec: ToolExecution,
  ): Promise<SandboxDecision> {
    validateEscalationArgs(args.sandbox_permissions, args.justification);
    const standingPolicy = this.policy?.resolve(
      exec.agent === undefined ? {} : { session: exec.agent.session },
    );
    if (args.sandbox_permissions === undefined || args.justification === undefined) {
      return standingPolicy === undefined
        ? { kind: "unconfined" }
        : { kind: "confined", policy: standingPolicy };
    }
    if (this.escalationModes.length === 0 || standingPolicy === undefined) {
      throw new Error(
        "sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)",
      );
    }
    const approvedMode = await approveEscalation(
      {
        requestedMode: args.sandbox_permissions,
        justification: args.justification,
        effectiveMode: standingPolicy.mode,
        subject: "operation",
      },
      {
        approver: getService<ApprovalLike>(this.ctx, "approval"),
        agent: exec.agent,
        callId: exec.callId,
        toolName,
        signal: exec.signal,
      },
    );
    return { kind: "confined", policy: { ...standingPolicy, mode: approvedMode } };
  }

  /**
   * Map a provider `FS_SANDBOX_DENIED` onto the shared denial marker plus the
   * same-turn escalation hint, keeping the structured `FS_SANDBOX_DENIED`
   * code so retry/observers can key off it. Other errors pass through.
   */
  mapError(error: unknown, decision: SandboxDecision): unknown {
    if (!(error instanceof FsError) || error.code !== "FS_SANDBOX_DENIED") return error;
    if (decision.kind !== "confined") return error;
    return new FsError(
      `${sandboxDenialMarker(decision.policy.mode)}\n${escalationHintMarker("operation")}`,
      "FS_SANDBOX_DENIED",
      { cause: error },
    );
  }
}
