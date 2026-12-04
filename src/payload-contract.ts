import { DomainError } from "./domain-errors.js";
import { HASH_LEN } from "./hashline/alphabet.js";
import type { EditPlacement } from "./hashline/resolve.js";
import { rejectUnknownFields } from "./utils.js";

const normalizedEdit = Symbol("normalizedEdit");

/**
 * The `text_ref` payload: two inclusive bare anchors bounding a served span, an optional serving
 * `file`, and a REQUIRED `mode` — `"copy"` re-inserts the span bytes, `"cut"` additionally retires
 * them. Both modes apply to this file AND to another served file (ticket-04b): a foreign-source
 * `"cut"` commits the insert and the source retirement as one correlated transaction (ADR-0028).
 */
type SpanRef = {
  anchor_from: string;
  anchor_to: string;
  file?: string;
  mode: "copy" | "cut";
};

/**
 * Wire item (ticket-04): exactly one payload per item — `text`, `text_ref`, or one insertion slot
 * (`after` / `before`, ADR-0025) — over the inclusive anchor pair, with optional `at` placement.
 * There is no `op` field and no verbs: the key set IS the vocabulary (ADR-0007 line 26; content
 * comes from the copy of another served file, which the wire expresses as `text_ref.file`).
 */
type EditItem = {
  anchor_from: string;
  /** Last line of the target range. Omitted (or null) means a single-line target: the range is "anchor_from" alone. */
  anchor_to?: string;
  at?: "in-place" | "before" | "after";
  text?: string;
  text_ref?: SpanRef;
  /** Insertion content placed immediately AFTER the target line; the line itself is never rewritten. */
  after?: string;
  /** Insertion content placed immediately BEFORE the target line; the line itself is never rewritten. */
  before?: string;
  /**
   * (ADR-0030) Re-base a `text` / `after` / `before` payload on the leading whitespace of the line
   * `anchor_from` names. Absent (or `"as-is"`) writes the payload exactly as submitted.
   */
  indent?: "as-is" | "auto";
  /**
   * (`ADR-0031`) Replace the whole syntax item that contains `anchor_from`: the AST decides the span's
   * end, so `anchor_to` is refused and only an in-place `text` payload is accepted.
   */
  expand?: "item";
  /**
   * Native str_replace-style string targeting: replace the unique occurrence of `old_string`
   * character-for-character with `new_string`, instead of anchor addressing. Mutually exclusive
   * with `anchor_from`/`anchor_to` and every payload slot; a call may mix anchor and string items.
   */
  old_string?: string;
  new_string?: string;
};

type EditMode = "general" | "literal";

/**
 * Internal normalized vocabulary owned by the admission boundary (ticket-01, renamed ticket-04).
 * The wire never names these shapes: `normReq` builds them once from the validated payload and
 * everything downstream consumes the union — the engine switches on `payload.kind` exhaustively.
 */
export type Placement = "in-place" | "before" | "after";

// WHY: (§9.12) the wire `at` union and the engine seam's placement union are one vocabulary by
// WHY: contract, not by copy: this compile-time mutual-assignability assertion fails
// WHY: `pnpm run typecheck` the moment the two unions drift apart.
/**
 * @public Intentional surface (knip): the tuple type is the wire/engine
 * vocabulary check, so the binding is never imported — its reason to exist
 * is the typecheck failure it produces when the unions drift.
 */
export const _placementVocabularyAgreement: [
  Placement extends EditPlacement ? true : never,
  EditPlacement extends Placement ? true : never,
] = [true, true];

/**
 * The anchor pair an item targets — placement and payload are relative to its resolved span. A
 * single-line target names its one line in both bounds (`anchor_from === anchor_to`): the engine
 * keeps the closed pair so nothing downstream has to branch on an absent bound.
 */
type AnchorSpan = { anchor_from: string; anchor_to: string };

type DesiredContent =
  | { kind: "literal"; text: string }
  | { kind: "reference"; span: SpanRef; mode: "copy" | "cut" }
  | { kind: "empty" }
  // WHY: (ADR-0025) an insertion is its own payload kind, not a `text` plus a placement: the
  // WHY: model names only where the new lines go and never restates the anchor line, so this
  // WHY: kind is structurally incapable of rewriting the line it is anchored to.
  | { kind: "insert"; side: "before" | "after"; text: string };
