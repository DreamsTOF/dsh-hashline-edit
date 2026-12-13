import { describe, expect, it } from "vitest";
import { ALPHA, HASH_LEN, HASH_RE } from "../../src/hashline/alphabet.js";
import { parseHashRef } from "../../src/hashline/parse.js";
import {
  HASH_SPACE,
  HashIdentity,
  MAX_HASH_LINES,
  USABLE_HASH_SPACE,
  canonicalAnchorPath,
  contentOnlyHashes,
  fileBaseIndex,
  fileHashesFor,
  lineHashes,
} from "../../src/hashline/hash-identity.js";
import { canon } from "../../src/hashline/hash-identity.js";
import { xxh32 } from "../../src/hashline/hasher.js";
import {
  resEdit,
  type LeaseIdentityView,
  type LeaseSpanSource,
} from "../../src/hashline/resolve.js";
import { resolveLeasedEdit } from "../../src/hashline/lease-resolve.js";
import { useTestHome } from "../support/fixtures";

const home = useTestHome();
const BASE = ALPHA.length;

// WHY: independent spelling arithmetic derived from the public alphabet, never from the allocator,
// WHY: so the pins below cannot share a bug with the code under test.
function spellingToIndex(spelling: string): number {
  let idx = 0;
  for (const ch of spelling) idx = idx * BASE + ALPHA.indexOf(ch);
  return idx;
}
function indexToSpelling(idx: number): string {
  let out = "";
  let m = idx;
  for (let j = 0; j < HASH_LEN; j++) {
    out = ALPHA[m % BASE] + out;
    m = Math.floor(m / BASE);
  }
  return out;
}

// WHY: the all-digit band is exactly what the retired reservation withheld, so it is the sharpest
// WHY: probe for `is anything still withheld?`. Enumerated from the alphabet — never a
// WHY: `10 ** HASH_LEN` restatement, so the sample follows the width.
const DIGIT_CHARS = ALPHA.split("").filter((c) => c >= "0" && c <= "9");
function allDigitSpellings(): string[] {
  let out = [""];
  for (let i = 0; i < HASH_LEN; i++) {
    out = out.flatMap((prefix) => DIGIT_CHARS.map((c) => prefix + c));
  }
  return out;
}
const DIGIT_SPELLINGS = allDigitSpellings();
const DIGIT_SHAPE = new RegExp(`^[${DIGIT_CHARS.join("")}]{${HASH_LEN}}$`);

// WHY: reaches the production probe through the prototype so the assertions pin the shipped code,
// WHY: not a reimplementation.
const productionProbe = new HashIdentity() as unknown as {
  nextZeroBit(bits: Uint32Array, start: number): number;
};

