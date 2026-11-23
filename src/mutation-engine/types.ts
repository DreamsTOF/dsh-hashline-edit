/**
 * SAFETY: MutationEngine types — typed boundary for the deep mutation seam.
 *
 * Vocabulary: range, span, served span, drift, drift notice, payload contract
 * — see GLOSSARY.md.
 */

import type { LineEnding } from "../edit-diff.js";
import type { ResolvedRange } from "../served-session/serve-render.js";
import type { HashStore } from "../hash-store.js";
import type { SpanProvider } from "../read-expansion/span-expansion.js";
import type { IndentSummary } from "./edit-indent.js";

// WHY: Re-export pipeline-facing options — validated once at admission (edit.ts),
// WHY: trusted inside the engine. No `any`.
export interface PipelineOptions {
  /** Workspace root used to re-assert lifecycle path boundaries at commit time. */
  workspaceRoot?: string;
  accessMode?: number;
  signal?: AbortSignal;
  store?: HashStore;
  noPersist?: boolean;
  sessionKey?: string;
  /**
   * TEST-ONLY fault-injection seam (ticket-04b §3): invoked inside a correlated write transaction
   * AFTER the first file's rename is durably committed and BEFORE the next file's rename. A throw
   * here lands inside the rename window — the cut path's target-then-sources order, or a multi-file
   * edit's plan order — which is exactly the half-applied state the intent record and next-run
   * repair must resolve.
   */
  onCutBetweenWrites?: (committedAbsolutePath: string) => void | Promise<void>;
  /**
   * TEST-ONLY observation seam (ticket-04b remediation-2 R2): invoked inside a correlated write
   * transaction (a foreign-source cut, or a multi-file edit) BEFORE the first rename, while no byte
   * of the transaction has landed. The rule under test is write-AHEAD: the intent record must
   * already be durable at the moment of the first mutation — an existence check taken inside the
   * window cannot show that.
   */
  onBeforeFirstCutWrite?: () => void | Promise<void>;
  /**
   * TEST-ONLY mid-member fault seam: called after a move's rename is durable and before its
   * destination content is rewritten, so the rollback of that in-flight member is exercised.
   */
  onAfterMoveRename?: (toAbsolutePath: string) => void | Promise<void>;
  /**
   * Override seam for `expand: "item"` (ADR-0031): the AST span provider the expansion reads. Absent
   * uses the lazily created AST provider, so a caller that never expands a node wires nothing.
   */
  spanProvider?: SpanProvider;
}

/**
 * The honest outcome of a failed multi-member commit's rollback attempt. `restored` members are
 * proven back at their pre-images; `remaining` members were not rolled back; `uncertain` members
 * are those whose rollback attempt itself threw, so neither state can be claimed for them.
 */
export interface TransactionRecoveryReport {
  restored: string[];
  remaining: string[];
  uncertain: string[];
}

/**
 * (ticket-04b) One foreign `mode: "cut"` item as seen by the pre-pass: the submitted span anchors
 * in the named file. The target call materializes the span bytes to a literal; the matching
 * retirement runs as a first-class edit against THIS file (its own load, lease verification,
 * batch gate, undo, and store commit) inside the same transaction.
 */
export interface ForeignCutRecord {
  refFile: string;
  absolutePath: string;
  spanFrom: string;
  spanTo: string;
}

/**
 * The file-lifecycle action one transaction member carries.
 *
 * This is the engine-local vocabulary: apply_patch's plan IR maps onto it in
 * `src/apply-patch/commit.ts` so the mutation engine never imports the apply-patch layer.
 * Absent is an ordinary in-place edit.
 */
export type MemberLifecycle =
  | { kind: "keep" }
  | { kind: "add"; createdDirs: readonly string[] }
  | { kind: "delete" }
  | {
      kind: "move";
      fromAbsolutePath: string;
      toAbsolutePath: string;
      createdDirs: readonly string[];
    };

