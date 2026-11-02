/**
 * Encoding governance for the dsh host layer.
 *
 * WHY this lives in `dsh/` instead of `src/`: the pi-better-edit v2.16 core this
 * fork ports deliberately dropped non-UTF-8 support (no codec dependency; bytes
 * that do not round-trip UTF-8 are refused at edit time). M1 re-introduces the
 * VS Code encoding model as a *host* concern, so `src/` semantics stay untouched.
 * The behavior is ported from the dsh reference implementation
 * (`dsh-better-edit` v1.2.0 `src/encoding.ts` + `src/file-encoding-state.ts`);
 * the line-ending seam is the shared core's (`src/edit-diff.ts`) so a governed
 * save cannot disagree with the edit path about what a line break is.
 *
 * Admission order is fixed, deterministic-first:
 *
 *   explicit hint -> BOM sniff -> strict UTF-8 -> autoGuess gate -> Top-3
 *
 * Probabilistic decoding is the LAST resort and only runs behind the autoGuess
 * gate; the Top-3 preview is computed whenever admission fails, because the
 * model may name an encoding on the next read (`read({encoding})`).
 *
 * The inverse (save) side is a single seam: `encodeForSave` re-encodes the
 * written text to the state that produced it (BOM + line ending + code page).
 * A legacy code page that cannot represent the edited text MUST NOT write lossy
 * bytes, so it degrades to UTF-8 — the next read then detects UTF-8 and the
 * text survives, which is the fail-safe direction for user data.
 *
 * @module dsh-hashline-edit/encoding
 */
import iconv from "iconv-lite";

import { DomainError } from "../src/domain-errors.js";
import { detectEnding, restoreEndings, toLF, type LineEnding } from "../src/edit-diff.js";

/** Legacy code pages offered to autoGuess, in scoring order. Mirrors the reference implementation. */
const DEFAULT_SUPPORTED_ENCODINGS: readonly string[] = [
  "gbk",
  "big5",
  "shift_jis",
  "euc-kr",
  "windows-1251",
  "iso-8859-1",
];

/** The single config knob set the admission gates read. */
export interface EncodingConfig {
  /** When true, admit a probabilistic decode (the autoGuess gate). */
  readonly autoGuessEncoding: boolean;
  /** Legacy code pages scored for the Top-3 preview. */
  readonly supportedEncodings: readonly string[];
}

/** Defaults mirror the reference config: deterministic until the user opts in. */
export const DEFAULT_ENCODING_CONFIG: EncodingConfig = Object.freeze({
  autoGuessEncoding: false,
  supportedEncodings: DEFAULT_SUPPORTED_ENCODINGS,
});

/** The canonical encoding names this module can decode and (mostly) encode. */
type CanonicalEncoding =
  | "utf8"
  | "utf8bom"
  | "utf16le"
  | "utf16be"
  | "utf32le"
  | "utf32be"
  | "gbk"
  | "big5"
  | "shift_jis"
  | "euc-kr"
  | "windows-1251"
  | "iso-8859-1";

/**
 * One file's encoding state, recorded after a governed read and inverted on save.
 * `version` is the file-version snapshot the read observed; a memo whose version
 * differs from the current one is stale and must not steer a write.
 */
export interface EncodingState {
  readonly encoding: string;
  readonly hasBOM: boolean;
  readonly lineEnding: LineEnding;
  readonly version: string | undefined;
}

/** One Top-3 preview row: the guessed encoding, a sample of its decode, and its score. */
export interface CandidatePreview {
  readonly encoding: string;
  readonly sample: string;
  readonly score: number;
}

/** A successful admission. */
export interface DecodeResult {
  /** The decoded text, without a BOM character. */
  readonly text: string;
  /** The canonical encoding that was used. */
  readonly encoding: string;
  /** Whether the admitted bytes carried a BOM. */
  readonly hasBOM: boolean;
  /** The dominant line ending of the decoded text. */
  readonly lineEnding: LineEnding;
  /** Top-3 previews: always empty on a deterministic/BOM/hint admission. */
  readonly candidates: CandidatePreview[];
  /** Auto-guess notice appended to the read text (heuristic path only). */
  readonly footer?: string;
}

