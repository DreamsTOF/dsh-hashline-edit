/**
 * Typed host errors for the hashline tools.
 *
 * dsh has no in-band `isError` tool result: a tool reports failure by throwing, and the registry
 * materializes the thrown message for the model. The upstream core throws registry errors whose
 * code is rendered into the message header (`[MODEL] [E_STALE_ANCHOR] …`) and carries validated
 * fields on the error object (`code`, envelope rows/block). dsh therefore needs one host error that
 * preserves both: the message verbatim (the model's retry instruction) and the code as a typed
 * field (so callers and tests route on it without parsing text).
 *
 * @module dsh-hashline-edit/tools/errors
 */
import { DomainError, type RangeCause, type ServedRow } from "../../src/domain-errors.js";
import { readEnvelope } from "../../src/error-envelope.js";

/** Construction options for {@link DshToolError}: the standard cause plus the core envelope slots. */
export interface DshToolErrorOptions extends ErrorOptions {
  /** The refusal's user-facing diagnosis (the wire `details.cause`). */
  diagnosis?: RangeCause;
  /** reject-and-serve rows the refusal carried, in wire order. */
  servedRows?: readonly ServedRow[];
  /** Pre-rendered reject-and-serve block, verbatim. */
  servedBlock?: string;
  /** Raw `E_BAD_PAYLOAD` payload message behind a rendered refusal. */
  payloadMessage?: string;
}

// HACK: dsh's structured failure identity (`error.info.code`) is only derived for HarnessError subclasses, and @deepseek-ai/dsh-llm is not a direct dependency of this package → these host errors keep the code as a local field and the rendered `[E_*]` message header, so durable tool events carry no structured code for them → when the lane adds @deepseek-ai/dsh-llm as a dependency, extend HarnessError here and delete the local field.

/**
 * A hashline tool failure whose registry code survives the host boundary as a typed field.
 *
 * The model-facing `message` is always the core's rendered refusal, byte for byte. The envelope
 * fields beside it are the same rejection's structured half (`details.cause`, reject-and-serve
 * rows/block, the raw payload message), carried so a host or test can route on them without
 * re-parsing the rendered text.
 */
export class DshToolError extends Error {
  /** Machine-routable failure class, e.g. `E_STALE_ANCHOR` or `E_UNDO_STALE`. */
  readonly code: string;
  /** The refusal's user-facing diagnosis, i.e. the wire `details.cause`; undefined when absent. */
  readonly diagnosis: RangeCause | undefined;
  /** reject-and-serve rows the refusal carried; empty when the refusal serves none. */
  readonly servedRows: readonly ServedRow[];
  /** Pre-rendered reject-and-serve block, verbatim; empty when absent. */
  readonly servedBlock: string;
  /** Raw `E_BAD_PAYLOAD` payload message, when the core carried one. */
  readonly payloadMessage: string | undefined;

  constructor(code: string, message: string, options: DshToolErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = "DshToolError";
    this.code = code;
    this.diagnosis = options.diagnosis;
    this.servedRows = options.servedRows ?? [];
    this.servedBlock = options.servedBlock ?? "";
    this.payloadMessage = options.payloadMessage;
  }
}

// WHY: the registry renders every domain refusal as `[<AUDIENCE>] [<CODE>] <text>`; this is the
// WHY: machine-readable prefix the model already acts on, so a host can recover a code the upstream
// WHY: result carried only as text (the undo core reports refusals as isError results).
const RENDERED_CODE = /^\[(?:MODEL|USER)\] \[(E_[A-Z0-9_]+)\]/;

/**
 * Registry code carried by a caught rejection or rendered refusal text.
 * @param error - a caught value (or an Error built from refusal text).
 * @returns the domain code when one is carried, otherwise undefined.
 */
export function domainCodeOf(error: unknown): string | undefined {
  if (error instanceof DomainError) return error.code;
  const envelope = readEnvelope(error);
  if (envelope?.code !== undefined) return envelope.code;
  if (error instanceof Error) return RENDERED_CODE.exec(error.message)?.[1];
  return undefined;
}

/**
 * Convert any caught failure into a typed host error, preserving the message verbatim and the
 * original failure as `cause`.
 * @param error - the caught value from a tool body.
 * @param fallbackCode - code used when the failure carries no registry code; callers choose a
 *   host-level class only where the core defines none (the undo no-history refusal).
 * @returns the same error when it is already typed, else a converting wrapper.
 */
export function toDshToolError(error: unknown, fallbackCode: string = "E_UNKNOWN"): DshToolError {
  if (error instanceof DshToolError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const envelope = readEnvelope(error);
  return new DshToolError(domainCodeOf(error) ?? fallbackCode, message, {
    cause: error,
    ...(envelope?.cause !== undefined ? { diagnosis: envelope.cause } : {}),
    ...(envelope?.servedRows !== undefined ? { servedRows: envelope.servedRows } : {}),
    ...(envelope?.servedBlock !== undefined ? { servedBlock: envelope.servedBlock } : {}),
    ...(envelope?.payloadMessage !== undefined ? { payloadMessage: envelope.payloadMessage } : {}),
  });
}