describe("the anchor space is the full base62 space", () => {
  it("derives the usable space and line cap from the alphabet, withholding nothing", () => {
    // WHY: the space, the cap and the exhaustion payload are one figure; a reservation reappearing
    // WHY: anywhere would silently shrink the space the leases advertise.
    expect(USABLE_HASH_SPACE).toBe(HASH_SPACE);
    expect(USABLE_HASH_SPACE).toBe(BASE ** HASH_LEN);
    expect(MAX_HASH_LINES).toBe(USABLE_HASH_SPACE);
  });

  it("serves the all-digit spelling a content base index lands on, on the fast path", () => {
    // WHY: the retired reservation pre-marked the digit band as used, so the fast path displaced a
    // WHY: digit base index instead of serving it. The fast path must now serve it verbatim.
    const path = "/x/digit-fast.ts";
    const seed = xxh32(canonicalAnchorPath(path));
    let digitIdx = -1;
    let probeContent = "";
    for (let i = 0; i < 50_000; i++) {
      const candidate = `digit-probe ${i}`;
      const idx = fileBaseIndex(canon(candidate), seed);
      if (DIGIT_SHAPE.test(indexToSpelling(idx))) {
        digitIdx = idx;
        probeContent = candidate;
        break;
      }
    }
    // WHY: in-regime pin — a search that found nothing would make the served-row assertion below
    // WHY: vacuous.
    expect(digitIdx).toBeGreaterThanOrEqual(0);
    const [served] = fileHashesFor(path, `${probeContent}\n`);
    expect(served).toBe(indexToSpelling(digitIdx));
  });

  it("never withholds an all-digit spelling, from its own start or through the walk", () => {
    // WHY: exhaustive over the band, one bit at a time — the mask holds every index except one
    // WHY: digit spelling and the probe starts exactly there, so `getBit` on a digit index is what
    // WHY: decides the answer. A mask that pre-marked the band would make these starts used, and
    // WHY: the probe would run the whole `HASH_SPACE` cycle instead of returning.
    const words = Math.ceil(HASH_SPACE / 32);
    const used = new Uint32Array(words).fill(0xff_ff_ff_ff);
    for (const spelling of DIGIT_SPELLINGS) {
      const idx = spellingToIndex(spelling);
      used[idx >>> 5]! &= ~(1 << (idx & 31));
      expect(productionProbe.nextZeroBit(used, idx)).toBe(idx);
      used[idx >>> 5]! |= 1 << (idx & 31);
    }
    // WHY: and the walk must stop ON the band, never step past it — with every non-digit index
    // WHY: used and the whole band free, a probe from any start has to return a digit spelling.
    // WHY: A skipping walk would exhaust the full cycle and throw E_LARGE_FILE instead.
    const bandFree = new Uint32Array(words).fill(0xff_ff_ff_ff);
    for (const spelling of DIGIT_SPELLINGS) {
      const idx = spellingToIndex(spelling);
      bandFree[idx >>> 5]! &= ~(1 << (idx & 31));
    }
    for (const start of [0, 1, HASH_SPACE >> 1, HASH_SPACE - 1]) {
      const landed = indexToSpelling(productionProbe.nextZeroBit(bandFree, start));
      expect(DIGIT_SHAPE.test(landed)).toBe(true);
    }
  });

  it("resolves an all-digit anchor through the leased seam", () => {
    // WHY: the reservation existed because a digit spelling looked like a line number. Bare rows
    // WHY: carry no line number, so the end-to-end claim is that a session's lease on a digit
    // WHY: spelling resolves exactly like any other.
    const lines = ["alpha", "beta", "gamma"];
    const digits = ["0", "1", "2"].map((c) => c.repeat(HASH_LEN));
    const leases: Record<string, LeaseIdentityView> = {};
    digits.forEach((anchor, i) => {
      leases[anchor] = {
        canonHash: "0",
        lineId: i + 1,
        servedSnapshotHash: "S",
        servedLineNumber: i + 1,
        retiredAt: null,
      };
    });
    const source: LeaseSpanSource = {
      currentSnapshotHash: "S",
      leaseFor: (anchor) => leases[anchor],
      rebasedLineOf: (lineId) => lineId,
      anchorHomes: () => [],
    };
    const resolution = resolveLeasedEdit({
      edit: resEdit({ anchor_from: digits[0]!, anchor_to: digits[2]!, text: "X" }),
      snapshot: { fileHashes: digits, fileLines: lines, filePath: "sample.ts" },
      served: digits,
      source,
    });
    expect(resolution.status).toBe("fast");
    expect(resolution.resolved?.hash_bounds.map((b) => b.line)).toEqual([1, 3]);
  });

  it("keeps a pasted digit spelling on the ordinary shape path", () => {
    // WHY: a digit spelling is a well-formed anchor now, so parse must accept it — a resolve-time
    // WHY: refusal here would make the band the space allocates unaddressable.
    const digits = "1234".slice(0, HASH_LEN);
    expect(parseHashRef(digits)).toEqual({ hash: digits });
    expect(HASH_RE.test(digits)).toBe(true);
  });

  it("file scope changes anchors: same bytes differ by path and from content-only", () => {
    // WHY: refutable file-scoped claim — the same bytes under two paths, and under no path, must
    // WHY: all differ. A content-only regression (ignoring the seed) would collapse all three.
    const content = Array.from({ length: 5_000 }, (_, i) => `stable ${i}`).join("\n");
    const byPathA = fileHashesFor("/test/determinism-a.ts", content);
    const byPathB = fileHashesFor("/test/determinism-b.ts", content);
    const contentOnly = contentOnlyHashes(content);
    expect(byPathA).not.toEqual(byPathB);
    expect(byPathA).not.toEqual(contentOnly);
    expect(byPathB).not.toEqual(contentOnly);
    // WHY: and each deterministically — same inputs, same anchors, whatever caller.
    expect(fileHashesFor("/test/determinism-a.ts", content)).toEqual(byPathA);
    expect(new HashIdentity().hashesForSync(content, "/test/determinism-a.ts")).toEqual(byPathA);
  });

  it("delta path allocates duplicate-heavy new content without skipping spellings", async () => {
    // WHY: `mapStableHashes` is the second allocation site; the duplicate-heavy sample drives its
    // WHY: probe deep into the band the retired reservation used to withhold. Nothing may be
    // WHY: skipped there, so every one of the 20,000 lines gets its own shape-valid anchor.
    const oldContent = "old a\nold b\nold c\n";
    const priorHashes = await lineHashes(oldContent, home.testPath);
    const dupContent = Array.from({ length: 20_000 }, () => "dup line 27").join("\n");
    const fresh = await lineHashes(dupContent, home.testPath, {
      content: oldContent,
      hashes: priorHashes,
    });
    expect(fresh).toHaveLength(20_000);
    expect(new Set(fresh).size).toBe(20_000);
    for (const h of fresh) expect(HASH_RE.test(h)).toBe(true);
  });
});
