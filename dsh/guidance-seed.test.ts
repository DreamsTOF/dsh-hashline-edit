/**
 * Seed-ledger acceptance: an upgrade refreshes a pristine seed but never a
 * user's edit, and a blank file falls back to the default.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PRESETS, ensurePresetGuidance } from "./guidance.js";

const sha = (value: string): string => createHash("sha256").update(value, "utf-8").digest("hex");
const LEDGER = ".seeded.json";
const PRESET = DEFAULT_PRESETS[0] ?? "standard";

let home: string | undefined;

afterEach(async () => {
  if (home !== undefined) await rm(home, { recursive: true, force: true });
  home = undefined;
});

describe("guidance seed ledger", () => {
  it("refreshes an untouched seed on upgrade while keeping a user edit", async () => {
    home = await mkdtemp(join(tmpdir(), "hashline-guidance-"));
    const file = join(home, PRESET, "read.md");
    const ledgerPath = join(home, LEDGER);

    await ensurePresetGuidance(home);
    const seeded = await readFile(file, "utf-8");

    // Simulate an older version's default: different bytes, but the ledger says
    // this plugin seeded them, so an upgrade must refresh to the current default.
    const oldSeed = "---\norder: 1100\n---\n\nOLD SHIPPED DEFAULT\n";
    await writeFile(file, oldSeed, "utf-8");
    const ledger = JSON.parse(await readFile(ledgerPath, "utf-8")) as {
      files: Record<string, string>;
    };
    ledger.files[`${PRESET}/read.md`] = sha(oldSeed);
    await writeFile(ledgerPath, JSON.stringify(ledger), "utf-8");

    await ensurePresetGuidance(home);
    expect(await readFile(file, "utf-8")).toBe(seeded);

    // A user edit no longer matches the recorded seed, so it must survive.
    await writeFile(file, "MY OWN TEXT\n", "utf-8");
    await ensurePresetGuidance(home);
    expect(await readFile(file, "utf-8")).toBe("MY OWN TEXT\n");
  });

  it("rewrites a blank file back to the compiled default", async () => {
    home = await mkdtemp(join(tmpdir(), "hashline-guidance-"));
    const file = join(home, PRESET, "read.md");
    await ensurePresetGuidance(home);
    const seeded = await readFile(file, "utf-8");
    await writeFile(file, "   \n\n", "utf-8");
    await ensurePresetGuidance(home);
    expect(await readFile(file, "utf-8")).toBe(seeded);
  });

  it("seeds a preset added after first boot when discovery reports it", async () => {
    home = await mkdtemp(join(tmpdir(), "hashline-guidance-"));
    const discover = async (): Promise<readonly string[]> => ["late-preset"];
    await ensurePresetGuidance(home, discover);
    const file = join(home, "late-preset", "read.md");
    expect((await readFile(file, "utf-8")).length).toBeGreaterThan(0);
    await writeFile(file, "EDITED LATE\n", "utf-8");
    await ensurePresetGuidance(home, discover);
    expect(await readFile(file, "utf-8")).toBe("EDITED LATE\n");
  });
});