type NormalizedEditItem = {
  target: AnchorSpan;
  at: Placement;
  payload: DesiredContent;
  /** Admitted `indent` mode (ADR-0030); absent is `"as-is"`. */
  indent?: "auto";
  /** Admitted `expand` mode (ADR-0031): the AST decides the target span's end. */
  expand?: "item";
  /** String-replacement target (present only on a string item; exclusive with anchor addressing). */
  string?: { old_string: string; new_string: string };
};

export type NormalizedEditRequest = {
  file: string;
  edits: NormalizedEditItem[];
  mode?: EditMode;
};

/** The wire-folded request (the admission analyzer's view): canonical keys, pre-union. */
type PreAdmissionRequest = {
  file: string;
  edits: EditItem[];
  mode?: EditMode;
};
type NormalizedPayload = NormalizedEditRequest & {
  readonly [normalizedEdit]: true;
};

type RawPayload = string | number | boolean | null | undefined | Record<string, unknown>;

export type NormReqResult = NormalizedPayload | RawPayload;

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNormalizedEdit(input: unknown): input is Record<string, unknown> {
  return isRec(input) && (input as Record<string | symbol, unknown>)[normalizedEdit] === true;
}

const ITEM_SHAPE =
  'an item is one payload over its anchor pair — `text` (optionally with `indent: "auto"` and, alone, `expand: "item"`), `text_ref`, or one insertion slot `after`/`before` (optionally with `indent: "auto"`) — plus optional `at`; OR a string-replacement item `{ old_string, new_string }` that replaces the unique occurrence of `old_string`';

const EDIT_PAYLOAD_HINT =
  "Edit must be called with exactly one payload per item, and each call edits ONE file. Use the canonical payload " +
  '{"file": file, "edits": [{ "anchor_from": anchor_from, "anchor_to": anchor_to, "text": text }, ...], "mode"?: "general" | "literal"}: ' +
  '"file" is the text file to edit (a non-empty string, never a directory); each item names the bare-' +
  `${HASH_LEN}-char anchor "anchor_from" (the first line of the range, and the whole range of a single-line edit), an optional ` +
  'second bare anchor "anchor_to" (the last line of a multi-line range; omit it to edit "anchor_from" alone) and exactly one ' +
  'payload — "text" (bare replacement content; an empty string deletes the range), "text_ref" ' +
  '({ anchor_from, anchor_to, file?, mode (required): "copy" | "cut" } — the served span\'s bytes, whose two bounds are ' +
  'always required, and whose "file" may name another served file as the copy/cut source), or an insertion slot ' +
  '"after"/"before" (the exact lines to insert below/above the single anchor line, which is never restated); optional ' +
  '"at" is "in-place" (default), "before" or "after" (single-line resolved target only); optional "mode" is ' +
  '"general" (default, reproduced served rows are refused) or "literal" (declared literal content); optional ' +
  '"indent": "auto" re-bases a "text"/"after"/"before" payload on the leading whitespace of the line ' +
  '"anchor_from" names, and optional "expand": "item" replaces the whole syntax item around "anchor_from" ' +
  '(in-place "text" only: "anchor_to" is refused because the AST decides the end).';
function describeReceived(input: unknown): string {
  if (input === undefined) return "Received no arguments.";
  if (input === null) return "Received null.";
  if (typeof input === "string") return `Received a bare string (${JSON.stringify(input)}).`;
  const json = JSON.stringify(input);
  if (typeof json === "string" && json.length > 600) {
    const truncated = json.slice(0, 600);
    return `Received: ${truncated}… (+truncated, full file+edits in tool input)`;
  }
  return `Received: ${json}`;
}

function quoted(keys: string[]): string {
  return keys.map((key) => `"${key}"`).join(", ");
}

function sanitizePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let s = value.trim();
  // WHY: Gemma 4 bleed: model may wrap path in <|>, │, |, quotes, or backticks due to │ confusion — see via https://github.com/Rianico/pi-better-edit/issues/55
  // WHY: Strip leading/trailing wrappers iteratively — model may re-wrap after slice, see sanitizePath
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith("<|>") && s.endsWith("<|>") && s.length > 6) {
      s = s.slice(3, -3).trim();
      changed = true;
    }
    if (s.startsWith("│") && s.endsWith("│") && s.length > 2) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    if (s.startsWith("|") && s.endsWith("|") && s.length > 2) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith("`") && s.endsWith("`"))
    ) {
      s = s.slice(1, -1).trim();
      changed = true;
    }
    if (s.startsWith("<|>")) {
      s = s.slice(3).trim();
      changed = true;
    }
    if (s.endsWith("<|>")) {
      s = s.slice(0, -3).trim();
      changed = true;
    }
  }
  return s.length > 0 ? s : null;
}

