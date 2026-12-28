/**
 * Bounded raw-byte collection with tail retention, lazy spill files, and encoding-aware reads.
 *
 * @module dsh/msys/collector
 */
import { closeSync, mkdtempSync, openSync, rmdirSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { decodeBytes, type OutputEncoding } from "./encoding.js";

export interface ByteCollectorOptions {
  readonly maxBytes: number;
  readonly spill?: { readonly maxBytes: number; readonly dir?: string };
  readonly label?: string;
}

export interface CollectorRead {
  readonly text: string;
  readonly nextOffset: number;
  readonly lossy: boolean;
  readonly spillPath?: string;
}

interface TailChunk {
  readonly bytes: Uint8Array;
  start: number;
}

type SpillOptions = NonNullable<ByteCollectorOptions["spill"]>;

const DEFAULT_LABEL = "output";
const EMPTY_BYTES = new Uint8Array(0);
let spillCounter = 0;

function normalizeMaxBytes(maxBytes: number): number {
  if (Number.isNaN(maxBytes)) throw new RangeError("maxBytes must not be NaN");
  if (maxBytes <= 0) return 0;
  if (!Number.isFinite(maxBytes)) return Number.POSITIVE_INFINITY;
  return Math.floor(maxBytes);
}

function normalizeOffset(fromByte: number): number {
  if (!Number.isFinite(fromByte) || fromByte <= 0) return 0;
  return Math.floor(fromByte);
}

function safeLabel(label: string | undefined): string {
  const raw = label === undefined || label.length === 0 ? DEFAULT_LABEL : label;
  return raw.replace(/[^A-Za-z0-9._-]/g, "_");
}

/**
 * Collects one byte stream, retaining at most `maxBytes` at the tail and optionally spilling the full stream.
 */
export class ByteCollector {
  private readonly maxBytes: number;
  private readonly spill: ByteCollectorOptions["spill"];
  private readonly label: string;
  private chunks: TailChunk[] = [];
  private head = 0;
  private retainedBytes = 0;
  private total = 0;
  private lastEncoding: OutputEncoding = "utf-8";
  private spillFd: number | undefined;
  private spillFile: string | undefined;
  private spillDir: string | undefined;
  private spillDisabled: boolean;
  private sealed = false;

  /**
   * @param options - tail cap, optional spill policy, and stream label.
   */
  constructor(options: ByteCollectorOptions) {
    this.maxBytes = normalizeMaxBytes(options.maxBytes);
    this.spill = options.spill;
    this.label = safeLabel(options.label);
    this.spillDisabled = options.spill === undefined;
  }

  /**
   * Ingest one raw chunk, counting it toward the whole-stream total.
   *
   * @param chunk - raw bytes from one stream data event.
   */
  push(chunk: Uint8Array): void {
    const length = chunk.byteLength;
    if (length === 0) return;
    this.total += length;
    const overflows = this.retainedBytes + length > this.maxBytes;
    const spill = this.spill;
    if (this.sealed) {
      if (this.spillFile !== undefined || this.spillFd !== undefined) this.discardSpill();
    } else if (
      spill !== undefined &&
      !this.spillDisabled &&
      (overflows || this.spillFd !== undefined)
    ) {
      this.spillChunk(spill, chunk);
    }
    if (this.maxBytes <= 0) return;
    if (length >= this.maxBytes) {
      const tail = Buffer.from(chunk.subarray(length - this.maxBytes));
      this.chunks = [{ bytes: tail, start: 0 }];
      this.head = 0;
      this.retainedBytes = tail.byteLength;
      return;
    }
    this.chunks.push({ bytes: Buffer.from(chunk), start: 0 });
    this.retainedBytes += length;
    this.trimToCap();
  }

  /**
   * Close the spill file once the stream has ended. Idempotent.
   */
  seal(): void {
    this.sealed = true;
    const fd = this.spillFd;
    if (fd === undefined) return;
    this.spillFd = undefined;
    try {
      closeSync(fd);
    } catch {
      // WHY: a failed close means the spill may be missing its tail, so it must not be advertised.
      this.spillFile = undefined;
    }
  }

  /**
   * Read the stream delta from an absolute byte offset, decoding it with the shared encoding detector.
   *
   * @param fromByte - whole-stream byte offset to resume from.
   * @returns decoded delta, next absolute offset, lossy flag, and spill path when the spill is intact.
   */
  readFrom(fromByte: number): CollectorRead {
    const total = this.total;
    const from = normalizeOffset(fromByte);
    const tailStart = total - this.retainedBytes;
    const lossy = from < tailStart;
    const start = Math.min(lossy ? tailStart : from, total);
    let slice = start >= total ? EMPTY_BYTES : this.sliceTail(start - tailStart, total - tailStart);
    if (tailStart > 0 && start === tailStart && slice.byteLength > 0) {
      let aligned = 0;
      while (aligned < slice.byteLength && (slice[aligned] & 0xc0) === 0x80) aligned += 1;
      if (aligned > 0) slice = slice.subarray(aligned);
    }
    const decoded = decodeBytes(slice);
    this.lastEncoding = decoded.encoding;
    return {
      text: decoded.text,
      nextOffset: total,
      lossy,
      ...(this.spillFile !== undefined ? { spillPath: this.spillFile } : {}),
    };
  }

  /** Encoding used by the most recent {@link ByteCollector.readFrom} decode. */
  get encoding(): OutputEncoding {
    return this.lastEncoding;
  }

  /** Path of the complete spill file, or `undefined` when no intact spill exists. */
  get spillPath(): string | undefined {
    return this.spillFile;
  }

  /** Whether any bytes were dropped from the head of the retained tail. */
  get truncated(): boolean {
    return this.total > this.maxBytes;
  }

  /** Total bytes ever pushed, including bytes already dropped from memory. */
  get totalBytes(): number {
    return this.total;
  }

  private trimToCap(): void {
    let excess = this.retainedBytes - this.maxBytes;
    while (excess > 0) {
      const headChunk = this.chunks[this.head];
      if (headChunk === undefined) {
        this.retainedBytes = 0;
        break;
      }
      const available = headChunk.bytes.byteLength - headChunk.start;
      if (available <= excess) {
        this.head += 1;
        this.retainedBytes -= available;
        excess -= available;
      } else {
        headChunk.start += excess;
        this.retainedBytes -= excess;
        excess = 0;
      }
    }
    this.compact();
  }

  private compact(): void {
    if (this.head === 0) return;
    if (this.head >= this.chunks.length) {
      this.chunks = [];
      this.head = 0;
      return;
    }
    if (this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
  }

  private sliceTail(from: number, to: number): Uint8Array {
    const length = to - from;
    if (length <= 0) return EMPTY_BYTES;
    const out = Buffer.allocUnsafe(length);
    let written = 0;
    let logical = 0;
    for (let index = this.head; index < this.chunks.length && written < length; index += 1) {
      const chunk = this.chunks[index];
      if (chunk === undefined) continue;
      const available = chunk.bytes.byteLength - chunk.start;
      const chunkBegin = logical;
      const chunkEnd = chunkBegin + available;
      logical = chunkEnd;
      if (chunkEnd <= from) continue;
      if (chunkBegin >= to) break;
      const localFrom = Math.max(from, chunkBegin) - chunkBegin;
      const localTo = Math.min(to, chunkEnd) - chunkBegin;
      out.set(chunk.bytes.subarray(chunk.start + localFrom, chunk.start + localTo), written);
      written += localTo - localFrom;
    }
    return written === length ? out : out.subarray(0, written);
  }

  private spillChunk(spill: SpillOptions, chunk: Uint8Array): void {
    if (this.total > spill.maxBytes) {
      this.discardSpill();
      return;
    }
    try {
      if (this.spillFd === undefined) {
        const file = this.openSpillFile(spill);
        this.spillFd = file.fd;
        this.spillFile = file.path;
        for (let index = this.head; index < this.chunks.length; index += 1) {
          const prior = this.chunks[index];
          if (prior === undefined) continue;
          writeSync(file.fd, prior.bytes.subarray(prior.start));
        }
      }
      writeSync(this.spillFd, chunk);
    } catch {
      // WHY: push runs inside a stream listener; spill I/O failure must never abort in-memory collection.
      this.discardSpill();
    }
  }

  private openSpillFile(spill: SpillOptions): { fd: number; path: string } {
    this.spillDir ??= mkdtempSync(join(spill.dir ?? tmpdir(), "dsh-msys-spill-"));
    const name = `dsh-msys-${process.pid}-${++spillCounter}-${this.label}.log`;
    const path = join(this.spillDir, name);
    const fd = openSync(path, "wx", 0o600);
    return { fd, path };
  }

  private discardSpill(): void {
    const fd = this.spillFd;
    const file = this.spillFile;
    const dir = this.spillDir;
    this.spillFd = undefined;
    this.spillFile = undefined;
    this.spillDir = undefined;
    this.spillDisabled = true;
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // WHY: the spill is already discarded; a failed close cannot make it usable.
      }
    }
    if (file !== undefined) {
      try {
        unlinkSync(file);
      } catch {
        // WHY: an unlink failure leaves at most spill.maxBytes behind, never an unbounded file.
      }
    }
    if (dir !== undefined) {
      try {
        rmdirSync(dir);
      } catch {
        // WHY: a non-empty or externally removed spill directory needs no further cleanup here.
      }
    }
  }
}