/** Caller-supplied admission overrides. */
export interface DecodeOptions {
  /** Reopen-with-encoding: an explicit choice beats BOM and UTF-8 detection. */
  encodingHint?: string;
  /** Path used in model-facing diagnostics. */
  displayPath?: string;
}

/** Inverse of {@link decodeForOpen}: bytes to write plus the state to record for them. */
export interface SaveResult {
  readonly bytes: Uint8Array;
  readonly state: EncodingState;
  /**
   * True when a legacy code page could not represent the edited text and the
   * bytes were written as UTF-8 instead. Callers must surface this on the
   * model-facing channel; a silent degradation is data loss the model cannot
   * see.
   */
  readonly degraded: boolean;
}

/** Caller-supplied save overrides. */
export interface SaveOptions {
  /** Re-encode to this encoding instead of the recorded state. */
  encodingHint?: string;
}

const ALIASES: Readonly<Record<string, CanonicalEncoding>> = {
  utf8: "utf8",
  utf8bom: "utf8bom",
  utf8bomfile: "utf8bom",
  utf16le: "utf16le",
  utf16be: "utf16be",
  utf32le: "utf32le",
  utf32be: "utf32be",
  gbk: "gbk",
  gb18030: "gbk",
  gb2312: "gbk",
  big5: "big5",
  shiftjis: "shift_jis",
  shift_jis: "shift_jis",
  sjis: "shift_jis",
  euckr: "euc-kr",
  "euc-kr": "euc-kr",
  windows1251: "windows-1251",
  cp1251: "windows-1251",
  "windows-1251": "windows-1251",
  iso88591: "iso-8859-1",
  "iso-8859-1": "iso-8859-1",
  latin1: "iso-8859-1",
};

/**
 * Canonicalize a case/separator-insensitive encoding name, or `undefined` when
 * the name is outside the closed vocabulary. `utf-8`/`UTF_8`/`utf8` all map to
 * `utf8`, so the model may spell the name however it read it elsewhere.
 */
export function normalizeEncoding(input: string): string | undefined {
  const lower = input.trim().toLowerCase();
  const key = lower.replace(/[-_.\s]/g, "");
  return ALIASES[lower] ?? ALIASES[key];
}

/** Whether a name (after canonicalization) is in the closed vocabulary. */
export function isSupportedEncoding(encoding: string): boolean {
  return normalizeEncoding(encoding) !== undefined;
}

/** The detected BOM: the canonical encoding it announces and its byte width. */
export interface BomInfo {
  readonly encoding: string;
  readonly bomLen: number;
}

const UTF8_BOM_BYTES = [0xef, 0xbb, 0xbf] as const;
const UTF16LE_BOM_BYTES = [0xff, 0xfe] as const;
const UTF16BE_BOM_BYTES = [0xfe, 0xff] as const;
const UTF32LE_BOM_BYTES = [0xff, 0xfe, 0x00, 0x00] as const;
const UTF32BE_BOM_BYTES = [0x00, 0x00, 0xfe, 0xff] as const;

/**
 * Sniff a leading BOM. The 4-byte UTF-32 BOMs are checked before the 2-byte
 * UTF-16 ones because a UTF-32 BOM starts with a parent UTF-16 BOM.
 */
export function detectBom(bytes: Uint8Array): BomInfo | undefined {
  if (startsWith(bytes, UTF8_BOM_BYTES)) return { encoding: "utf8bom", bomLen: 3 };
  if (startsWith(bytes, UTF32LE_BOM_BYTES)) return { encoding: "utf32le", bomLen: 4 };
  if (startsWith(bytes, UTF32BE_BOM_BYTES)) return { encoding: "utf32be", bomLen: 4 };
  if (startsWith(bytes, UTF16LE_BOM_BYTES)) return { encoding: "utf16le", bomLen: 2 };
  if (startsWith(bytes, UTF16BE_BOM_BYTES)) return { encoding: "utf16be", bomLen: 2 };
  return undefined;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  return true;
}

/** Whether the bytes are valid strict (fatal) UTF-8. */
export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decode bytes under one canonical encoding, or `undefined` when the bytes are
 * not decodable under it. BOM-carrying decodes strip the BOM character.
 */