// WHY: (ticket-04 §3) the finite key-set gate: an item is legal only when its key set is EXACTLY
// WHY: one of the eight shapes — { anchor_from, anchor_to?, text } and { anchor_from, anchor_to?,
// WHY: text_ref }, each optionally plus `at` — set EQUALITY, never superset, so a legacy key, an
// WHY: `op` field, both payloads or neither payload all refuse with the offending keys named.
// WHY: (ADR-0024) `anchor_to` is optional in every shape: one anchor means a single-line target.
// WHY: The vocabulary stays "anchor_from plus an optional closing anchor_to, one payload, optional
// WHY: placement" and one call edits one file.
const ITEM_KEY_SETS: readonly (readonly string[])[] = [
  ["anchor_from", "anchor_to", "text"],
  ["anchor_from", "text"],
  ["anchor_from", "anchor_to", "at", "text"],
  ["anchor_from", "at", "text"],
  ["anchor_from", "anchor_to", "text_ref"],
  ["anchor_from", "text_ref"],
  ["anchor_from", "anchor_to", "at", "text_ref"],
  ["anchor_from", "at", "text_ref"],
  ["anchor_from", "after"],
  ["anchor_from", "after", "anchor_to"],
  ["anchor_from", "before"],
  ["anchor_from", "before", "anchor_to"],
  ["old_string", "new_string"],
];

function keySetEquals(keys: Set<string>, shape: readonly string[]): boolean {
  if (keys.size !== shape.length) return false;
  return shape.every((key) => keys.has(key));
}

function isLegalItemKeySet(keys: Set<string>): boolean {
  return ITEM_KEY_SETS.some((shape) => keySetEquals(keys, shape));
}

// WHY: bound to the union (§9.12): a list element outside `Placement` fails `pnpm run typecheck`.
const AT_SPELLINGS = ["in-place", "before", "after"] as const satisfies readonly Placement[];

// WHY: (ticket-67) strict structured-output harnesses spell "absent" as an explicit `null`
// WHY: (every property required). Key existence alone then lies: `{ text: "…", text_ref: null }`
// WHY: was refused as carrying both. `null`/`undefined` in the optional slots (`text`,
// WHY: `text_ref`, `at`, `anchor_to`, root `mode`) reads as ABSENT wherever presence is decided —
// WHY: one predicate, so the gate, the validators and the normalizers cannot disagree.
// WHY: (ticket-75) the nested reference's optional `file` is the same slot one level down: a
// WHY: harness that must spell an omitted optional property emits `"file": null`, and reading it
// WHY: as present refused a call no retry could satisfy — the #67 class, one object deeper.
function isAbsentValue(value: unknown): value is null | undefined {
  return value === null || value === undefined;
}

// WHY: (ticket-75) ONE fold site for the declaration and for the stored item: the item's optional
// WHY: slots and the nested optional `file` fold together, so `analyzeItem` validates exactly the
// WHY: shape `analyzeRequest` stores and nothing downstream can see an absent value as present.
function foldAbsentSlots(item: Record<string, unknown>): Record<string, unknown> {
  const folded: Record<string, unknown> = { ...item };
  for (const key of [
    "text",
    "text_ref",
    "at",
    "anchor_to",
    "after",
    "before",
    "indent",
    "expand",
    "old_string",
    "new_string",
  ] as const) {
    if (isAbsentValue(folded[key])) delete folded[key];
  }
  if (isRec(folded.text_ref)) {
    const reference: Record<string, unknown> = { ...folded.text_ref };
    if (isAbsentValue(reference.file)) delete reference.file;
    folded.text_ref = reference;
  }
  return folded;
}
function analyzeStringItem(
  value: Record<string, unknown>,
  index: number,
  keys: Set<string>,
): string | undefined {
  if (!keys.has("new_string")) {
    return `edit[${index}] "new_string" is required for string replacement: use "" to delete the matched text.`;
  }
  if (!keys.has("old_string")) {
    return `edit[${index}] "old_string" is required: the exact text to replace (it must occur exactly once in the file).`;
  }
  if (!keySetEquals(keys, ["old_string", "new_string"])) {
    return (
      `edit[${index}] string replacement takes exactly "old_string" and "new_string" — ` +
      `delete any anchor, payload, "at", "indent" or "expand" field. (${ITEM_SHAPE})`
    );
  }
  if (value.indent !== undefined || value.expand !== undefined) {
    return `edit[${index}] "old_string"/"new_string" string replacement takes no "indent" or "expand".`;
  }
  const { old_string, new_string } = value;
  if (typeof old_string !== "string" || old_string.length === 0) {
    return `edit[${index}] "old_string" must be a non-empty string: the exact text to replace, which must occur exactly once in the file.`;
  }
  if (typeof new_string !== "string") {
    return `edit[${index}] "new_string" must be a string (use "" to delete the matched text).`;
  }
  return undefined;
}

