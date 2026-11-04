/**
 * apply_patch test helpers: in-memory baselines, served mirrors and lease sources.
 *
 * The real planner talks to node:fs and the hash store; these tests exercise the
 * pure parse/resolve/plan/render contract through the `PlanFileLoader` port.
 */
import { resolve } from "node:path";
import { fileHashesFor } from "../../src/hashline/hash-identity.js";
import { initHasher } from "../../src/hashline/hasher.js";
import type { LeaseIdentityView, LeaseSpanSource } from "../../src/hashline/resolve.js";
import { absentBaseline, type PlanFileLoader } from "../../src/apply-patch/plan.js";
import type {
  FileBaseline,
  FragmentHunk,
  HunkAddress,
  IdentityHunk,
  PatchDocument,
  PatchFileOp,
  PatchHunk,
  ReferenceHunk,
  UpdateFileOp,
} from "../../src/apply-patch/types.js";

/** Resolve a test path against the current working directory. */
export function abs(name: string): string {
  return resolve(process.cwd(), name);
}

/** Build a baseline with real content-addressed anchors for the given absolute path. */
export async function baseline(path: string, text: string): Promise<FileBaseline> {
  await initHasher();
  return {
    path,
    absolutePath: abs(path),
    text,
    hashes: fileHashesFor(abs(path), text),
    bom: "",
    ending: "\n",
    exists: true,
  };
}

/** One lease view; defaults describe a live lease in the current snapshot. */
export function leaseView(
  partial: Partial<LeaseIdentityView> & { lineId: number },
): LeaseIdentityView {
  return {
    canonHash: "0",
    servedSnapshotHash: "C",
    servedLineNumber: partial.lineId,
    retiredAt: null,
    ...partial,
  };
}

/** A LeaseSpanSource over explicit anchor leases and line-id positions. */
export function leaseSource(
  leases: Record<string, LeaseIdentityView>,
  positions: Record<number, number> = {},
): LeaseSpanSource {
  return {
    currentSnapshotHash: "C",
    leaseFor: (anchor) => leases[anchor],
    rebasedLineOf: (lineId) => positions[lineId],
  };
}

/** In-memory loader: served mirror only (identity resolution uses the served array). */
export class MemoryPlanLoader implements PlanFileLoader {
  readonly files = new Map<string, FileBaseline>();
  readonly served = new Map<string, readonly (string | null)[]>();

  add(baselineValue: FileBaseline): void {
    this.files.set(baselineValue.absolutePath, baselineValue);
  }

  setServed(absolutePath: string, served: readonly (string | null)[]): void {
    this.served.set(absolutePath, served);
  }

  async readBaseline(
    path: string,
    absolutePath: string,
    _signal?: AbortSignal,
  ): Promise<FileBaseline> {
    return this.files.get(absolutePath) ?? absentBaseline(path, absolutePath);
  }

  async readServed(absolutePath: string): Promise<readonly (string | null)[]> {
    return this.served.get(absolutePath) ?? [];
  }
}

/** In-memory loader with an explicit lease identity source for identity mode. */
export class LeasePlanLoader extends MemoryPlanLoader {
  readonly leaseSources = new Map<string, LeaseSpanSource>();

  setLeaseSource(absolutePath: string, source: LeaseSpanSource): void {
    this.leaseSources.set(absolutePath, source);
  }

  async readLeaseSource(absolutePath: string): Promise<LeaseSpanSource> {
    return (
      this.leaseSources.get(absolutePath) ?? {
        currentSnapshotHash: "C",
        leaseFor: () => undefined,
        rebasedLineOf: () => undefined,
      }
    );
  }
}

/** Build a fragment hunk from [' '|'-'|'+', text] tuples. */
export function fragmentHunk(args: {
  headerLine: number;
  address?: HunkAddress;
  lines: ReadonlyArray<readonly [" " | "-" | "+", string]>;
  endOfFile?: number;
}): FragmentHunk {
  return {
    kind: "fragment",
    address: args.address ?? { kind: "start" },
    headerLine: args.headerLine,
    lines: args.lines.map(([marker, text], index) => ({
      op:
        marker === " "
          ? ("context" as const)
          : marker === "-"
            ? ("remove" as const)
            : ("add" as const),
      text,
      line: args.headerLine + index + 1,
    })),
    ...(args.endOfFile !== undefined ? { endOfFile: args.endOfFile } : {}),
  };
}

/** Build an identity hunk. */
export function identityHunk(
  span: IdentityHunk["span"],
  addedLines: readonly string[],
  headerLine: number,
): IdentityHunk {
  return { kind: "identity", span, headerLine, addedLines };
}

/** Build a reference hunk. */
export function referenceHunk(args: {
  headerLine: number;
  address: HunkAddress;
  mode: "copy" | "cut";
  sourcePath: string;
  span: { from: string; to: string };
  sourceLine?: number;
}): ReferenceHunk {
  return {
    kind: "reference",
    address: args.address,
    headerLine: args.headerLine,
    source: {
      mode: args.mode,
      path: args.sourcePath,
      span: args.span,
      line: args.sourceLine ?? args.headerLine,
    },
  };
}

/** Build an Update File op. */
export function updateOp(
  path: string,
  hunks: readonly PatchHunk[],
  headerLine = 2,
  moveTo?: string,
): UpdateFileOp {
  return {
    kind: "update",
    path,
    headerLine,
    ...(moveTo !== undefined ? { moveTo: { path: moveTo, line: headerLine + 1 } } : {}),
    hunks,
  };
}

/** Build one patch document. */
export function patchDocument(...files: readonly PatchFileOp[]): PatchDocument {
  return { files, lineCount: 100 };
}
