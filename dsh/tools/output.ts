/**
 * The shared dsh output contract for the hashline tools.
 *
 * Both tools return the upstream pi tool result envelope unchanged: the model-facing `content`
 * blocks and the structured `details` payload (`EditDetails`: diff, served rows, content hash,
 * metrics). dsh requires every tool to declare a canonical output value and a pure renderer, so
 * this module owns that declaration once:
 *
 * - the canonical value IS `{ content, details }`, so no projection loses fields;
 * - `render` is the identity on `content`, which keeps the model-facing text byte-identical to the
 *   upstream tool result;
 * - `details` stays available to nested (`run_code`) callers as structured data; a UI projection
 *   can be added through `presentationMeta` without reshaping the canonical value.
 *
 * @module dsh-hashline-edit/tools/output
 */
import type { InferValue, ValueSchemaSpec } from "@deepseek-ai/dsh-tools";

/** One model-facing text block; the upstream tools emit nothing else today. */
export interface TextContentBlock {
  type: "text";
  text: string;
}

/** The upstream pi tool result envelope, before validation against the output schema. */
export interface ToolResultValue {
  content: TextContentBlock[];
  isError?: boolean;
  details: unknown;
}

/** The canonical value dsh validates: the upstream envelope with JSON-serializable details. */
export const TOOL_RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    content: { type: "array", required: true, items: { type: "json" } },
    details: { type: "json", required: true },
  },
} as const satisfies ValueSchemaSpec;

/** The inferred canonical value type of {@link TOOL_RESULT_SCHEMA}. */
export type ToolResultOutput = InferValue<typeof TOOL_RESULT_SCHEMA>;

/** Registry-ready output declaration shared by `edit` and `undo_last_edit`. */
export const TOOL_RESULT_OUTPUT = {
  schema: TOOL_RESULT_SCHEMA,
  render: (_args: unknown, value: ToolResultOutput) =>
    value.content as unknown as TextContentBlock[],
} as const;

/**
 * Present the upstream envelope as the declared canonical value.
 *
 * SAFETY: the upstream seam types `details` as `unknown` because pi tool results are untyped data,
 * but every hashline details payload is the JSON-serializable `EditDetails` contract (diff rows,
 * served rows, metrics) and the registry validates the value against {@link TOOL_RESULT_SCHEMA}
 * before a model or presenter sees it. This is the single cast that crosses the untyped seam.
 * @param result - the envelope returned by an upstream tool use case.
 * @returns the same object, typed as the declared output.
 */
export function toCanonicalValue(result: ToolResultValue): ToolResultOutput {
  return result as unknown as ToolResultOutput;
}