function analyzeItem(value: unknown, index: number): string | undefined {
  if (!isRec(value)) {
    return `edit[${index}] must be an object: ${ITEM_SHAPE}.`;
  }
  // WHY: (ticket-75) `value` arrives already folded by `foldAbsentSlots`: an absent optional slot
  // WHY: is gone, nested `text_ref.file` included, so this key set IS the declaration the gate
  // WHY: reads and no second fold site can disagree with the one that stored the item.
  // WHY: (ADR-0030/ADR-0031) `indent` and `expand` are item MODIFIERS, not payload slots: the finite
  // WHY: key-set gate admits exactly one payload shape, so the modifiers are peeled off here and
  // WHY: validated as their own two-value enums. Keeping them out of every shape keeps the gate finite.
  const modifierKeys = new Set(["indent", "expand"]);
  const keys = new Set(Object.keys(value).filter((key) => !modifierKeys.has(key)));
  // WHY: a string-replacement item targets by exact text, not anchors: it is its own shape and
  // WHY: never carries anchor fields, payload slots, `indent` or `expand`. Mixing with anchors is ok.
  if (keys.has("old_string") || keys.has("new_string")) {
    return analyzeStringItem(value, index, keys);
  }
  const hasText = keys.has("text");
  const hasRef = keys.has("text_ref");
  const hasAfter = keys.has("after");
  const hasBefore = keys.has("before");
  const hasInsert = hasAfter || hasBefore;
  // WHY: (ADR-0025) `after` and `before` are two placements of ONE payload, so carrying both is
  // WHY: as illegal as carrying two payloads; the refusal names every payload key it found.
  const carried = [
    hasText ? "text" : undefined,
    hasRef ? "text_ref" : undefined,
    hasAfter ? "after" : undefined,
    hasBefore ? "before" : undefined,
  ].filter((key) => key !== undefined);
  if (!isLegalItemKeySet(keys)) {
    // WHY: (ADR-0024/0025) `text` and `text_ref` is the classic pair and keeps its two-choice
    // WHY: phrasing; any other collision gets the full menu so every payload key is named once.
    if (hasText && hasRef) {
      return (
        `edit[${index}] carries both "text" and "text_ref" fields: choose exactly one payload field per item (${ITEM_SHAPE}). ` +
        `Choice A (literal content): Keep "text" and delete "text_ref" from the JSON object. ` +
        `Choice B (copy/cut served span): keep "text_ref" and delete "text" from the JSON object.`
      );
    }
    if (carried.length > 1) {
      const names = carried.map((key) => `"${key}"`).join(" and ");
      return (
        `edit[${index}] carries ${carried.length} payload fields (${names}): choose exactly one payload field per item (${ITEM_SHAPE}). ` +
        `Keep one of "text" (literal content), "text_ref" (copy/cut a served span), "after" or "before" (insert next to the anchor line) and delete the rest.`
      );
    }
    // WHY: (§9.3) an illegal key set is often also MISSING a required key; the unsupported-field
    // WHY: list alone renders blank there, so the refusal must name the missing keys too.
    const payloadKeys = new Set([
      "anchor_from",
      "anchor_to",
      "at",
      "text",
      "text_ref",
      "after",
      "before",
    ]);
    const offending = [...keys].filter((key) => !payloadKeys.has(key));
    // WHY: `anchor_to` is optional at the wire — a single-line target needs no second bound — so a
    // WHY: missing `anchor_to` is not a refusal; the normalizer folds it onto `anchor_from`.
    const missing = ["anchor_from"].filter((key) => !keys.has(key));
    const clauses: string[] = [];
    if (offending.length > 0) clauses.push(`unsupported field(s) ${quoted(offending)}`);
    if (missing.length > 0) clauses.push(`missing required field(s) ${quoted(missing)}`);
    // WHY: (ADR-0025) the insertion slots are payloads too, so "no payload" must count them —
    // WHY: an item carrying only `after` is a pure insert, not an empty item.
    if (!hasText && !hasRef && !hasInsert) {
      const named = clauses.length > 0 ? `${clauses.join(";")} — ` : "";
      return (
        `edit[${index}] carries no payload (neither "text" nor "text_ref" fields): ${named}choose exactly one payload field per item (${ITEM_SHAPE}) — ` +
        `supply the "text" field (authored content) OR the "text_ref" field (served span).`
      );
    }
    return `edit[${index}] has ${clauses.join(";")} (${ITEM_SHAPE}).`;
  }
  const { anchor_from, anchor_to, at, text, text_ref } = value;
  if (typeof anchor_from !== "string") {
    return `edit[${index}] "anchor_from" must be a bare ${HASH_LEN}-char hash anchor copied from served output (before │): it is the one anchor every item needs — an omitted "anchor_to" makes it the whole single-line target.`;
  }
  if (anchor_to !== undefined && typeof anchor_to !== "string") {
    return `edit[${index}] "anchor_to" must be a bare ${HASH_LEN}-char hash anchor copied from served output (before │) or omitted to target the single line "anchor_from" names.`;
  }
  if (!isAbsentValue(at)) {
    if (at === "in_place") {
      return `edit[${index}] "at" was "in_place" — the canonical spelling is "in-place": "at" must be "in-place", "before" or "after".`;
    }
    if (typeof at !== "string" || !(AT_SPELLINGS as readonly string[]).includes(at)) {
      return `edit[${index}] "at" must be "in-place", "before" or "after" when present.`;
    }
  }
  // WHY: (ADR-0030) `indent` and (ADR-0031) `expand` are validated here, after the payload gate and
  // WHY: before the payload-specific rules: a modifier the item cannot use is a payload mistake, and
  // WHY: the refusal must name the field the model has to drop instead of the payload it already sent.
  const indentValue = (value as Record<string, unknown>).indent;
  if (indentValue !== undefined && indentValue !== "auto") {
    return `edit[${index}] "indent" must be "auto" when present ("as-is" is the default and may be omitted).`;
  }
  const expandValue = (value as Record<string, unknown>).expand;
  if (expandValue !== undefined && expandValue !== "item") {
    return `edit[${index}] "expand" must be "item" when present: it replaces the whole syntax item that contains "anchor_from".`;
  }
  const wantsAutoIndent = indentValue === "auto";
  const wantsExpand = expandValue === "item";
  if (wantsExpand && anchor_to !== undefined) {
    return `edit[${index}] "expand": "item" takes only "anchor_from": the syntax item's own span decides the end, so delete "anchor_to" from the item.`;
  }
  if (wantsExpand && (hasRef || hasInsert || (at !== undefined && at !== "in-place"))) {
    return `edit[${index}] "expand": "item" replaces the whole syntax item with "text", so it takes no "text_ref", "after", "before" or "at": keep "text" and delete the other payload and placement fields.`;
  }
  if (wantsAutoIndent && hasRef) {
    return `edit[${index}] "indent" does not apply to "text_ref": the referenced served bytes are copied verbatim. Delete "indent" from the item, or send the lines as "text" to have them re-indented.`;
  }
  if (wantsAutoIndent && hasText && text === "") {
    return `edit[${index}] "indent" has no lines to indent: "text": "" is the deletion payload. Delete "indent" from the item.`;
  }
  // WHY: (ADR-0025) an insertion is validated before `text` so the refusal can tell the model it
  // WHY: sent the right shape with the wrong value, instead of reporting a missing payload.
  if (hasInsert) {
    if (hasAfter && hasBefore) {
      return `edit[${index}] carries both "after" and "before": an insertion picks one side. Keep "after" to add lines below "anchor_from", or "before" to add them above, and delete the other.`;
    }
    const side = hasAfter ? "after" : "before";
    const insertion = hasAfter
      ? (value as Record<string, unknown>).after
      : (value as Record<string, unknown>).before;
    if (typeof insertion !== "string") {
      return `edit[${index}] "${side}" must be a string with \\n line separators: the exact lines to insert next to the anchor line.`;
    }
    // WHY: an empty insertion would report success while changing nothing, which trains the model
    // WHY: to trust a no-op; refuse it at admission instead of folding it into a silent noop item.
    if (insertion === "") {
      return `edit[${index}] "${side}" is empty: an insertion must carry at least one line. To delete a line use "text": "" with that line's anchor.`;
    }
    // WHY: a multi-line anchor range has no single side to insert against, so the target must be one
    // WHY: line — the same constraint `at` carries on a resolved span.
    if (anchor_to !== undefined && anchor_to !== anchor_from) {
      return `edit[${index}] "${side}" inserts next to ONE line, but "anchor_from"/"anchor_to" name a range. Omit "anchor_to" (or make it equal "anchor_from") to insert next to a single line.`;
    }
    return undefined;
  }
  if (hasText) {
    if (typeof text !== "string") {
      return `edit[${index}] "text" must be a string with \\n line separators, not an array. An empty string deletes the range.`;
    }
    return undefined;
  }
  if (!isRec(text_ref)) {
    return `edit[${index}] "text_ref" must be an object { anchor_from, anchor_to, file?, mode }.`;
  }
  const refKeys = new Set(Object.keys(text_ref));
  if (!refKeys.has("mode")) {
    return `edit[${index}] "text_ref" requires "mode": "copy" or "cut".`;
  }
  const refBase = new Set(["anchor_from", "anchor_to", "file", "mode"]);
  const refOffending = [...refKeys].filter((key) => !refBase.has(key));
  if (refOffending.length > 0) {
    return `edit[${index}] "text_ref" has unsupported field(s) ${quoted(refOffending)}; it is { anchor_from, anchor_to, file?, mode }.`;
  }
  const { mode } = text_ref;
  if (mode !== "copy" && mode !== "cut") {
    return `edit[${index}] "text_ref" "mode" must be "copy" or "cut": "mode" is required, so null is not a value here.`;
  }
  const refFile = text_ref.file;
  if ("file" in text_ref && typeof refFile !== "string") {
    return `edit[${index}] "text_ref" "file" must be a string naming the served file to read from — omit "file" to reference this file.`;
  }
  // WHY: (§9.2) an empty "file" was admitted and only failed deep in the loader as
  // WHY: `[E_UNSUPPORTED_FILE] Path is a directory: .` — the field-level refusal belongs here.
  if (refFile === "") {
    return `edit[${index}] "text_ref" "file" must name a served file to read from — an empty string is not a path (omit "file" to reference this file).`;
  }
  if (typeof text_ref.anchor_from !== "string" || typeof text_ref.anchor_to !== "string") {
    return `edit[${index}] "text_ref" "anchor_from"/"anchor_to" must be bare ${HASH_LEN}-char hash anchor strings copied from the served output of the file they name: both anchors are required, so null is not a value here.`;
  }
  return undefined;
}

