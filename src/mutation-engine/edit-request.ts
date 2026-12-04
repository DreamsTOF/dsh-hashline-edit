import type { EditPlacement } from "../hashline/resolve.js";

/** The internal payload vocabulary the mutation engine consumes; no wire schema lives here. */
type SpanRef = {
  anchor_from: string;
  anchor_to: string;
  file?: string;
  mode: "copy" | "cut";
};

type EditMode = "general" | "literal";

type Placement = "in-place" | "before" | "after";

export type DesiredContent =
  | { kind: "literal"; text: string }
  | { kind: "reference"; span: SpanRef; mode: "copy" | "cut" }
  | { kind: "empty" }
  // WHY: (ADR-0025) a pure insertion carries its own side; it is never folded into `literal` +
  // WHY: `at`, so nothing downstream can turn an insert into a rewrite of the anchor line.
  | { kind: "insert"; side: "before" | "after"; text: string };

export type NormalizedEditItem = {
  target: { anchor_from: string; anchor_to: string };
  at: Placement;
  payload: DesiredContent;
  file?: string;
  /** Admitted `indent` mode (ADR-0030); absent is `"as-is"`. */
  indent?: "auto";
  /** Admitted `expand` mode (ADR-0031): the AST decides the target span's end. */
  expand?: "item";
  /**
   * String-replacement target: present only for a native str_replace-style item. When set, the
   * engine matches `old_string` (must be unique) against the working buffer and splices
   * `new_string` character-for-character, ignoring `target`/`payload`/`at`. A call may mix these
   * with anchor items.
   */
  string?: { old_string: string; new_string: string };
};

export type NormalizedEditRequest = {
  file: string;
  edits: NormalizedEditItem[];
  mode?: EditMode;
};

// WHY: the engine seam's placement union must stay mutually assignable with the hashline resolver's
// WHY: EditPlacement; this assertion fails typecheck if either side drifts.
const _placementAgreement: [
  Placement extends EditPlacement ? true : never,
  EditPlacement extends Placement ? true : never,
] = [true, true];
void _placementAgreement;
