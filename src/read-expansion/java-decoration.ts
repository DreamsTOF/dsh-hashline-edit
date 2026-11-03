/** Java vocabulary for the shared scope-decoration walk. */
import type { DecorationSpec } from "./scope-decoration.js";
import type { SpanKindTable } from "./span-kind.js";

/**
 * Java declaration nodes and their note kinds. A record is a class-like declaration, so it shares
 * the `class` label; a constructor is its own protocol kind and is never relabelled as a method.
 */
export const JAVA_SPAN_KINDS = {
  class_declaration: "class",
  record_declaration: "class",
  interface_declaration: "interface",
  enum_declaration: "enum",
  method_declaration: "method",
  constructor_declaration: "constructor",
  compact_constructor_declaration: "constructor",
} as const satisfies SpanKindTable;

/**
 * A Java declaration carries its modifiers (annotations included) inside its own node, so the
 * span already starts at the first annotation. Only a directly preceding JavaDoc block needs the
 * leading-sibling walk; ordinary `//` and `/*` comments are not documentation and stay outside.
 */
export const JAVA_DECORATION: DecorationSpec = {
  kinds: JAVA_SPAN_KINDS,
  docCommentTypes: new Set(["block_comment"]),
  isDocComment: (node) => node.text?.trimStart().startsWith("/**") ?? false,
  wrapperTypes: new Set(),
  assignmentNodeTypes: new Set(),
  assignmentWrapperTypes: new Set(),
  transparentTypes: new Set(),
  decorationTypes: new Set(),
  nameField: "name",
};
