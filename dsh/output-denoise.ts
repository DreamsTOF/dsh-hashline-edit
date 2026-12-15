/**
 * Program-level echo denoise and transparent preview de-duplication for
 * compact-batching run_code programs, ported into dsh-hashline-edit as a pure
 * TypeScript module (no host wiring).
 *
 * Adapted from dsh-infocus 0.1.1 (MIT), https://github.com/HinataYoki/dsh-infocus
 * (src/output.js, src/hooks.js; Copyright (c) 2026 天幽yoki). The recognizers
 * and pipeline here are rewritten for this plugin's tool value shapes:
 * `read` returns `{text, warning?, presentation?, page?}`, `edit` returns
 * `{content: [{type:'text', text}], details}`, `write` returns
 * `{path, operation, before, after}`, and `msys_bash` returns flat
 * `{status, exitCode, signal?, stdout, stderr, truncated, ...}` fields.
 *
 * MIT License
 *
 * Copyright (c) 2026 天幽yoki
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Module contract: all decisions are based on complete, verifiable values. Any
 * text that cannot be matched exactly, or that a program rewrote/concatenated,
 * is left byte-for-byte untouched. The host result (`result.value`) is never
 * modified; only the root `run_code` model-facing content is replaced.
 *
 * @module dsh-hashline-edit/output-denoise
 */
import { inspect } from "node:util";
import { classifyShellLine, sampleShellText } from "../src/shell-output-compact.js";

/** Tools whose completed results can be echoed by a program. */
export const ECHO_TOOLS: readonly string[] = Object.freeze([
  "read",
  "rg",
  "edit",
  "write",
  "msys_bash",
  "glob",
  "glob_result",
  "job_output",
]);
const ECHO_TOOL_SET: ReadonlySet<string> = new Set(ECHO_TOOLS);
/** Tools whose rendered output is a whole preview eligible for transparent reuse. */
const PREVIEW_TOOLS: ReadonlySet<string> = new Set(["read", "rg", "glob", "glob_result"]);

export const PROGRAM_OUTPUT_BUDGET = 12 * 1024;
export const EXCERPT_KEEP_BYTES = 1950;
export const MIN_ECHO_BYTES = 512;
export const MIN_PREVIEW_BYTES = 256;
export const MAX_REGISTERED_FORMS = 256;
export const MAX_REGISTERED_BYTES = 8 * 1024 * 1024;
export const MAX_PUBLISHED_RESULTS = 8;
export const MSYS_BASH_MIN_STDOUT_BYTES = 512;
export const FOLD_MIN_RUN = 12;
export const DEDUP_HINT =
  "[compact-batching: identical to an earlier preview in this turn. Request the target again to see it.]";
const INSPECT_FORMS_PER_RESULT = 12;
const FOLD_LINE_LIMIT = 80_000;

const FAILED_STATUS: ReadonlySet<string> = new Set([
  "failed",
  "cancelled",
  "canceled",
  "rejected",
  "running",
  "stopping",
  "pending",
  "partial",
  "partial_completion",
  "unknown",
  "conflict",
  "error",
]);
const SUCCESS_LINE = /^\s*(?:ok\s+\d+\s+-|PASS\s+|✓\s+)/u;
const PROGRESS_LINE = /^\s*(?:progress|loading|processing)\b/iu;
// WHY: diagnostics, skipped/todo cases and failures are never folded away.
const DIAGNOSTIC_LINE =
  /\b(?:not ok|skip(?:ped)?|todo|assert(?:ion)?|fail(?:ed|ures?)?|error|exception|panic|warn(?:ing)?s?)\b|[✖×❌]/iu;

/** A model-facing text content block. */
interface TextContentBlock {
  readonly type: string;
  readonly text: string;
  readonly [key: string]: unknown;
}

/** Minimal host tool-execution shape consumed by the echo pipeline. */
interface EchoExecution {
  readonly name?: string;
  readonly host?: unknown;
  readonly parent?: { readonly token?: unknown; readonly host?: unknown } | undefined;
  readonly token?: unknown;
  readonly signal?: { readonly aborted?: boolean } | undefined;
  readonly agent?: { readonly session?: unknown } | undefined;
  readonly turn?: unknown;
}

/** Minimal host tool-result shape consumed by the echo pipeline. */
interface EchoResult {
  readonly isError?: boolean;
  readonly value?: unknown;
  readonly content?: unknown;
}

/** A root decision as returned by the host dispatch pipeline. */
interface RootDecision {
  readonly kind: string;
  readonly [key: string]: unknown;
}

/** Result of splitting root content into the log prefix and footer blocks. */
interface SplitRootContent {
  readonly logBlocks: TextContentBlock[];
  readonly footerBlocks: TextContentBlock[];
}

/** One session event as read by the published-preview scanner (only fields we use). */
interface SessionEvent {
  readonly type?: string;
  readonly data?: SessionEventData;
}

interface SessionEventData {
  readonly callId?: unknown;
  readonly name?: unknown;
  readonly turn?: unknown;
  readonly message?: SessionMessage;
}

interface SessionMessage {
  readonly isError?: unknown;
  readonly toolCallId?: unknown;
  readonly content?: unknown;
  readonly source?: { readonly callId?: unknown } | undefined;
}

/** One successful published tool result, plus its resolved tool name. */
interface PublishedEntry {
  texts: string[];
  isError: boolean;
  callId: unknown;
  name: string | undefined;
}

/** Backwards scan of the current turn's published tool results. */
interface PublishedScan {
  readonly results: PublishedEntry[];
  readonly latest: PublishedEntry | null;
}

/** Mutable per-session dedup state. */
interface SessionState {
  turn: unknown;
  hinted: string | undefined;
  published: Map<string, boolean>;
}

