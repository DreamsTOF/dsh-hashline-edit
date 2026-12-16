/**
 * dsh `edit` — the hashline range edit, registered as a native dsh tool.
 *
 * This module is host wiring only: `createEditTool()` owns admission, anchor resolution and the
 * mutation pipeline (`src/edit-tool.ts`), and this adapter maps the dsh call onto that seam.
 * The dsh-specific work is:
 *
 * - the wire payload is the upstream item (`text` / `text_ref` / `after` / `before` / `at`, plus the
 *   `indent` and `expand` modifiers), admitted through
 *   `src/payload-contract.ts` — the schema below only teaches the model the shape;
 * - execution facts come from the dsh call (`exec.agent.session` and the live working directory),
 *   mapped once in `./context.ts`;
 * - the tool result envelope (`content` + `details`) is returned to dsh untouched;
 * - failures throw the typed `DshToolError` so the registry, not a hand-rolled result, reports them.
 *
 * @module dsh-hashline-edit/tools/edit
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { FileDiff, ToolDefinition } from "@deepseek-ai/dsh-tools";
import { EDITS_MAX_ITEMS } from "../../src/constants.js";
import { DomainError } from "../../src/domain-errors.js";
import { toCwd } from "../../src/paths.js";
import { attributePayloadSubject } from "../../src/error-envelope.js";
import { createEditTool } from "../../src/edit-tool.js";
import { prepareEditArguments } from "../../src/payload-contract.js";
import { loadP } from "../../src/prompts.js";
import { DEFAULT_OUTPUT_FORMAT, type OutputFormat } from "../output-format.js";
import type { SandboxArgs, SandboxDecision, ToolDependencies } from "../contracts.js";
import type { SpanProvider } from "../../src/read-expansion/span-expansion.js";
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
import { readSyntaxBaseline, syntaxWarningAfterEdit } from "../syntax-health.js";
import {
  announcePluginWrites,
  publishPluginWrites,
  resolveToolContext,
  upstreamContext,
} from "./context.js";
import { toDshToolError } from "./errors.js";
import { diffResultView, HASHLINE_RESULT_OUTPUT, toCanonicalValue, withWarning } from "./output.js";

/** dsh tool name; the agent-layer registration shadows the preset's built-in `edit`. */
const EDIT_TOOL_NAME = "edit";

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
          description:
            "Bare hash anchor of the first range line (inclusive); omit it to use old_string/new_string string replacement instead",
        },
        anchor_to: {
          oneOf: [
            {
              type: "string",
              description:
                "Bare hash anchor of the last range line (inclusive); omit it to edit the single line anchor_from names",
            },
            { type: "null" },
          ],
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
        after: {
          oneOf: [
            {
              type: "string",
              description:
                "Exact lines to insert immediately BELOW anchor_from; the anchor line itself is never rewritten, so it is never restated",
            },
            { type: "null" },
          ],
        },
        before: {
          oneOf: [
            {
              type: "string",
              description:
                "Exact lines to insert immediately ABOVE anchor_from; the anchor line itself is never rewritten, so it is never restated",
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
                  description: "Bare hash anchor of the served span's first line",
                },
                anchor_to: {
                  type: "string",
                  required: true,
                  description: "Bare hash anchor of the served span's last line",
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
        indent: {
          oneOf: [
            {
              type: "string",
              enum: ["as-is", "auto"],
              description:
                '"auto" re-bases the payload on the leading whitespace of the anchor_from line; "as-is" (the default) writes it verbatim',
            },
            { type: "null" },
          ],
        },
        expand: {
          oneOf: [
            {
              type: "string",
              enum: ["item"],
              description:
                '"item" replaces the whole syntax item that contains anchor_from (leading doc comment through closing brace); takes only anchor_from and text',
            },
            { type: "null" },
          ],
        },
        old_string: {
          oneOf: [
            {
              type: "string",
              description:
                "Exact text to replace (must occur exactly once in the file); use it together with new_string, instead of anchor_from+text, for native str_replace-style string replacement",
            },
            { type: "null" },
          ],
        },
        new_string: {
          oneOf: [
            {
              type: "string",
              description:
                'Replacement text for old_string (use "" to delete the matched text); a call may mix this with anchor items',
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

/** Item-level schema descriptions for the plain-text (`native`) editing contract. */
const EDIT_PARAMETERS_NATIVE = {
  ...EDIT_PARAMETERS,
  edits: {
    ...EDIT_PARAMETERS.edits,
    items: {
      ...EDIT_PARAMETERS.edits.items,
      properties: {
        ...EDIT_PARAMETERS.edits.items.properties,
        anchor_from: {
          ...EDIT_PARAMETERS.edits.items.properties.anchor_from,
          description:
            "Bare hash anchor of the first range line; use an anchored item only when this session already holds anchors (a mutation result or a rejection that returned rows). Native output format serves no anchors: prefer old_string/new_string.",
        },
        anchor_to: {
          ...EDIT_PARAMETERS.edits.items.properties.anchor_to,
          oneOf: [
            {
              ...EDIT_PARAMETERS.edits.items.properties.anchor_to.oneOf[0],
              description:
                "Bare hash anchor of the last range line; only with anchor_from and only for anchors already held",
            },
            EDIT_PARAMETERS.edits.items.properties.anchor_to.oneOf[1],
          ],
        },
        old_string: {
          ...EDIT_PARAMETERS.edits.items.properties.old_string,
          oneOf: [
            {
              ...EDIT_PARAMETERS.edits.items.properties.old_string.oneOf[0],
              description:
                "Exact text to replace; it must occur exactly once in the file. This is the primary payload in native output format",
            },
            EDIT_PARAMETERS.edits.items.properties.old_string.oneOf[1],
          ],
        },
        new_string: {
          ...EDIT_PARAMETERS.edits.items.properties.new_string,
          oneOf: [
            {
              ...EDIT_PARAMETERS.edits.items.properties.new_string.oneOf[0],
              description: 'Replacement text for old_string (use "" to delete the matched text)',
            },
            EDIT_PARAMETERS.edits.items.properties.new_string.oneOf[1],
          ],
        },
      },
    },
  },
} as const;

/**
 * Every file one edit call writes, in write order with the call's own `file` first. One call edits
 * one file, so the call's `file` is always the target; a `cut` reference may name a second served
 * file as its source, and that retirement is a write this call owns too. The admitted request is
 * the normalized form, so a reference lives under `payload`; the wire shape is tolerated for
 * callers that pass the payload through admission unchanged. Duplicates collapse: a cut whose
 * source is the call's own file must not be announced or published twice.
 */
function writtenMemberFiles(admitted: Record<string, unknown>): string[] {
  const files: string[] = [];
  const add = (file: unknown): void => {
    if (typeof file === "string" && file !== "" && !files.includes(file)) files.push(file);
  };
  add(admitted.file);
  const edits = admitted.edits;
  if (!Array.isArray(edits)) return files;
  for (const edit of edits) {
    const item = edit as {
      payload?: { kind?: unknown; mode?: unknown; span?: { file?: unknown } };
      text_ref?: { file?: unknown; mode?: unknown };
    };
    const payload = item.payload;
    if (payload?.kind === "reference" && payload.mode === "cut") add(payload.span?.file);
    const ref = item.text_ref;
    if (ref !== undefined && ref.mode === "cut") add(ref.file);
  }
  return files;
}

/** The tool description; the prompt source is `prompts/edit.md`, read at load time. */
const EDIT_TOOL_DESCRIPTIONS: Record<OutputFormat, string> = {
  anchored: loadP("../prompts/edit.md"),
  native: loadP("../prompts/edit-native.md"),
};

/**
 * Optional seams of the dsh edit adapter; `spanProvider` overrides the AST span provider an
 * `expand: "item"` payload reads (ADR-0031).
 */
export interface EditToolOptions {
  spanProvider?: SpanProvider;
  /**
   * The configured output format. `native` selects the plain-text replacement description and
   * parameter help; absent keeps the shipped `anchored` contract.
   */
  outputFormat?: OutputFormat;
}

/**
 * Build the dsh `edit` tool for one agent install.
 * @param deps - the host seams this tool may touch; `sandbox` advertises and resolves escalation.
 * @param options - optional span provider override for `expand: "item"`.
 * @returns a registry-ready dsh tool definition named `edit`.
 */
export function buildEditTool(
  deps: ToolDependencies,
  options: EditToolOptions = {},
): ToolDefinition {
  const outputFormat = options.outputFormat ?? DEFAULT_OUTPUT_FORMAT;
  const tool = createEditTool(
    options.spanProvider === undefined ? {} : { spanProvider: options.spanProvider },
  );
  const sandboxFields = deps.sandbox.escalationModes.length > 0 ? deps.sandbox.schemaFields() : {};

  return defineTool({
    name: EDIT_TOOL_NAME,
    description: EDIT_TOOL_DESCRIPTIONS[outputFormat],
    parameters: {
      ...(outputFormat === "native" ? EDIT_PARAMETERS_NATIVE : EDIT_PARAMETERS),
      ...sandboxFields,
    },
    output: HASHLINE_RESULT_OUTPUT,
    // WHY: the pending card shows the call's INTENT, the only thing a call-time presenter can know:
    // WHY: each literal item's replacement text, with `oldText: null` because an anchored span's
    // WHY: prior content is not available until the engine resolves it — the same null the preset's
    // WHY: own overwrite card declares, and for the same reason.
    presentCall(args) {
      const file = pathOf(args) ?? "";
      const diffs = intendedDiffs(args, file);
      if (diffs.length === 0) {
        return {
          card: "generic",
          title: `Edit ${file}`,
          kind: "edit",
          locations: [{ path: file }],
        };
      }
      return {
        card: "diff",
        title: `Edit ${file}`,
        diffs,
        locations: [...new Set(diffs.map((diff) => diff.path))].map((path) => ({ path })),
      };
    },
    // WHY: a failed or no-op call keeps the generic path; an applied one becomes the card its
    // WHY: persisted hunks describe, so the completed state never falls back to raw text.
    presentResult(args, result) {
      return diffResultView(`Edit ${pathOf(args) ?? ""}`, result);
    },
    async execute(args, exec) {
      const metrics = deps.metrics;
      const elapsed = metrics === undefined ? undefined : stopwatch();
      let decision: SandboxDecision | undefined;
      try {
        // WHY: resolve the per-call sandbox posture before touching the filesystem. The controller
        // WHY: takes only the escalation arguments — no path list — and resolves the standing policy
        // WHY: for the session, so one call has ONE posture; per-file guarding is the observation
        // WHY: channel's job (announce/publish below), not a per-file sandbox decision.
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
        // WHY: the pre-edit text is captured before the write lands, so the syntax check compares
        // WHY: this file's own before and after instead of guessing a baseline.
        const syntaxBefore = await readSyntaxBaseline(deps.io, absolutePath, toolCtx.signal);
        // WHY: the same member list feeds the intent announcement and the post-write
        // WHY: observation, so it is built once.
        const members = writtenMemberFiles(admitted);
        await announcePluginWrites(deps, members, toolCtx, exec);
        const result = await tool.execute(admitted, toolCtx.signal, upstreamContext(toolCtx));
        // WHY: the parse runs after the committed write, so the warning describes the file the model
        // WHY: now holds. It only ever APPENDS to an otherwise successful result, never fails the call.
        const raw = toCanonicalValue(result);
        const introduced =
          syntaxBefore === undefined
            ? undefined
            : await syntaxWarningAfterEdit(deps.io, syntaxBefore, { signal: toolCtx.signal });
        const canonical = withWarning(raw, introduced);
        // WHY: the published version must be the one the core's write left behind.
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
 * The literal replacements one call intends, as call-time diff hunks: one per item that carries
 * `text`, stamped with the file that item edits. Items without a literal — a `text_ref` copy or a
 * deletion — carry no before/after text at this seam and are left out rather than guessed.
 * @param args - the call's validated arguments.
 * @param file - the call's own file, the fallback target for an item that names none.
 * @returns the intended hunks, in item order; empty when no item carries literal text.
 */
function intendedDiffs(args: unknown, file: string): FileDiff[] {
  const edits = (args as { edits?: unknown } | undefined)?.edits;
  if (!Array.isArray(edits)) return [];
  const diffs: FileDiff[] = [];
  for (const item of edits) {
    const record = item as { text?: unknown; file?: unknown } | undefined;
    if (typeof record?.text !== "string") continue;
    diffs.push({
      path: typeof record.file === "string" ? record.file : file,
      oldText: null,
      newText: record.text,
    });
  }
  return diffs;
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
