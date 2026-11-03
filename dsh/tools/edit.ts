/**
 * dsh `edit` — the hashline range edit, registered as a native dsh tool.
 *
 * This module is host wiring only: `createEditTool()` owns admission, anchor resolution and the
 * mutation pipeline (the pi registration in `src/edit.ts` is the other adapter over the same seam).
 * The dsh-specific work is:
 *
 * - the wire payload is the upstream item (`text` / `text_ref` / `at`), admitted through
 *   `src/payload-contract.ts` — the schema below only teaches the model the shape;
 * - execution facts come from the dsh call (`exec.agent.session` and the live working directory),
 *   mapped once in `./context.ts`;
 * - the tool result envelope (`content` + `details`) is returned to dsh untouched;
 * - failures throw the typed `DshToolError` so the registry, not a hand-rolled result, reports them.
 *
 * @module dsh-hashline-edit/tools/edit
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import { EDITS_MAX_ITEMS } from "../../src/constants.js";
import { DomainError } from "../../src/domain-errors.js";
import { toCwd } from "../../src/paths.js";
import { attributePayloadSubject } from "../../src/error-envelope.js";
import { createEditTool } from "../../src/edit-tool.js";
import { EDIT_DESCRIPTION, prepareEditArguments } from "../../src/payload-contract.js";
import type { SandboxArgs, SandboxDecision, ToolDependencies } from "../contracts.js";
import { stopwatch } from "../metrics/events.js";
import {
  changedLinesOf,
  contentChars,
  errorCodeOf,
  fileLinesOf,
  pathOf,
  servedLinesOf,
  warningCodeOf,
  warningsOf,
} from "../metrics/instrument.js";
import {
  captureEncodingBridges,
  finishEncodingBridges,
  restoreEncodingBridges,
  type EncodingBridge,
} from "../encoding-bridge.js";
import {
  announcePluginWrites,
  publishPluginWrites,
  resolveToolContext,
  upstreamContext,
} from "./context.js";
import { toDshToolError } from "./errors.js";
import { toCanonicalValue, TOOL_RESULT_OUTPUT } from "./output.js";

/** dsh tool name; the agent-layer registration shadows the preset's built-in `edit`. */
export const EDIT_TOOL_NAME = "edit";

/**
 * The dsh parameter schema.
 *
 * WHY hand-written rather than the TypeBox `editToolSchema`: dsh's schema DSL is a different
 * vocabulary, and it cannot express `minItems`/`maxItems`. The finite key-set gate, the
 * exactly-one-payload rule and the item cap live in `src/payload-contract.ts` (and the cap check
 * below); this schema exists so the model sees the wire shape and so required anchors are refused
 * before any I/O. Optional fields are nullable because upstream admission reads `null` as absent.
 * Item objects stay open (`additionalProperties: true`) so unknown keys reach the contract's own
 * actionable refusal instead of an opaque host schema error.
 */
const EDIT_PARAMETERS = {
  file: {
    type: "string",
    required: true,
    description: "Path to the text file to edit (a file, never a directory)",
  },
  edits: {
    type: "array",
    required: true,
    description: "Ordered list of edit items",
    items: {
      type: "object",
      additionalProperties: true,
      properties: {
        anchor_from: {
          type: "string",
          required: true,
          description: "Bare 4-char hash anchor of the first range line (inclusive)",
        },
        anchor_to: {
          type: "string",
          required: true,
          description: "Bare 4-char hash anchor of the last range line (inclusive)",
        },
        at: {
          oneOf: [
            {
              type: "string",
              enum: ["in-place", "before", "after"],
              description:
                'Placement of the payload relative to the resolved target span: "in-place" (default) rewrites the span, "before"/"after" insert at its boundary and require a single-line resolved target',
            },
            { type: "null" },
          ],
        },
        text: {
          oneOf: [
            {
              type: "string",
              description: 'Bare file content for the range; use "" to delete',
            },
            { type: "null" },
          ],
        },
        text_ref: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              properties: {
                anchor_from: {
                  type: "string",
                  required: true,
                  description: "Bare 4-char hash anchor of the served span's first line",
                },
                anchor_to: {
                  type: "string",
                  required: true,
                  description: "Bare 4-char hash anchor of the served span's last line",
                },
                file: {
                  oneOf: [
                    {
                      type: "string",
                      description:
                        "Served file the span is read from; another served file supports both modes",
                    },
                    { type: "null" },
                  ],
                },
                mode: {
                  type: "string",
                  required: true,
                  enum: ["copy", "cut"],
                  description:
                    '"copy" re-inserts the referenced span bytes; "cut" additionally retires them',
                },
              },
            },
            { type: "null" },
          ],
        },
      },
    },
  },
  mode: {
    oneOf: [
      {
        type: "string",
        enum: ["general", "literal"],
        description:
          'How to treat bytes reproducing served rows: "general" refuses them, "literal" declares them as intended file content',
      },
      { type: "null" },
    ],
  },
} as const;

/**
 * The foreign-cut source files a correlated edit also writes. The admitted request
 * is the normalized form, so the reference lives under `payload`; the wire shape
 * is tolerated for callers that pass the payload through admission unchanged.
 */