/** A registered echo form. */
interface EchoForm {
  readonly text: string;
  readonly bytes: number;
  readonly kind: string;
  dedup: boolean;
  readonly tools: Set<string>;
}

/** A candidate echo match inside one log stream. */
interface EchoMatch {
  readonly at: number;
  readonly end: number;
  readonly form: EchoForm;
  readonly bytes: number;
}

interface CompressionCandidate extends EchoMatch {
  readonly logIndex: number;
  readonly trailingBytes: number;
}

type CompressionDecision =
  | { readonly compressed: false }
  | { readonly compressed: true; readonly keepBytes: number };

/** Options accepted by `ProgramOutput` and (forwarded) `OutputDenoise`. */
interface ProgramOutputOptions {
  readonly budget?: number;
  readonly excerptKeepBytes?: number;
  readonly minEchoBytes?: number;
  readonly minRegisteredBytes?: number;
  readonly minPreviewBytes?: number;
  readonly maxForms?: number;
  readonly maxBytes?: number;
  readonly maxPrograms?: number;
}

interface ResolvedProgramOptions {
  readonly budget: number;
  readonly excerptKeepBytes: number;
  readonly minEchoBytes: number;
  readonly minRegisteredBytes: number;
  readonly minPreviewBytes: number;
  readonly maxForms: number;
  readonly maxBytes: number;
}

interface CompactInput {
  readonly logs?: string[] | undefined;
  readonly content?: TextContentBlock[] | undefined;
  readonly events?: unknown;
  readonly sessionState?: SessionState | undefined;
  readonly publishedPreviews?: Map<string, boolean> | undefined;
  readonly allowDedup?: boolean | undefined;
}

interface ApplyHooks {
  readonly warn?: (message: string) => void;
}

interface RecordHooks {
  readonly warn?: (message: string) => void;
}

interface OutputDenoiseEnabledOptions {
  readonly config?: { readonly outputDenoise?: unknown } | null | undefined;
  readonly platform?: string;
  readonly arch?: string;
  readonly preset?: boolean;
}

/**
 * Whether output denoise is active for an Agent. It is a Windows x64 +
 * compact-batching preset capability; config.outputDenoise=false disables it.
 * @param options - resolved config, platform, arch and preset predicate result.
 * @returns true only when the feature should run.
 */