// WHY: Internal: the engine's view of one file's mutation outcome.
// WHY: Mirrors `ProcessedEditFile` from the old pipeline — kept here as the engine's owned fact.
export interface ProcessedEditFile {
  path: string;
  absolutePath: string;
  originalNormalized: string;
  result: string;
  bom: string;
  originalEnding: LineEnding;
  warnings: string[];
  originalHashes: string[];
  resultHashes: string[];
  /**
   * The working buffer's line identity for `result`, indexed by line (entry `i` is line `i + 1`),
   * `null` for a line this batch created. The post-write commit persists it verbatim (spec §3.2.4
   * step 1) so surviving lines keep their exact `line_id` without re-pairing against S_latest.
   */
  resultLineIds: (number | null)[];
  /**
   * Legacy v6 blocked-hashes payload for this batch: the union of every applied item's removed
   * hashes. Applied once, after `writeAtomic` succeeds (spec §3.2.4 step 4), so a batch that
   * writes nothing retires nothing. In-memory only until the post-write commit persists it.
   */
  removedHashes: ReadonlySet<string>;
  appliedCount: number;
  noopCount: number;
  totalAddedLines: number;
  totalRemovedLines: number;
  driftNotice: string | undefined;
  /**
   * Union of the call's edited intervals. A lone insertion publishes the zero-width inverted
   * form (`startLine = point + 1 > endLine = point`, the ticket-01 drift contract): do NOT
   * normalize it to a width-1 range — an insertion mutates no line, and fabricating a width
   * would claim a target line that survives byte-identical, which the identity bookkeeping
   * and the drift `deltaBefore` arithmetic both rely on.
   */
  range: ResolvedRange;
  editedIntervals: ResolvedRange[];
  literalDeclarations: number;
  /**
   * (ticket-04b) The foreign `mode: "cut"` items this call materialized, in submission order.
   * Empty unless the request carried a foreign-source cut. `apply()` turns a non-empty set into a
   * correlated two-file transaction; the in-memory buffer itself never touches these files.
   */
  foreignCuts: ForeignCutRecord[];
  /**
   * apply_patch lifecycle action for this member; absent is an ordinary edit. The correlated
   * transaction reads it for pre-image capture, commit ordering, rollback and undo-row shape.
   */
  lifecycle?: MemberLifecycle;
}

/** Where one item's replacement landed, in pre-item coordinates. */
interface ItemMutationSpan {
  startLine: number;
  endLine: number;
  inserted: number;
}

/**
 * The outcome of applying ONE edit item. Both the range path (`applyOneEdit`) and the
 * `expand: "item"` path (`applyExpandedItem`) return it, so the mutate loop's identity bookkeeping,
 * counting, drift scan and commit are shared rather than forked per payload shape.
 */
interface AppliedItemOutcome {
  kind: "applied";
  content: string;
  hashes: string[];
  removedHashes: Set<string>;
  range: ResolvedRange;
  firstChangedLine: number | undefined;
  lastChangedLine: number | undefined;
  anchorWarnings: string[] | undefined;
  literalBypass: boolean;
  neverServedCount: number;
  /** A span-ref move's retired source span, in pre-item coordinates. */
  sourceRange: ResolvedRange | undefined;
  /** Every line region the item mutated; the identity map splices exactly these. */
  mutationSpans: ItemMutationSpan[] | undefined;
  /** Honest per-item line counts for a span-ref item. */
  mutationStats: { addedLines: number; removedLines: number } | undefined;
  /** The applied auto-indentation, when `indent: "auto"` changed the payload. */
  indent?: IndentSummary;
}

/** The outcome of an item whose replacement left the bytes unchanged. */
interface NoopItemOutcome {
  kind: "noop";
  range: ResolvedRange;
  noopEdit: { loc: string; currentContent: string } | undefined;
  anchorWarnings: string[] | undefined;
  literalBypass: boolean;
  neverServedCount: number;
  indent?: IndentSummary;
}

/** One item's outcome: applied, or a noop that wrote nothing. */
export type ItemApplyOutcome = AppliedItemOutcome | NoopItemOutcome;