function foreignCutMemberFiles(admitted: Record<string, unknown>): string[] {
  const edits = admitted.edits;
  if (!Array.isArray(edits)) return [];
  const files: string[] = [];
  for (const edit of edits) {
    const item = edit as {
      payload?: { kind?: unknown; mode?: unknown; span?: { file?: unknown } };
      text_ref?: { file?: unknown; mode?: unknown };
    };
    const payload = item.payload;
    if (
      payload?.kind === "reference" &&
      payload.mode === "cut" &&
      typeof payload.span?.file === "string"
    ) {
      files.push(payload.span.file);
      continue;
    }
    const ref = item.text_ref;
    if (ref !== undefined && ref.mode === "cut" && typeof ref.file === "string") {
      files.push(ref.file);
    }
  }
  return files;
}

/**
 * Build the dsh `edit` tool for one agent install.
 * @param deps - the host seams this tool may touch; `sandbox` advertises and resolves escalation.
 * @returns a registry-ready dsh tool definition named `edit`.
 */
export function buildEditTool(deps: ToolDependencies): ToolDefinition {
  const tool = createEditTool();
  const sandboxFields = deps.sandbox.escalationModes.length > 0 ? deps.sandbox.schemaFields() : {};

  return defineTool({
    name: EDIT_TOOL_NAME,
    description: EDIT_DESCRIPTION,
    parameters: { ...EDIT_PARAMETERS, ...sandboxFields },
    output: TOOL_RESULT_OUTPUT,
    async execute(args, exec) {
      const metrics = deps.metrics;
      const elapsed = metrics === undefined ? undefined : stopwatch();
      let decision: SandboxDecision | undefined;
      let bridges: EncodingBridge[] = [];
      try {
        // WHY: resolve the per-call sandbox posture before touching the filesystem. M1 has no ctx.fs
        // WHY: bridge, so the policy only gates escalation approval today (see dsh/README.md).
        decision = await deps.sandbox.resolve(EDIT_TOOL_NAME, args as unknown as SandboxArgs, exec);
        const admitted = admit(args);
        const toolCtx = resolveToolContext(exec);
        // WHY: one absolute path keys the local-only check, the observation
        // WHY: channel and the core's own resolution, so it is derived once.
        const absolutePath = toCwd(admitted.file as string, toolCtx.cwd);
        if (deps.coreIo !== undefined) {
          const local = await deps.io.stat(absolutePath, toolCtx.signal);
          if (local === undefined) {
            throw new DomainError("E_NOT_FOUND", { path: admitted.file as string });
          }
        }
        // WHY: the same member list feeds the intent announcement, the encoding
        // WHY: staging and the post-write observation, so it is built once.
        const members = [admitted.file as string, ...foreignCutMemberFiles(admitted)];
        await announcePluginWrites(deps, members, toolCtx, exec);
        // WHY: a foreign cut writes its source member too, so every member with a
        // WHY: recorded legacy/UTF-16 state must be staged before the core reads it.
        bridges = await captureEncodingBridges(
          deps.io,
          members,
          toolCtx.cwd,
          toolCtx.signal,
          "edit",
        );
        const result = await tool.execute(admitted, toolCtx.signal, upstreamContext(toolCtx));
        const canonical = toCanonicalValue(result);
        const warnings = await finishEncodingBridges(deps.io, bridges, "edit");
        for (const warning of warnings) canonical.content.push({ type: "text", text: warning });
        // WHY: after the encoding finish: that step can rewrite the bytes again, so
        // WHY: the published version must be the one the file actually ends with.
        await publishPluginWrites(deps, members, toolCtx, exec);
        metrics?.record({
          tool: "edit",
          ok: true,
          durationMs: elapsed?.() ?? 0,
          exec,
          args,
          path: pathOf(args),
          charsOut: contentChars(canonical),
          fileLines: fileLinesOf(canonical),
          servedLines: servedLinesOf(canonical),
          changedLines: changedLinesOf(canonical),
          code: warningCodeOf(warningsOf(canonical)),
        });
        return canonical;
      } catch (error) {
        await restoreEncodingBridges(deps.io, bridges, "edit");
        // WHY: the pi registration re-attributes a routed E_BAD_PAYLOAD to this tool at its own
        // WHY: boundary; dsh mirrors that so an engine-emitted payload refusal names the call the
        // WHY: model must repair instead of the neutral clause. Other codes pass through unchanged.
        const attributed = attributePayloadSubject(error, EDIT_TOOL_NAME);
        const mapped =
          decision === undefined ? attributed : deps.sandbox.mapError(attributed, decision);
        const surfaced = toDshToolError(mapped);
        metrics?.record({
          tool: "edit",
          ok: false,
          durationMs: elapsed?.() ?? 0,
          exec,
          args,
          path: pathOf(args),
          charsOut: 0,
          code: errorCodeOf(surfaced),
        });
        throw surfaced;
      }
    },
  });
}

/**
 * Admit the model payload through the upstream contract and attribute a refusal to this tool.
 * @param args - the schema-validated dsh arguments.
 * @returns the canonical wire request handed to the use case.
 */
function admit(args: Record<string, unknown>): Record<string, unknown> {
  try {
    const edits = args.edits;
    if (Array.isArray(edits) && edits.length > EDITS_MAX_ITEMS) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message:
          `"edits" accepts at most ${EDITS_MAX_ITEMS} items per call; split the batch. ` +
          "The whole call was rejected and NOTHING was written.",
      });
    }
    // WHY: escalation fields are the dsh host's, not the hashline wire; the sandbox controller
    // WHY: already validated and approved them above, and the upstream key-set gate refuses them.
    const wire = { ...args };
    delete wire.sandbox_permissions;
    delete wire.justification;
    return prepareEditArguments(wire);
  } catch (error) {
    throw attributePayloadSubject(error, EDIT_TOOL_NAME);
  }
}