export function outputDenoiseEnabled({
  config,
  platform = process.platform,
  arch = process.arch,
  preset = false,
}: OutputDenoiseEnabledOptions = {}): boolean {
  if (config?.outputDenoise === false || config?.outputDenoise === null) return false;
  if (config?.outputDenoise !== undefined && config?.outputDenoise !== true) return false;
  return platform === "win32" && arch === "x64" && preset === true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTextBlock(value: unknown): value is TextContentBlock {
  return isPlainObject(value) && value.type === "text" && typeof value.text === "string";
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Whether a successful msys_bash result is complete enough for echo recording:
 * completed exit 0, no signal, no truncation, no spill paths and no error.
 * @param value - msys_bash canonical value.
 * @returns true only for a fully settled successful foreground result.
 */
export function msysBashOutputSafe(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.status !== "completed" || value.exitCode !== 0) return false;
  if (value.signal) return false;
  if (value.truncated === true) return false;
  if (value.stdoutSpillPath || value.stderrSpillPath) return false;
  if (value.error !== undefined) return false;
  return true;
}

/**
 * Whether a sub-tool result may contribute echo forms. Errors, cancelled or
 * failed receipts, incomplete observations, host-bound calls and tools outside
 * the recognised set are all excluded.
 * @param exec - ToolExecution for the sub-call.
 * @param result - final ToolExecutionResult (post-execute/tools-result shape).
 * @returns true when the value can be recorded as an echo source.
 */
export function eligibleEchoResult(
  exec: EchoExecution | null | undefined,
  result: EchoResult | null | undefined,
): boolean {
  if (!exec) return false;
  if (exec.name === undefined || !ECHO_TOOL_SET.has(exec.name)) return false;
  if (exec.host || exec.parent?.host) return false;
  if (!result || result.isError === true) return false;
  const value = result.value;
  if (!isPlainObject(value)) return false;
  if (value.error) return false;
  if (value.cancelled === true || value.canceled === true || value.failure) return false;
  if (value.incomplete !== undefined) return false;
  const coverage = value.coverage;
  if (isPlainObject(coverage) && coverage.isComplete === false) return false;
  if (value.complete === false || value.pageComplete === false || value.scanComplete === false)
    return false;
  if (value.truncated === true) return false;
  if (typeof value.status === "string" && FAILED_STATUS.has(value.status)) return false;
  if (exec.name === "msys_bash" && !msysBashOutputSafe(value)) return false;
  if (exec.name === "job_output") {
    const job = value.job;
    const status = isPlainObject(job) ? job.status : undefined;
    if (status !== undefined && status !== "completed") return false;
  }
  return true;
}

/**
 * Split root run_code content into the program-log prefix and trailing host
 * footer text blocks. The host appends footers such as the sandbox
 * enforcement notice as separate text blocks after the program log block.
 * The minimal non-empty prefix of text blocks whose concatenated text
 * strictly equals `logs.join('')` is the log content; every later text block
 * is a footer and is preserved verbatim. Returns undefined when any block is
 * not a text block, the prefix never matches, or an empty log has no leading
 * empty log block.
 * @param content - result.content blocks from the root run_code result.
 * @param logs - value.logs string array from the root run_code result.
 * @returns `{ logBlocks, footerBlocks }`, or undefined when ineligible.
 */
export function splitRootContent(content: unknown, logs: unknown): SplitRootContent | undefined {
  if (!Array.isArray(content) || content.length === 0) return undefined;
  if (!Array.isArray(logs) || logs.some((log) => typeof log !== "string")) return undefined;
  if (content.some((block) => !isTextBlock(block))) return undefined;
  const blocks = content as TextContentBlock[];
  const target = (logs as string[]).join("");
  if (target === "") {
    if (blocks[0].text !== "") return undefined;
    return { logBlocks: blocks.slice(0, 1), footerBlocks: blocks.slice(1) };
  }
  let accumulated = "";
  for (let index = 0; index < blocks.length; index += 1) {
    accumulated += blocks[index].text;
    if (accumulated === target)
      return { logBlocks: blocks.slice(0, index + 1), footerBlocks: blocks.slice(index + 1) };
    if (accumulated.length >= target.length) return undefined;
  }
  return undefined;
}

/**
 * Whether the root run_code result/decision has the exact shape this module
 * may rewrite: accepted, not failed, not aborted, no policy replacement,
 * complete (not output-truncated), all-text content whose minimal leading log
 * block prefix equals the program log stream (trailing host footer text
 * blocks are allowed and preserved).
 * @param exec - root run_code ToolExecution.
 * @param result - dispatch result before post-execute policy.
 * @param decision - decision returned by `next()`.
 * @returns true when content-only compaction is permitted.
 */
export function eligibleRootOutput(
  exec: EchoExecution | null | undefined,
  result: EchoResult | null | undefined,
  decision: RootDecision | null | undefined,
): boolean {
  if (!exec || exec.name !== "run_code" || exec.parent !== undefined) return false;
  if (!decision || decision.kind !== "accept") return false;
  if (Object.hasOwn(decision, "content") || Object.hasOwn(decision, "value")) return false;
  if (!result || result.isError === true) return false;
  if (exec.signal?.aborted) return false;
  const value = result.value;
  if (!isPlainObject(value) || value.outputTruncated === true) return false;
  const logs = value.logs;
  if (!Array.isArray(logs) || logs.some((log) => typeof log !== "string")) return false;
  return splitRootContent(result.content, logs) !== undefined;
}

function lineKind(line: string): "success" | "progress" | undefined {
  if (DIAGNOSTIC_LINE.test(line)) return undefined;
  if (SUCCESS_LINE.test(line)) return "success";
  if (PROGRESS_LINE.test(line)) return "progress";
  return undefined;
}

/**
 * Fold runs of at least 12 consecutive successful test lines (`ok N -`,
 * `PASS`, `✓`) or identical progress lines (`progress`/`loading`/`processing`).
 * Keep the first and last line of each run and insert an explicit omission
 * marker between them. Everything else, including diagnostics and partial
 * runs, stays byte-for-byte unchanged.
 * @param text - one text stream to scan.
 * @returns the folded text, or the original text when nothing folded.
 */
export function foldRuns(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const lines = text.split("\n");
  if (lines.length > FOLD_LINE_LIMIT) return text;
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const start = index;
    const kind = lineKind(lines[start]);
    if (kind === undefined) {
      out.push(lines[start]);
      index += 1;
      continue;
    }
    index += 1;
    if (kind === "success") {
      while (index < lines.length && lineKind(lines[index]) === "success") index += 1;
    } else {
      while (index < lines.length && lines[index] === lines[start]) index += 1;
    }
    const count = index - start;
    if (count >= FOLD_MIN_RUN) {
      const noun = kind === "success" ? "passing tests" : "repeated lines";
      out.push(lines[start], `[compact-batching: ${count - 2} ${noun} omitted]`, lines[index - 1]);
    } else {
      for (let cursor = start; cursor < index; cursor += 1) out.push(lines[cursor]);
    }
  }
  const folded = out.join("\n");
  return folded === text ? text : folded;
}

function omissionMarker(omitted: number): string {
  return `[compact-batching: ${omitted} bytes omitted; re-read with offset/limit or inspect selected fields]`;
}

function markerBlockBytes(omitted: number): number {
  return 2 + byteLength(omissionMarker(omitted));
}

/**
 * Replace the middle of a long text with its head and tail (about keepBytes
 * total, adjusted to UTF-8 boundaries) plus an explicit omission marker. A
 * text that already fits is returned unchanged.
 * @param text - original echo text.
 * @param keepBytes - target head+tail byte budget (marker is additional).
 * @returns excerpted text, or text unchanged.
 */
export function excerptText(text: string, keepBytes: number, failureFirst = false): string {
  if (typeof text !== "string" || text.length === 0) return text;
  const keep = Math.max(0, Math.floor(keepBytes));
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= keep) return text;
  if (
    failureFirst &&
    keep >= 256 &&
    text.split("\n").some((line) => classifyShellLine(line) !== undefined)
  )
    return sampleShellText(text, keep);
  let headEnd = Math.floor(keep / 2);
  while (headEnd > 0 && (buf[headEnd] & 0xc0) === 0x80) headEnd -= 1;
  let tailStart = buf.length - (keep - headEnd);
  if (tailStart < headEnd) tailStart = headEnd;
  while (tailStart < buf.length && (buf[tailStart] & 0xc0) === 0x80) tailStart += 1;
  const omitted = buf.length - headEnd - (buf.length - tailStart);
  if (omitted <= 0) return text;
  const head = buf.subarray(0, headEnd).toString("utf8");
  const tail = buf.subarray(tailStart).toString("utf8");
  return head + "\n" + omissionMarker(omitted) + "\n" + tail;
}