// WHY: (remediation-2 B3 → ticket-04b) there was previously a second, LEXICAL "same file" test
// WHY: here that refused foreign `mode: "cut"` at admission. One definition owns the question —
// WHY: the engine's realpath classification (`sameResolvedPath`, mutation-engine/pipeline.ts) —
// WHY: and admission stays a pure shape check: a foreign `cut` is ADMITTED and committed as one
// WHY: correlated transaction (`runCutTransaction`, ADR-0028), witnessed through the entry point
// WHY: by `edit.wire-contract.test.ts` and `edit.foreign-cut.test.ts`. Path identity on the real
// WHY: filesystem belongs to the engine seam.
/**
 * The single admission analyzer shared by `normReq`, `prepareEditArguments` and
 * `assertReq` (ticket-04): every entry point rejects the same inputs with the same message, so the
 * tool seam and the engine seam cannot drift apart.
 */
type Admission = { ok: true; request: PreAdmissionRequest } | { ok: false; message: string };

function analyzeRequest(input: unknown): Admission {
  if (!isRec(input)) {
    return { ok: false, message: `${EDIT_PAYLOAD_HINT} ${describeReceived(input)}` };
  }
  const rec = input as Record<string, unknown>;
  const rootBase = new Set(["file", "edits", "mode"]);
  const rootOffending = Object.keys(rec).filter((key) => !rootBase.has(key));
  if (rootOffending.length > 0) {
    return {
      ok: false,
      message:
        `Edit request has unsupported field(s) ${quoted(rootOffending)}; it is exactly ` +
        `{ file, edits: [{ anchor_from, anchor_to, text | text_ref | after | before[, at] }, ...], mode?: "general" | "literal" }. ` +
        describeReceived(input),
    };
  }
  let mode: EditMode | undefined;
  if ("mode" in rec && !isAbsentValue(rec.mode)) {
    if (rec.mode !== "general" && rec.mode !== "literal") {
      return {
        ok: false,
        message: `Edit request "mode" must be "general" or "literal" (absent means "general"). ${EDIT_PAYLOAD_HINT}`,
      };
    }
    mode = rec.mode;
  }
  if (!("file" in rec)) {
    return {
      ok: false,
      message: `Edit request requires "file" (the text file to edit). ${EDIT_PAYLOAD_HINT}`,
    };
  }
  const sanitized = sanitizePath(rec.file);
  if (sanitized === null) {
    return {
      ok: false,
      message: `Edit request "file" must be a non-empty string path to a text file. ${EDIT_PAYLOAD_HINT}`,
    };
  }
  if (!("edits" in rec) || !Array.isArray(rec.edits) || rec.edits.length === 0) {
    return {
      ok: false,
      message: `Edit request requires a non-empty "edits" array. ${EDIT_PAYLOAD_HINT}`,
    };
  }
  const file = sanitized;
  const items = rec.edits as unknown[];
  const failures: string[] = [];
  const edited: EditItem[] = [];
  for (let index = 0; index < items.length; index++) {
    // WHY: (ticket-75) fold BEFORE validation, so the item the gate reads is the item stored.
    const raw = items[index];
    const item = isRec(raw) ? foldAbsentSlots(raw) : raw;
    const refusal = analyzeItem(item, index);
    if (refusal !== undefined) {
      failures.push(refusal);
      continue;
    }
    // SAFETY: `analyzeItem` just admitted this raw record — every field it reads validated, so the
    // SAFETY: item has the `EditItem` shape; TypeScript cannot narrow a `Record<string, unknown>` member.
    edited.push(item as unknown as EditItem);
  }
  // WHY: (ADR-0031) an expand item's span is computed against the buffer it names, so combining it
  // WHY: with other items would need remapping a computed range through earlier items' deltas — refuse
  // WHY: the shape instead of guessing: one expand item per call.
  if (items.length > 1 && edited.some((item) => item.expand === "item")) {
    failures.push(
      `Edit request carries "expand": "item" in a call with ${items.length} items: an expanded item must be the only item in the call — send one expand edit per call.`,
    );
  }

  if (failures.length > 0) {
    return { ok: false, message: `${failures.join(" ")} ${describeReceived(input)}` };
  }
  if (mode !== undefined) return { ok: true, request: { file, edits: edited, mode } };
  return { ok: true, request: { file, edits: edited } };
}

