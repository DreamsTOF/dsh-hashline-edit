/** Vue single-file-component vocabulary for the shared scope-decoration walk. */
import type { SyntaxNodeLike } from "./ast-span.js";
import type { DecorationSpec } from "./scope-decoration.js";
import type { SpanKindTable } from "./span-kind.js";

/**
 * A `.vue` file is one component made of top-level document sections. The note vocabulary has no
 * template/style symbol and `component` is the file root (never a widening target), so the three
 * SFC block nodes share the existing `section` extension and are distinguished by their names.
 * Embedded JavaScript/TypeScript is raw text in this grammar, so a script section is never parsed
 * or widened beyond its own block.
 */
export const VUE_SPAN_KINDS = {
  template_element: "section",
  script_element: "section",
  style_element: "section",
} as const satisfies SpanKindTable;

/** The block name a reader sees after the `section` label: template, script or style. */
function vueSectionName(node: SyntaxNodeLike): string | undefined {
  switch (node.type) {
    case "template_element":
      return "template";
    case "script_element":
      return "script";
    case "style_element":
      return "style";
    default:
      return undefined;
  }
}

export const VUE_DECORATION: DecorationSpec = {
  kinds: VUE_SPAN_KINDS,
  docCommentTypes: new Set(),
  wrapperTypes: new Set(),
  assignmentNodeTypes: new Set(),
  assignmentWrapperTypes: new Set(),
  transparentTypes: new Set(),
  decorationTypes: new Set(),
  nameField: "name",
  nameOf: vueSectionName,
};