function addInspectForms(
  record: (text: string, kind: string, dedup: boolean) => void,
  root: unknown,
): void {
  let count = 0;
  const seen = new Set<unknown>();
  const queue: { value: unknown; depth: number }[] = [{ value: root, depth: 0 }];
  while (queue.length > 0 && count < INSPECT_FORMS_PER_RESULT) {
    const item = queue.shift();
    if (item === undefined) break;
    const value = item.value;
    if (value === null || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    try {
      const json = JSON.stringify(value);
      if (typeof json !== "string") continue;
      const parsed: unknown = JSON.parse(json);
      if (parsed === null || typeof parsed !== "object") continue;
      const text = inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null });
      if (typeof text === "string" && text.length > 0) {
        record(text, "inspect", false);
        count += 1;
      }
    } catch {
      /* WHY: cycles, getters and non-JSON values are never inspect-registered */
    }
    if (item.depth < 2) {
      let children: unknown[];
      try {
        children = Array.isArray(value) ? value : Object.values(value);
      } catch {
        children = [];
      }
      for (const child of children) {
        if (child !== null && typeof child === "object")
          queue.push({ value: child, depth: item.depth + 1 });
      }
    }
  }
}

/**
 * Per-program registry of exact echo forms and the root-output compactor.
 */
export class ProgramOutput {
  #forms = new Map<string, EchoForm>();
  #firstLine = new Map<string, EchoForm[]>();
  #bytes = 0;
  #options: ResolvedProgramOptions;