function decodeBytes(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    if (encoding === "utf8" || encoding === "utf8bom") {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    if (encoding === "utf16le") return new TextDecoder("utf-16le").decode(bytes);
    if (encoding === "utf16be") return new TextDecoder("utf-16be").decode(bytes);
    if (!iconv.encodingExists(encoding)) return undefined;
    return stripBomChar(iconv.decode(Buffer.from(bytes), encoding));
  } catch {
    return undefined;
  }
}

/**
 * Encode text under one canonical encoding, or `undefined` when the code page
 * cannot encode it. This is deliberately the only iconv call site on the save
 * side, so a future codec swap is one function.
 */
function encodeBytes(text: string, encoding: string): Uint8Array | undefined {
  try {
    if (encoding === "utf8" || encoding === "utf8bom") return new TextEncoder().encode(text);
    if (encoding === "utf16le") return new Uint8Array(Buffer.from(text, "utf16le"));
    if (!iconv.encodingExists(encoding)) return undefined;
    // SAFETY: iconv-lite returns a Buffer (a Uint8Array view); copying makes the result own its bytes and not alias iconv's internal buffer.
    return Uint8Array.from(iconv.encode(text, encoding));
  } catch {
    return undefined;
  }
}

function stripBomChar(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function printableRatio(text: string): number {
  if (text.length === 0) return 1;
  let printable = 0;
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code === 10 || code === 13 || code === 9) printable += 1;
    else if (code >= 32 && code !== 127) printable += 1;
    else if (code > 127) printable += 1;
  }
  return printable / text.length;
}

function scriptBonus(text: string, encoding: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const cyrillic = (text.match(/[\u0400-\u04ff]/g) ?? []).length;
  const kana = (text.match(/[\u3040-\u309f\u30a0-\u30ff]/g) ?? []).length;
  const hangul = (text.match(/[\uac00-\ud7af]/g) ?? []).length;
  let bonus = 0;
  if (encoding === "gbk" || encoding === "big5") bonus += cjk * 5;
  if (encoding === "windows-1251") bonus += cyrillic * 2;
  if (encoding === "shift_jis") bonus += kana * 8;
  if (encoding === "euc-kr") bonus += hangul * 4;
  return bonus;
}

/** The evidence sample shown to the model: the neighbourhood of the first non-ASCII char. */
function smartSlice(text: string): string {
  let index = -1;
  for (let position = 0; position < text.length; position += 1) {
    if (text.charCodeAt(position) > 127) {
      index = position;
      break;
    }
  }
  if (index === -1) return text.slice(0, 50);
  const start = Math.max(0, index - 32);
  return text
    .slice(start, start + 64)
    .slice(0, 50)
    .replace(/\s+/g, " ")
    .trim();
}

/** Score one decode; negative scores mark decodes that are almost certainly wrong. */
export function scoreText(text: string, encoding: string): number {
  if (text.includes("\uFFFD")) return -1000;
  const ratio = printableRatio(text);
  if (ratio < 0.85) return -500 + ratio * 10;
  return ratio * 10 + scriptBonus(text, encoding) * 0.5;
}

/**
 * Two-axis Top-3 preview: decode under every allowlist entry, score the result,
 * sort descending, keep three. BOM handling belongs to the caller.
 */
export function top3Candidates(
  bytes: Uint8Array,
  allowlist: readonly string[] = DEFAULT_SUPPORTED_ENCODINGS,
): CandidatePreview[] {
  const candidates: CandidatePreview[] = [];
  for (const raw of allowlist) {
    const encoding = normalizeEncoding(raw) ?? raw;
    const text = decodeBytes(bytes, encoding);
    if (text === undefined) continue;
    candidates.push({ encoding, sample: smartSlice(text), score: scoreText(text, encoding) });
  }
  candidates.sort((left, right) => right.score - left.score);
  return candidates.slice(0, 3);
}

function describeCandidates(candidates: readonly CandidatePreview[]): string {
  const rendered = candidates
    .map(
      (candidate) => `${candidate.encoding}("${candidate.sample.slice(0, 20).replace(/"/g, "'")}")`,
    )
    .join(", ");
  return (
    `not readable UTF-8 text — top guesses: ${rendered}; try read({encoding: "<encoding>"}) ` +
    `or enable autoGuessEncoding to decode automatically`
  );
}