function normalizedItemFrom(item: EditItem): NormalizedEditItem {
  // WHY: a string-replacement item carries its own target; the anchor placeholder is never read by
  // WHY: the engine (the mutate loop dispatches string items before any anchor resolution).
  if (item.old_string !== undefined) {
    return {
      target: { anchor_from: "", anchor_to: "" },
      at: "in-place",
      payload: { kind: "empty" },
      string: { old_string: item.old_string, new_string: item.new_string ?? "" },
    };
  }
  const at = item.at ?? "in-place";
  const payload: DesiredContent =
    item.text_ref !== undefined
      ? { kind: "reference", span: item.text_ref, mode: item.text_ref.mode }
      : item.after !== undefined
        ? { kind: "insert", side: "after", text: item.after }
        : item.before !== undefined
          ? { kind: "insert", side: "before", text: item.before }
          : item.text === ""
            ? { kind: "empty" }
            : { kind: "literal", text: item.text ?? "" };
  // WHY: the wire may omit `anchor_to`; the target is then the single line `anchor_from` names.
  // WHY: The engine always receives a closed pair, so this one defaulting point keeps every
  // WHY: downstream consumer shape-stable and nothing has to test for an absent bound.
  const target: AnchorSpan = {
    anchor_from: item.anchor_from,
    anchor_to: item.anchor_to ?? item.anchor_from,
  };
  return {
    target,
    at,
    payload,
    ...(item.indent === "auto" ? { indent: item.indent } : {}),
    ...(item.expand === "item" ? { expand: item.expand } : {}),
  };
}