  constructor(options: ProgramOutputOptions = {}) {
    this.#options = {
      budget: options.budget ?? PROGRAM_OUTPUT_BUDGET,
      excerptKeepBytes: options.excerptKeepBytes ?? EXCERPT_KEEP_BYTES,
      minEchoBytes: options.minEchoBytes ?? MIN_ECHO_BYTES,
      minRegisteredBytes: options.minRegisteredBytes ?? MIN_PREVIEW_BYTES,
      minPreviewBytes: options.minPreviewBytes ?? MIN_PREVIEW_BYTES,
      maxForms: options.maxForms ?? MAX_REGISTERED_FORMS,
      maxBytes: options.maxBytes ?? MAX_REGISTERED_BYTES,
    };
  }

  /** Number of unique registered echo forms. */
  get size(): number {
    return this.#forms.size;
  }

  /** Total bytes retained as registered echo forms. */
  get bytes(): number {
    return this.#bytes;
  }

  /**
   * Record the exact echo forms of one final sub-tool result. The caller has
   * already checked eligibility; raw recognizers are repeated here for direct
   * unit use.
   * @param name - sub-tool name.
   * @param value - final canonical value.
   * @param content - final model-facing content blocks.
   */
  recordResult(name: string, value: unknown, content: unknown): void {
    if (!ECHO_TOOL_SET.has(name) || !isPlainObject(value)) return;
    const preview = PREVIEW_TOOLS.has(name);
    if (
      Array.isArray(content) &&
      content.length > 0 &&
      content.every((block) => isTextBlock(block))
    ) {
      const blocks = (content as TextContentBlock[]).map((block) => block.text);
      blocks.forEach((text, index) => this.#add(text, "content", preview && index === 0, name));
      const joined = blocks.join("\n");
      if (joined !== "" && (blocks.length > 1 || joined !== blocks[0]))
        this.#add(joined, "rendered", preview, name);
    }
    const field = (text: unknown, kind: string, dedup = false): void => {
      if (typeof text === "string" && text.length > 0) this.#add(text, kind, dedup, name);
    };
    switch (name) {
      case "read":
        field(value.text, "raw", true);
        field(value.warning, "raw", false);
        break;
      case "rg":
        field(value.note, "note", false);
        break;
      case "edit":
        if (Array.isArray(value.content)) {
          for (const block of value.content)
            if (isTextBlock(block)) field(block.text, "raw", false);
        }
        break;
      case "msys_bash":
        if (msysBashOutputSafe(value)) {
          if (
            typeof value.stdout === "string" &&
            byteLength(value.stdout) >= MSYS_BASH_MIN_STDOUT_BYTES
          )
            field(value.stdout, "stdout", false);
          field(value.stderr, "stderr", false);
        }
        break;
      case "write":
        // WHY: the host write value carries before/after; `content` is accepted when another writer supplies it in their place.
        field(value.before, "raw", false);
        field(value.after, "raw", false);
        field(value.content, "raw", false);
        break;
      case "job_output":
        field(value.text, "raw", false);
        break;
      default:
        break;
    }
    try {
      const json = JSON.stringify(value);
      if (typeof json === "string") this.#add(json, "json", false, name);
    } catch {
      /* WHY: non-lossless values are not registered */
    }
    addInspectForms((text, kind, dedup) => this.#add(text, kind, dedup, name), value);
  }

  #add(text: unknown, kind: string, dedup: boolean, tool: string): void {
    if (typeof text !== "string" || text.length === 0) return;
    const existing = this.#forms.get(text);
    if (existing !== undefined) {
      if (dedup) {
        existing.dedup = true;
        if (typeof tool === "string") existing.tools.add(tool);
      }
      return;
    }
    const bytes = byteLength(text);
    if (bytes < this.#options.minRegisteredBytes) return;
    if (this.#forms.size >= this.#options.maxForms) return;
    if (this.#bytes + bytes > this.#options.maxBytes) return;
    const form: EchoForm = {
      text,
      bytes,
      kind,
      dedup: dedup === true,
      tools: new Set(dedup && typeof tool === "string" ? [tool] : []),
    };
    this.#forms.set(text, form);
    this.#bytes += bytes;
    this.#index(form);
    const folded = foldRuns(text);
    if (folded !== text && !this.#forms.has(folded)) {
      const foldedBytes = byteLength(folded);
      if (
        foldedBytes >= this.#options.minRegisteredBytes &&
        this.#forms.size < this.#options.maxForms &&
        this.#bytes + foldedBytes <= this.#options.maxBytes
      ) {
        const variant: EchoForm = {
          text: folded,
          bytes: foldedBytes,
          kind: `${kind}-folded`,
          dedup: false,
          tools: new Set(),
        };
        this.#forms.set(folded, variant);
        this.#bytes += foldedBytes;
        this.#index(variant);
      }
    }
  }

  #index(form: EchoForm): void {
    const newline = form.text.indexOf("\n");
    let first = newline === -1 ? form.text : form.text.slice(0, newline);
    if (first.endsWith("\r")) first = first.slice(0, -1);
    let list = this.#firstLine.get(first);
    if (list === undefined) {
      list = [];
      this.#firstLine.set(first, list);
    }
    list.push(form);
  }

  #findMatches(text: string): EchoMatch[] {
    if (this.#forms.size === 0 || typeof text !== "string" || text.length === 0) return [];
    const matches: EchoMatch[] = [];
    let position = 0;
    let guard = 0;
    while (position < text.length && guard < 100_000) {
      guard += 1;
      let lineEnd = text.indexOf("\n", position);
      if (lineEnd === -1) lineEnd = text.length;
      let keyEnd = lineEnd;
      if (keyEnd > position && text[keyEnd - 1] === "\r") keyEnd -= 1;
      const key = text.slice(position, keyEnd);
      const candidates = this.#firstLine.get(key);
      let best: EchoForm | undefined;
      if (candidates !== undefined) {
        for (const form of candidates) {
          if (!text.startsWith(form.text, position)) continue;
          const end = position + form.text.length;
          if (!endsAtLineBoundary(text, end, form.text)) continue;
          if (best === undefined || form.text.length > best.text.length) best = form;
        }
      }
      if (best !== undefined) {
        const end = position + best.text.length;
        matches.push({ at: position, end, form: best, bytes: best.bytes });
        position = nextLineStart(text, end);
        continue;
      }
      if (lineEnd >= text.length) break;
      position = lineEnd + 1;
    }
    return matches;
  }

  #wholePreview(text: string): { form: EchoForm; trailing: string } | undefined {
    if (this.#forms.size === 0 || typeof text !== "string" || text.length === 0) return undefined;
    const stripped = stripOneTrailingNewline(text);
    const keys = stripped === text ? [text] : [stripped, text];
    for (const key of keys) {
      const form = this.#forms.get(key);
      if (form === undefined || !form.dedup || form.bytes < this.#options.minPreviewBytes) continue;
      return { form, trailing: text.slice(key.length) };
    }
    return undefined;
  }

  #displayForms(text: string): string[] {
    const forms = new Set<string>([text]);
    const folded = foldRuns(text);
    if (folded !== text) forms.add(folded);
    const keep = this.#options.excerptKeepBytes;
    const snapshot = Array.from(forms);
    for (const candidate of snapshot) {
      const excerpted = excerptText(candidate, keep);
      if (excerpted !== candidate) forms.add(excerpted);
    }
    return [...forms];
  }

  #compress(logs: string[]): string[] {
    if (this.#forms.size === 0) return logs;
    const candidates: CompressionCandidate[] = [];
    for (let logIndex = 0; logIndex < logs.length; logIndex += 1) {
      const text = logs[logIndex];
      if (typeof text !== "string" || text.length === 0) continue;
      for (const match of this.#findMatches(text)) {
        if (match.bytes < this.#options.minEchoBytes) continue;
        let trailingBytes = 0;
        if (match.end < text.length && !match.form.text.endsWith("\n")) {
          if (text[match.end] === "\r" && text[match.end + 1] === "\n") trailingBytes = 2;
          else if (text[match.end] === "\n") trailingBytes = 1;
        }
        candidates.push({ ...match, logIndex, trailingBytes });
      }
    }
    if (candidates.length === 0) return logs;
    const keepCap = this.#options.excerptKeepBytes;
    const order = candidates
      .map((candidate, index) => ({ candidate, index }))
      .sort(
        (left, right) => left.candidate.bytes - right.candidate.bytes || left.index - right.index,
      );
    const decisions = new Map<number, CompressionDecision>();
    const reservedTrailing = candidates.reduce(
      (sum, candidate) => sum + candidate.trailingBytes,
      0,
    );
    let remaining = Math.max(0, this.#options.budget - reservedTrailing);
    for (let k = 0; k < order.length; k += 1) {
      const { candidate, index } = order[k];
      const remainingCount = order.length - k;
      const share = Math.floor(Math.max(0, remaining) / remainingCount);
      const capDisplay =
        candidate.bytes <= keepCap
          ? candidate.bytes
          : keepCap + markerBlockBytes(Math.max(0, candidate.bytes - keepCap));
      const target = Math.min(capDisplay, share);
      if (candidate.bytes <= target) {
        decisions.set(index, { compressed: false });
        remaining -= candidate.bytes;
        continue;
      }
      let keep = Math.min(candidate.bytes - 1, keepCap);
      for (let iteration = 0; iteration < 8; iteration += 1) {
        const omitted = candidate.bytes - keep;
        const need = keep + markerBlockBytes(omitted);
        if (need <= target) break;
        keep -= need - target;
        if (keep < 0) {
          keep = 0;
          break;
        }
      }
      keep = Math.floor(keep);
      const omitted = candidate.bytes - keep;
      const display = keep + markerBlockBytes(omitted);
      if (display >= candidate.bytes) {
        decisions.set(index, { compressed: false });
        remaining -= candidate.bytes;
      } else {
        decisions.set(index, { compressed: true, keepBytes: keep });
        remaining -= display;
      }
    }
    const output = logs.slice();
    for (let logIndex = 0; logIndex < output.length; logIndex += 1) {
      const replacements: {
        candidate: CompressionCandidate;
        decision: { readonly compressed: true; readonly keepBytes: number };
      }[] = [];
      for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex += 1) {
        const candidate = candidates[candidateIndex];
        if (candidate.logIndex !== logIndex) continue;
        const decision = decisions.get(candidateIndex);
        if (decision?.compressed !== true) continue;
        replacements.push({ candidate, decision });
      }
      if (replacements.length === 0) continue;
      let text = output[logIndex];
      replacements.sort((left, right) => right.candidate.at - left.candidate.at);
      for (const { candidate, decision } of replacements) {
        const matched = text.slice(candidate.at, candidate.end);
        text =
          text.slice(0, candidate.at) +
          excerptText(matched, decision.keepBytes, candidate.form.kind === "stdout") +
          text.slice(candidate.end);
      }
      output[logIndex] = text;
    }
    return output;
  }

  /**
   * Rewrite only the model-facing content of one root run_code result.
   * @param input - logs (string[]), content (text blocks), optional events,
   *   sessionState (dedup state), publishedPreviews (preview keys already
   *   published in this turn) and allowDedup flag.
   * @returns the original content array when nothing changed, otherwise new blocks.
   */
  compact({
    logs,
    content,
    events,
    sessionState,
    publishedPreviews,
    allowDedup = true,
  }: CompactInput = {}): TextContentBlock[] | undefined {
    if (!Array.isArray(logs) || !Array.isArray(content)) return content;
    if (content.length === 0 || content.some((block) => !isTextBlock(block))) return content;
    let nextLogs = logs.slice();
    if (allowDedup) {
      const published = scanPublishedPreviews(events as readonly SessionEvent[] | undefined);
      let previews: Map<string, boolean> | undefined;
      if (publishedPreviews instanceof Map) previews = publishedPreviews;
      else if (
        published !== undefined &&
        sessionState !== undefined &&
        sessionState.published instanceof Map
      )
        previews = sessionState.published;
      if (published !== undefined || previews !== undefined) {
        if (
          published !== undefined &&
          published.results.length === 0 &&
          published.latest === null &&
          sessionState &&
          (previews === undefined || previews.size === 0)
        )
          sessionState.hinted = undefined;
        for (let index = 0; index < nextLogs.length; index += 1) {
          const text = nextLogs[index];
          if (typeof text !== "string" || text.length === 0) continue;
          const whole = this.#wholePreview(text);
          if (whole === undefined) continue;
          const key = previewKey(whole.form.text);
          const displayForms = this.#displayForms(whole.form.text);
          let earlier = previews !== undefined && previews.has(key);
          if (!earlier && published !== undefined) {
            for (const entry of published.results) {
              if (
                entry.name !== undefined &&
                entry.name !== "run_code" &&
                !whole.form.tools.has(entry.name)
              )
                continue;
              if (
                entry.texts.some((entryText) =>
                  displayForms.some((candidate) => previewEquals(entryText, candidate)),
                )
              ) {
                earlier = true;
                break;
              }
            }
          }
          if (!earlier) {
            // WHY: a preview shown for the first time is recorded even when its displayed form is later clipped or the program output was small.
            if (previews !== undefined) previews.set(key, true);
            continue;
          }
          const latest = published?.latest ?? null;
          const latestIsHint =
            latest !== null &&
            !latest.isError &&
            latest.texts.some((textBlock) => isDedupHint(textBlock));
          if ((latestIsHint || latest === null) && sessionState && sessionState.hinted === key) {
            // WHY: the previous identical preview was folded into the hint; show the preview again on this third occurrence instead of hinting twice.
            sessionState.hinted = undefined;
            if (previews !== undefined) previews.set(key, true);
            continue;
          }
          nextLogs[index] = DEDUP_HINT + whole.trailing;
          if (sessionState) sessionState.hinted = key;
          if (previews !== undefined) previews.set(key, true);
        }
      }
    }
    nextLogs = foldSingleLineEntries(
      nextLogs.map((text) => (typeof text === "string" ? foldRuns(text) : text)),
    );
    nextLogs = this.#compress(nextLogs);
    if (nextLogs.length === logs.length && nextLogs.every((text, index) => text === logs[index]))
      return content;
    return rebuildContentBlocks(content, logs, nextLogs);
  }
}

export function stripOneTrailingNewline(text: string): string {
  if (typeof text !== "string") return text;
  if (text.endsWith("\r\n")) return text.slice(0, -2);
  if (text.endsWith("\n")) return text.slice(0, -1);
  return text;
}

function previewKey(text: string): string {
  return stripOneTrailingNewline(text);
}

function previewEquals(left: string, right: string): boolean {
  return previewKey(left) === previewKey(right);
}

function isDedupHint(text: unknown): boolean {
  return typeof text === "string" && text.trim() === DEDUP_HINT;
}

function endsAtLineBoundary(text: string, end: number, formText: string): boolean {
  if (end > text.length) return false;
  if (end === text.length) return true;
  if (formText.endsWith("\n")) return true;
  return text[end] === "\n" || (text[end] === "\r" && text[end + 1] === "\n");
}

function nextLineStart(text: string, end: number): number {
  if (end >= text.length) return text.length;
  if (text[end - 1] === "\n") return end;
  const newline = text.indexOf("\n", end);
  return newline === -1 ? text.length : newline + 1;
}

function singleLineKind(entry: unknown): "success" | "progress" | undefined {
  if (typeof entry !== "string" || entry.length === 0) return undefined;
  let line = entry;
  if (line.endsWith("\n")) line = line.slice(0, -1);
  if (line.endsWith("\r")) line = line.slice(0, -1);
  if (line.includes("\n")) return undefined;
  if (entry.endsWith("\n")) {
    return lineKind(line);
  }
  return undefined;
}

// WHY: fold consecutive one-line log entries (one inspect call per line) without merging unrelated text or touching multi-line entries.
function foldSingleLineEntries(logs: string[]): string[] {
  const out: string[] = [];
  let index = 0;
  while (index < logs.length) {
    const start = index;
    const kind = singleLineKind(logs[start]);
    if (kind === undefined) {
      out.push(logs[start]);
      index += 1;
      continue;
    }
    index += 1;
    if (kind === "success") {
      while (index < logs.length && singleLineKind(logs[index]) === "success") index += 1;
    } else {
      while (index < logs.length && logs[index] === logs[start]) index += 1;
    }
    const count = index - start;
    if (count >= FOLD_MIN_RUN) {
      const line = logs[start];
      const eol = line.endsWith("\r\n") ? "\r\n" : "\n";
      const noun = kind === "success" ? "passing tests" : "repeated lines";
      out.push(line, `[compact-batching: ${count - 2} ${noun} omitted]${eol}`, logs[index - 1]);
    } else {
      for (let cursor = start; cursor < index; cursor += 1) out.push(logs[cursor]);
    }
  }
  return out;
}

function rebuildContentBlocks(
  content: TextContentBlock[],
  originalLogs: string[],
  nextLogs: string[],
): TextContentBlock[] {
  const nextText = nextLogs.join("");
  if (content.length === 1) return [{ ...content[0], text: nextText }];
  const logStarts: number[] = [];
  let offset = 0;
  for (const log of originalLogs) {
    logStarts.push(offset);
    offset += log.length;
  }
  const logBoundaries = new Set([...logStarts, offset]);
  const blockBoundaries: number[] = [];
  let blockOffset = 0;
  for (const block of content) {
    blockBoundaries.push(blockOffset);
    blockOffset += block.text.length;
  }
  blockBoundaries.push(blockOffset);
  if (blockBoundaries.every((boundary) => logBoundaries.has(boundary))) {
    const blockForLog = logStarts.map((start) => {
      for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
        const end = blockBoundaries[blockIndex + 1];
        if (start < end || (start === end && blockIndex === content.length - 1)) return blockIndex;
      }
      return content.length - 1;
    });
    const texts = content.map(() => "");
    for (let logIndex = 0; logIndex < nextLogs.length; logIndex += 1)
      texts[blockForLog[logIndex]] += nextLogs[logIndex];
    return content.map((block, blockIndex) => ({ ...block, text: texts[blockIndex] }));
  }
  return content.map((block, blockIndex) => ({ ...block, text: blockIndex === 0 ? nextText : "" }));
}

function isBarrierType(type: unknown): boolean {
  if (type === "turn/end" || type === "user/message") return true;
  return typeof type === "string" && /compact|prun|summar/iu.test(type);
}

function messageTexts(message: SessionMessage | undefined): string[] {
  const raw = message?.content;
  const blocks = Array.isArray(raw) ? raw : [];
  if (blocks.length === 0) return [];
  const texts: string[] = [];
  for (const block of blocks) {
    if (!isTextBlock(block)) return [];
    texts.push(block.text);
  }
  const joined = texts.join("");
  if (texts.length > 1 && joined !== texts[0]) texts.push(joined);
  return texts;
}

/**
 * Read the published tool results of the current turn backwards from the end
 * of `session.events`: at most 8 successful `tool/result` events, stopping at
 * turn/end, user/message, or compaction/prune/summary-like barriers. Nested
 * `tool/ptc-dispatch` events are never publications. Tool names are resolved
 * from matching `tool/call` events when available; when the name is absent the
 * text content remains the verifiable match.
 * @param events - session.events, or anything else (missing events -> undefined).
 * @returns `{ results, latest }` or undefined when events are unavailable.
 */
export function scanPublishedPreviews(
  events: readonly SessionEvent[] | undefined,
  options: { readonly limit?: number } = {},
): PublishedScan | undefined {
  if (!Array.isArray(events)) return undefined;
  const limit = options.limit ?? MAX_PUBLISHED_RESULTS;
  const results: PublishedEntry[] = [];
  const callNames = new Map<string, string>();
  let latest: PublishedEntry | null = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    const type = event?.type;
    if (isBarrierType(type)) break;
    if (type === "tool/call") {
      const callId = event.data?.callId;
      const toolName = event.data?.name;
      if (typeof callId === "string" && typeof toolName === "string" && !callNames.has(callId))
        callNames.set(callId, toolName);
      continue;
    }
    if (type !== "tool/result") continue;
    const message = event.data?.message;
    const texts = messageTexts(message);
    const callId = message?.toolCallId ?? message?.source?.callId;
    const entry: PublishedEntry = {
      texts,
      isError: message?.isError === true,
      callId,
      name: undefined,
    };
    if (latest === null) latest = entry;
    if (entry.isError || texts.length === 0) continue;
    results.push(entry);
    if (results.length >= limit) break;
  }
  for (const entry of results) {
    if (typeof entry.callId === "string") {
      const resolvedName = callNames.get(entry.callId);
      if (resolvedName !== undefined) entry.name = resolvedName;
    }
  }
  if (latest !== null && typeof latest.callId === "string") {
    const resolvedName = callNames.get(latest.callId);
    if (resolvedName !== undefined) latest.name = resolvedName;
  }
  return { results, latest };
}

function resolveTurnContext(
  exec: EchoExecution | null | undefined,
  events: readonly SessionEvent[] | undefined,
): { turn: unknown; ended: boolean } {
  let ended = false;
  if (Array.isArray(events)) {
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === "turn/start") {
        const turn = event.data?.turn;
        if (turn !== undefined && turn !== null) return { turn, ended: false };
      }
      if (event?.type === "turn/end") {
        ended = true;
        break;
      }
    }
  }
  const execTurn = exec?.turn;
  if (execTurn !== undefined && execTurn !== null) return { turn: execTurn, ended: false };
  return { turn: undefined, ended };
}