function buildAutoGuessFooter(candidates: readonly CandidatePreview[]): string {
  const rendered = candidates
    .map((candidate) => `${candidate.encoding} ${candidate.score.toFixed(0)}`)
    .join(", ");
  const top = candidates[0];
  const topScore = top === undefined ? "0" : top.score.toFixed(0);
  const encoding = top?.encoding ?? "utf8";
  return `\n\n[Auto-guessed: ${encoding} ${topScore}, candidates: ${rendered} — re-read with read({encoding}) if garbled]`;
}

/**
 * Admit a raw byte buffer for a read. Pure: no IO and no memo writes; the caller
 * records the returned state with {@link recordEncodingState}.
 *
 * Order is fixed: an explicit hint wins for decoding (a BOM still wins for
 * `hasBOM`), BOM sniff always precedes strict UTF-8, and probabilistic decoding
 * runs only when the autoGuess gate is open. A failed admission throws
 * `E_UNSUPPORTED_FILE` carrying the Top-3 preview as its description.
 */
export function decodeForOpen(
  bytes: Uint8Array,
  config: EncodingConfig = DEFAULT_ENCODING_CONFIG,
  options: DecodeOptions = {},
): DecodeResult {
  const displayPath = options.displayPath ?? "(unknown path)";

  if (options.encodingHint !== undefined) {
    const hint = normalizeEncoding(options.encodingHint);
    if (hint === undefined) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Unknown encoding: ${options.encodingHint}`,
      });
    }
    const bom = detectBom(bytes);
    const payload = bom === undefined ? bytes : bytes.subarray(bom.bomLen);
    const text = decodeBytes(payload, hint);
    if (text === undefined) {
      throw new DomainError("E_UNSUPPORTED_FILE", {
        path: displayPath,
        kind: "binary",
        description: `cannot decode bytes as ${hint}`,
      });
    }
    return {
      text,
      encoding: hint,
      hasBOM: bom !== undefined,
      lineEnding: detectEnding(text),
      candidates: [],
    };
  }

  const bom = detectBom(bytes);
  if (bom !== undefined) {
    const text = decodeBytes(bytes, bom.encoding);
    if (text !== undefined) {
      return {
        text,
        encoding: bom.encoding,
        hasBOM: true,
        lineEnding: detectEnding(text),
        candidates: [],
      };
    }
  }

  if (isValidUtf8(bytes)) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return {
      text,
      encoding: "utf8",
      hasBOM: false,
      lineEnding: detectEnding(text),
      candidates: [],
    };
  }

  if (config.autoGuessEncoding) {
    const candidates = top3Candidates(bytes, config.supportedEncodings);
    const best = candidates[0];
    if (best !== undefined) {
      const text = decodeBytes(bytes, best.encoding);
      if (text !== undefined && !text.includes("\uFFFD")) {
        return {
          text,
          encoding: best.encoding,
          hasBOM: false,
          lineEnding: detectEnding(text),
          candidates,
          footer: buildAutoGuessFooter(candidates),
        };
      }
    }
  }

  throw new DomainError("E_UNSUPPORTED_FILE", {
    path: displayPath,
    kind: "binary",
    description: describeCandidates(top3Candidates(bytes, config.supportedEncodings)),
  });
}

function bomBytesFor(encoding: string): Uint8Array | undefined {
  switch (encoding) {
    case "utf8bom":
      return Uint8Array.from(UTF8_BOM_BYTES);
    case "utf16le":
      return Uint8Array.from(UTF16LE_BOM_BYTES);
    case "utf16be":
      return Uint8Array.from(UTF16BE_BOM_BYTES);
    case "utf32le":
      return Uint8Array.from(UTF32LE_BOM_BYTES);
    case "utf32be":
      return Uint8Array.from(UTF32BE_BOM_BYTES);
    default:
      return undefined;
  }
}

function concatBytes(prefix: Uint8Array, payload: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(prefix.length + payload.length);
  bytes.set(prefix, 0);
  bytes.set(payload, prefix.length);
  return bytes;
}

function utf8Save(text: string, lineEnding: LineEnding, degraded: boolean): SaveResult {
  const bytes = new TextEncoder().encode(text);
  return {
    bytes,
    state: { encoding: "utf8", hasBOM: false, lineEnding, version: undefined },
    degraded,
  };
}

/**
 * Inverse of {@link decodeForOpen}: restore the recorded line ending and BOM,
 * then encode to the recorded code page. A code page that cannot reproduce the
 * edited text degrades to UTF-8 (never lossy bytes); an explicit hint that
 * cannot be honored is a model-facing `E_BAD_PAYLOAD` refusal instead, because
 * silently overriding a choice the model made would drop data the model expects
 * to keep.
 */
export function encodeForSave(
  content: string,
  existing: EncodingState | undefined,
  options: SaveOptions = {},
): SaveResult {
  let hint: string | undefined;
  if (options.encodingHint !== undefined) {
    hint = normalizeEncoding(options.encodingHint);
    if (hint === undefined) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Unknown encoding: ${options.encodingHint}`,
      });
    }
  }
  const explicit = hint !== undefined;
  const encoding = hint ?? existing?.encoding ?? "utf8";
  const lineEnding = existing?.lineEnding ?? detectEnding(content);
  const text = restoreEndings(toLF(content), lineEnding);

  const payload = encodeBytes(text, encoding);
  if (payload === undefined || decodeBytes(payload, encoding) !== text) {
    if (explicit) {
      throw new DomainError("E_BAD_PAYLOAD", {
        message: `Cannot encode the edited text as ${encoding} without loss`,
      });
    }
    return utf8Save(text, lineEnding, true);
  }

  const bom = bomBytesFor(encoding);
  const hasBOM = bom !== undefined || (!explicit && (existing?.hasBOM ?? false));
  const bytes = bom !== undefined ? concatBytes(bom, payload) : payload;
  return { bytes, state: { encoding, hasBOM, lineEnding, version: undefined }, degraded: false };
}