export function normReq(input: unknown): NormReqResult {
  const admitted = analyzeRequest(input);
  // SAFETY: input is unvalidated at admission — cast to NormReqResult preserves runtime value for caller validation, narrowed by analyzeRequest refusing invalid shapes
  if (!admitted.ok) return input as NormReqResult;
  const items = admitted.request.edits.map(normalizedItemFrom);
  const record: Record<string, unknown> & { file: string; edits: NormalizedEditItem[] } =
    admitted.request.mode !== undefined
      ? { file: admitted.request.file, edits: items, mode: admitted.request.mode }
      : { file: admitted.request.file, edits: items };
  Object.defineProperty(record, normalizedEdit, {
    value: true,
    enumerable: false,
  });
  return record;
}

export function prepareEditArguments(args: unknown): Record<string, unknown> {
  const admitted = analyzeRequest(args);
  if (admitted.ok) {
    // SAFETY: `analyzeRequest` built this value from the validated record and admitted it, so the
    // SAFETY: widening back to the record shape the schema accepts is sound; the caller consumes it as validated.
    return admitted.request as unknown as Record<string, unknown>;
  }
  throw new DomainError("E_BAD_PAYLOAD", { message: admitted.message });
}

const ROOT_KS = new Set(["file", "edits", "mode"]);