/**
 * Per-Agent controller: records sub-tool echoes per run_code program token and
 * rewrites root output at tools post-execute. Failures in this optimisation
 * are reported through `warn` and never affect the turn's result.
 */
export class OutputDenoise {
  options: ProgramOutputOptions;
  programs: Map<unknown, ProgramOutput>;
  sessions: WeakMap<object, SessionState>;
  maxPrograms: number;

  constructor(options: ProgramOutputOptions = {}) {
    this.options = options;
    this.programs = new Map();
    this.sessions = new WeakMap();
    this.maxPrograms = options.maxPrograms ?? 32;
  }

  /**
   * Record one final sub-tool result (called from the public `tools/result`
   * event, so listener order and downstream content rewrites are already
   * settled). Root results release their program registry.
   * @param exec - final ToolExecution.
   * @param result - final frozen ToolExecutionResult.
   * @param hooks - optional `{ warn }` sink.
   * @returns true when a program echo form was recorded.
   */
  recordToolResult(
    exec: EchoExecution | null | undefined,
    result: EchoResult | null | undefined,
    { warn }: RecordHooks = {},
  ): boolean {
    try {
      if (!exec) return false;
      if (exec.parent === undefined) {
        if (exec.token !== undefined) this.programs.delete(exec.token);
        return false;
      }
      const token = exec.parent.token;
      if (token === undefined || token === null) return false;
      if (!eligibleEchoResult(exec, result)) return false;
      let program = this.programs.get(token);
      if (program === undefined) {
        if (this.programs.size >= this.maxPrograms) {
          const oldest = this.programs.keys().next().value;
          this.programs.delete(oldest);
        }
        program = new ProgramOutput(this.options);
        this.programs.set(token, program);
      }
      program.recordResult(exec.name ?? "", result?.value, result?.content);
      return true;
    } catch (error) {
      if (typeof warn === "function") warn(`output denoise record failed: ${String(error)}`);
      return false;
    }
  }

