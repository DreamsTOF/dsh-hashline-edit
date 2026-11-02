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
import { attributePayloadSubject } from "../../src/error-envelope.js";
import { createEditTool } from "../../src/edit-tool.js";
import { EDIT_DESCRIPTION, prepareEditArguments } from "../../src/payload-contract.js";
import { reportDiagnostic } from "../../src/diagnostics.js";
import { resolveTarget } from "../../src/fs-write.js";
import { toCwd } from "../../src/paths.js";
import type { FileIO, SandboxArgs, ToolDependencies } from "../contracts.js";
import {
  DEFAULT_ENCODING_CONFIG,
  decodeForOpen,
  encodeForSave,
  encodingStateFor,
  isUtf8Native,
  lossyDegradeWarning,
  recordEncodingState,
  versionOfStat,
  type EncodingState,
} from "../encoding.js";
import { resolveToolContext, upstreamContext } from "./context.js";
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

/** One staged UTF-8 bridge: the bytes to restore on failure, the state to invert on success. */
interface EncodingBridge {
  readonly absolutePath: string;
  readonly rawBytes: Uint8Array;
  readonly state: EncodingState;
}

/**
 * Whether the host supplied a usable byte seam. WHY check instead of trusting the type: a
 * minimal composition may pass a stub, and the encoding bridge is optional wiring — a missing
 * seam keeps the core's UTF-8 behavior instead of breaking every edit.
 */
function hasByteSeam(io: FileIO): boolean {
  const candidate = io as Partial<FileIO>;
  return (
    typeof candidate.read === "function" &&
    typeof candidate.write === "function" &&
    typeof candidate.stat === "function"
  );
}

/** The version token an encoding state is gated on; an unreadable file yields no state. */
async function statVersion(
  io: FileIO,
  absolutePath: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  try {
    return versionOfStat(await io.stat(absolutePath, signal));
  } catch {
    return undefined;
  }
}

/**
 * Stage a legacy-encoded file as UTF-8 for the core edit pipeline and remember the bytes to
 * restore on failure.
 *
 * WHY the double write: `createEditTool()` reads and writes through the core's own node:fs
 * path, and that loader only speaks UTF-8 — the host cannot hand it a non-UTF-8 byte stream.
 * So the file is staged as UTF-8 (the decoded text, byte-for-byte otherwise unchanged), the
 * core edits it, and `finishEncoding` inverts the recorded state over the core's UTF-8 output.
 * UTF-8 and UTF-8-BOM states need no bridge: the core's loader strips the BOM and reattaches
 * it on write itself.
 */
async function stageEncoding(
  io: FileIO,
  file: unknown,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<EncodingBridge | undefined> {
  if (typeof file !== "string" || !hasByteSeam(io)) return undefined;
  const absolutePath = await resolveTarget(toCwd(file, cwd));
  const state = encodingStateFor(absolutePath, await statVersion(io, absolutePath, signal));
  if (state === undefined || isUtf8Native(state)) return undefined;
  const rawBytes = await io.read(absolutePath, signal);
  const decoded = decodeForOpen(rawBytes, DEFAULT_ENCODING_CONFIG, {
    encodingHint: state.encoding,
    displayPath: file,
  });
  try {
    await io.write(absolutePath, decoded.text);
  } catch (error) {
    // WHY: a staging write can truncate before it fails, so put the captured bytes back.
    await io.write(absolutePath, rawBytes).catch(() => undefined);
    throw error;
  }
  return { absolutePath, rawBytes, state };
}

/**
 * Invert the recorded encoding over the core's UTF-8 result. A legacy code page that cannot
 * represent the edited text degrades to UTF-8 and says so (never silent corruption).
 */
async function finishEncoding(io: FileIO, bridge: EncodingBridge): Promise<string | undefined> {
  try {
    const written = new TextDecoder("utf-8", { fatal: true }).decode(
      await io.read(bridge.absolutePath),
    );
    const saved = encodeForSave(written, bridge.state);
    await io.write(bridge.absolutePath, saved.bytes);
    recordEncodingState(bridge.absolutePath, {
      ...saved.state,
      version: await statVersion(io, bridge.absolutePath, undefined),
    });
    return saved.degraded ? lossyDegradeWarning(bridge.state) : undefined;
  } catch (error) {
    reportDiagnostic("edit", "Failed to restore the recorded file encoding after edit:", error);
    return (
      `Warning: the file was written as UTF-8 because restoring the recorded ` +
      `${bridge.state.encoding} encoding failed. Re-read the file before the next edit.`
    );
  }
}

/** Put the captured pre-edit bytes back so a refused edit leaves the encoding untouched. */
async function restoreEncoding(io: FileIO, bridge: EncodingBridge): Promise<void> {
  try {
    await io.write(bridge.absolutePath, bridge.rawBytes);
    recordEncodingState(bridge.absolutePath, {
      ...bridge.state,
      version: await statVersion(io, bridge.absolutePath, undefined),
    });
  } catch (error) {
    reportDiagnostic(
      "edit",
      "Failed to restore the pre-edit file bytes after a refused edit:",
      error,
    );
  }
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
      // WHY: resolve the per-call sandbox posture before touching the filesystem. M1 has no ctx.fs
      // WHY: bridge, so the policy only gates escalation approval today (see dsh/README.md).
      const decision = await deps.sandbox.resolve(
        EDIT_TOOL_NAME,
        args as unknown as SandboxArgs,
        exec,
      );
      let bridge: EncodingBridge | undefined;
      try {
        const admitted = admit(args);
        const toolCtx = resolveToolContext(exec);
        bridge = await stageEncoding(deps.io, admitted.file, toolCtx.cwd, toolCtx.signal);
        const result = await tool.execute(admitted, toolCtx.signal, upstreamContext(toolCtx));
        const canonical = toCanonicalValue(result);
        if (bridge !== undefined) {
          const warning = await finishEncoding(deps.io, bridge);
          if (warning !== undefined) canonical.content.push({ type: "text", text: warning });
        }
        return canonical;
      } catch (error) {
        if (bridge !== undefined) await restoreEncoding(deps.io, bridge);
        // WHY: the pi registration re-attributes a routed E_BAD_PAYLOAD to this tool at its own
        // WHY: boundary; dsh mirrors that so an engine-emitted payload refusal names the call the
        // WHY: model must repair instead of the neutral clause. Other codes pass through unchanged.
        const attributed = attributePayloadSubject(error, EDIT_TOOL_NAME);
        throw toDshToolError(deps.sandbox.mapError(attributed, decision));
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