// WHY: bound to the union (§9.12): a list element outside `Placement` fails `pnpm run typecheck`.
const PLACEMENTS = ["in-place", "before", "after"] as const satisfies readonly Placement[];

function isPlacementValue(value: string): value is Placement {
  return (PLACEMENTS as readonly string[]).includes(value);
}

function isNormalizedEditItem(value: unknown): value is NormalizedEditItem {
  if (!isRec(value)) return false;
  // WHY: (ADR-0030/ADR-0031) the engine seam receives the admitted modifiers and nothing else, so a
  // WHY: hand-built item cannot smuggle an unspellable mode past `assertReq`.
  if (value.indent !== undefined && value.indent !== "auto") return false;
  if (value.expand !== undefined && value.expand !== "item") return false;
  // WHY: a string-replacement item carries `string` instead of an anchor target/payload.
  if (isRec(value.string)) {
    const s = value.string;
    return (
      typeof s.old_string === "string" &&
      s.old_string.length > 0 &&
      typeof s.new_string === "string"
    );
  }
  const { target, at, payload } = value;
  if (!isRec(target)) return false;
  if (typeof target.anchor_from !== "string" || typeof target.anchor_to !== "string") return false;
  if (typeof at !== "string" || !isPlacementValue(at)) return false;
  if (!isRec(payload)) return false;
  if (payload.kind === "empty") return true;
  if (payload.kind === "literal") return typeof payload.text === "string";
  if (payload.kind === "reference") {
    return (
      isRec(payload.span) &&
      typeof payload.span.anchor_from === "string" &&
      typeof payload.span.anchor_to === "string" &&
      (payload.mode === "copy" || payload.mode === "cut")
    );
  }
  if (payload.kind === "insert") {
    return (
      (payload.side === "before" || payload.side === "after") && typeof payload.text === "string"
    );
  }
  return false;
}

export function assertReq(request: unknown): asserts request is NormalizedEditRequest {
  if (!isNormalizedEdit(request)) {
    // WHY: a raw (un-normalized) request reaching assertReq must hit the SAME finite key-set gate
    // WHY: as `prepareEditArguments` — one analyzer, one refusal message, both entry points.
    const admitted = analyzeRequest(request);
    if (!admitted.ok) {
      throw new DomainError("E_BAD_PAYLOAD", { message: admitted.message });
    }
    throw new DomainError("E_BAD_PAYLOAD", {
      message:
        "Edit request reached assertReq without normReq: the engine consumes the normalized shape. " +
        EDIT_PAYLOAD_HINT,
    });
  }

  rejectUnknownFields(
    request,
    ROOT_KS,
    "Edit request",
    'Pass "file" (the text file to edit), "edits", and optional "mode" ("general" | "literal").',
  );

  const modeValue = (request as Record<string, unknown>).mode;
  if (modeValue !== undefined && modeValue !== "general" && modeValue !== "literal") {
    throw new DomainError("E_BAD_PAYLOAD", {
      message:
        'Edit request "mode" must be "general" or "literal" (absent means "general"). ' +
        EDIT_PAYLOAD_HINT,
    });
  }

  // WHY: the file was answered at admission (analyzeRequest); the narrowed type carries it here.
  if (!Array.isArray(request.edits) || request.edits.length === 0) {
    throw new DomainError("E_BAD_PAYLOAD", {
      message: 'Edit request requires a non-empty "edits" array.',
    });
  }

  for (let index = 0; index < request.edits.length; index++) {
    const item = request.edits[index];
    if (!isNormalizedEditItem(item)) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Edit request edits[${index}] must be { target, at, payload } with exactly one payload: text content, a served-span reference with mode "copy" or "cut", or a deletion (no content).`,
      });
    }
    // WHY: (ticket-04 item (i), remediation-2 B4) the wire folds `"text": ""` into the deletion
    // WHY: payload, so this guard is a defense for direct `assertReq` callers only; the
    // WHY: enforcement point for the engine seam is the parse guard in
    // WHY: `mutation-engine/pipeline.ts` (`parseEdits`, same message), which `execute()` cannot
    // WHY: bypass. Naming the wire field `"text"` keeps the model-actionable wording.
    if (item.payload.kind === "literal" && item.payload.text === "") {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Edit request edits[${index}] "text" must carry at least one line; "text": "" is the deletion payload. Nothing was written.`,
      });
    }
  }
}