  /**
   * Compact one root run_code result. Returns the original decision unchanged
   * whenever the shape is ineligible or any internal step fails.
   * @param exec - root ToolExecution.
   * @param result - dispatch result before post-execute policy.
   * @param decision - decision from `await next()`.
   * @param hooks - optional `{ warn }` sink.
   * @returns accepted decision, possibly with replacement `content`.
   */
  applyPostExecute(
    exec: EchoExecution | undefined,
    result: EchoResult | undefined,
    decision: RootDecision,
    { warn }: ApplyHooks = {},
  ): RootDecision {
    let program: ProgramOutput | undefined;
    const root = exec !== undefined && exec.name === "run_code" && exec.parent === undefined;
    try {
      if (exec === undefined || exec.name !== "run_code" || exec.parent !== undefined)
        return decision;
      if (!eligibleRootOutput(exec, result, decision)) return decision;
      // WHY: remote-host program output is left untouched; local echo recognizers and session publication checks cannot verify what ran there.
      if ((exec as EchoExecution).host) return decision;
      const token = (exec as EchoExecution).token;
      program = token === undefined ? new ProgramOutput(this.options) : this.programs.get(token);
      if (program === undefined) program = new ProgramOutput(this.options);
      const session = (exec as EchoExecution).agent?.session;
      let sessionState: SessionState | undefined;
      if (session !== undefined && session !== null && typeof session === "object") {
        const sessionKey = session as object;
        sessionState = this.sessions.get(sessionKey);
        if (sessionState === undefined) {
          sessionState = { turn: undefined, hinted: undefined, published: new Map() };
          this.sessions.set(sessionKey, sessionState);
        }
      }
      const events =
        session !== null && typeof session === "object"
          ? (session as { readonly events?: readonly SessionEvent[] }).events
          : undefined;
      const allowDedup = !(exec as EchoExecution).host && !(exec as EchoExecution).parent?.host;
      let turnChanged = false;
      if (sessionState !== undefined) {
        const resolved = resolveTurnContext(exec as EchoExecution, events);
        if (resolved.turn !== undefined) {
          const changed = sessionState.turn !== undefined && sessionState.turn !== resolved.turn;
          const unbound =
            sessionState.turn === undefined &&
            (sessionState.published.size > 0 || sessionState.hinted !== undefined);
          if (changed || unbound) {
            sessionState.published.clear();
            sessionState.hinted = undefined;
            turnChanged = true;
          }
          sessionState.turn = resolved.turn;
        } else if (resolved.ended) {
          // WHY: a turn/end with no later turn/start means the recorded previews and hint state belong to a finished turn.
          sessionState.published.clear();
          sessionState.hinted = undefined;
          sessionState.turn = undefined;
        }
      }
      const split = splitRootContent(
        result?.content,
        isPlainObject(result?.value) ? result.value.logs : undefined,
      );
      if (split === undefined) return decision;
      const logsValue = isPlainObject(result?.value) ? result.value.logs : undefined;
      if (!Array.isArray(logsValue)) return decision;
      const logs = logsValue as string[];
      const nextLogContent = program.compact({
        logs,
        content: split.logBlocks,
        // WHY: on an observed turn transition, old session events must not revive a preview key that the new turn just cleared.
        events: turnChanged ? undefined : events,
        sessionState,
        publishedPreviews: allowDedup ? sessionState?.published : undefined,
        allowDedup,
      });
      if (nextLogContent === undefined || nextLogContent === split.logBlocks) return decision;
      return { ...decision, content: [...nextLogContent, ...split.footerBlocks] };
    } catch (error) {
      if (typeof warn === "function") warn(`output denoise failed: ${String(error)}`);
      return decision;
    } finally {
      if (root && exec?.token !== undefined) this.programs.delete(exec.token);
    }
  }

  /** Drop all in-flight program registries (Agent detach / plugin unload). */
  clear(): void {
    this.programs.clear();
  }
}

const defaultExport = OutputDenoise;
export default defaultExport;