/**
 * Whether the core's UTF-8 read/write path handles this recorded state without
 * a host bridge. UTF-8 (with or without a BOM) is the only class the core can
 * read back verbatim: its loader strips/reattaches the BOM and restores line
 * endings itself. Every other recorded code page has to be staged as UTF-8 for
 * the core and re-encoded afterwards.
 */
export function isUtf8Native(state: EncodingState): boolean {
  return state.encoding === "utf8" || state.encoding === "utf8bom";
}

/**
 * The model-facing note for a save that had to degrade a legacy code page to
 * UTF-8 because the edited text is not representable in it. Phrased as a fact
 * plus the next action: the bytes on disk are now UTF-8 and future reads see
 * that, so a re-read re-syncs the encoding state.
 */
export function lossyDegradeWarning(state: EncodingState): string {
  return (
    `Warning: the file was written as UTF-8 because the recorded ${state.encoding} encoding ` +
    "cannot represent the edited text. Re-read the file before the next edit."
  );
}

const statesByTarget = new Map<string, EncodingState>();

/**
 * The recorded state for a target, or `undefined` when absent or stale.
 * A stale entry is dropped here so a write can never invert a state the read
 * that recorded it no longer applies to.
 */
export function encodingStateFor(
  targetKey: string,
  version: string | undefined,
): EncodingState | undefined {
  const memo = statesByTarget.get(targetKey);
  if (memo === undefined) return undefined;
  if (memo.version !== version) {
    statesByTarget.delete(targetKey);
    return undefined;
  }
  return memo;
}

/** Record the state a read observed. */
export function recordEncodingState(targetKey: string, state: EncodingState): void {
  statesByTarget.set(targetKey, state);
}

/** Forget one target's state, or every target's when called without a key. */
export function clearEncodingState(targetKey?: string): void {
  if (targetKey === undefined) statesByTarget.clear();
  else statesByTarget.delete(targetKey);
}

/** A stable version token for a `stat(2)` identity, or `undefined` when absent. */
export function versionOfStat(
  stat: { readonly size: number; readonly mtimeMs: number } | undefined,
): string | undefined {
  return stat === undefined ? undefined : `${stat.size}:${stat.mtimeMs}`;
}

/** Build the state to record from an admission, bound to the version it observed. */
export function stateFromDecode(result: DecodeResult, version: string | undefined): EncodingState {
  return {
    encoding: result.encoding,
    hasBOM: result.hasBOM,
    lineEnding: result.lineEnding,
    version,
  };
}
