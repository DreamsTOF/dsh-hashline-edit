import type { DomainErrorCode, RangeCause, ServedRow } from "../../src/domain-errors.js";
import type { EditDetails, RMetrics } from "../../src/edit-response.js";
import type { ProcessedEditFile } from "../../src/mutation-engine/types.js";

export interface MutationSuccess {
  ok: true;
  result: string;
  diff: string;
  drift: string | undefined;
  metrics: RMetrics;
  raw: ProcessedEditFile;
  toolResult: {
    content: Array<{ type: "text"; text: string }>;
    details: EditDetails;
  };
}

export interface MutationFailure {
  ok: false;
  code: DomainErrorCode;
  message: string;
  servedBlock?: string;
  servedRows?: ServedRow[];
  payloadMessage?: string;
  cause?: RangeCause;
  details?: { code: DomainErrorCode; cause: RangeCause };
}

export type MutationResult = MutationSuccess | MutationFailure;

export function isMutationSuccess(r: MutationResult): r is MutationSuccess {
  return r.ok === true;
}

export function isMutationFailure(r: MutationResult): r is MutationFailure {
  return r.ok === false;
}
