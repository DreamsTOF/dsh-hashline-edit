import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildMsysEnv } from "../../dsh/msys/env.js";
import { createPathContext, type PathContext } from "../../dsh/msys/path-map.js";

const created: string[] = [];
let context: PathContext;
let base: string;

function setup(): PathContext {
  base = mkdtempSync(join(tmpdir(), "dsh-msys-env-"));
  created.push(base);
  mkdirSync(join(base, "usr", "bin"), { recursive: true });
  mkdirSync(join(base, "tmp"), { recursive: true });
  mkdirSync(join(base, "home"), { recursive: true });
  context = createPathContext({
    root: join(base, "usr"),
    tmpDir: join(base, "tmp"),
    home: join(base, "home"),
    dshHome: join(base, "dsh"),
  });
  return context;
}

function forward(value: string): string {
  return value.replaceAll("\\", "/");
}

afterEach(() => {
  while (created.length > 0) {
    const directory = created.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("buildMsysEnv", () => {
  it("pins UTF-8-friendly variables without overriding caller values", () => {
    setup();
    const input = {
      PATH: "C:/Tools",
      PYTHONIOENCODING: "gbk",
      LC_MESSAGES: "en_US.UTF-8",
      PGCLIENTENCODING: "GBK",
      MAVEN_OPTS: "-Xmx1g",
    };
    const result = buildMsysEnv({ env: input, context });
    expect(result.env.PYTHONIOENCODING).toBe("gbk");
    expect(result.env.LC_MESSAGES).toBe("en_US.UTF-8");
    expect(result.env.PGCLIENTENCODING).toBe("GBK");
    expect(result.env.MAVEN_OPTS).toContain("-Xmx1g");
    expect(result.env.MAVEN_OPTS).toContain("-Dfile.encoding=UTF-8");
    expect(input).not.toHaveProperty("PGCLIENTENCODING", "UTF8");
  });

  it("sets defaults and appends Maven encoding flags to empty or missing options", () => {
    setup();
    const first = buildMsysEnv({ env: { PATH: "C:/Tools" }, context });
    expect(first.env.PYTHONIOENCODING).toBe("utf-8");
    expect(first.env.LC_MESSAGES).toBe("C");
    expect(first.env.PGCLIENTENCODING).toBe("UTF8");
    expect(first.env.MAVEN_OPTS).toContain("-Dfile.encoding=UTF-8");
    const second = buildMsysEnv({
      env: { PATH: "C:/Tools", MAVEN_OPTS: "-Dfile.encoding=GBK" },
      context,
    });
    expect(second.env.MAVEN_OPTS).toBe("-Dfile.encoding=GBK");
  });

  it("curates PATH: shim dir first, root bin next, deny entries removed and duplicates collapsed", () => {
    setup();
    const shimDir = join(base, "dsh", "dsh-compact-batching", "msys-shims");
    const inputPath = [
      "C:/WINDOWS.X64_193000_db_home/bin",
      "C:/msys64/mingw64/bin",
      join(base, "usr", "bin"),
      "C:/WindowsApps",
      "C:/WindowsApps",
      join(base, "usr", "bin"),
      "C:/Tools",
    ].join(";");
    const result = buildMsysEnv({ env: { PATH: inputPath }, context });
    const entries = (result.env.PATH ?? "").split(delimiter);
    const normalized = entries.map(forward);
    expect(result.shimDir).toBeDefined();
    if (result.shimDir !== undefined) {
      expect(normalized[0]).toBe(forward(result.shimDir));
      expect(forward(result.shimDir).startsWith(forward(shimDir))).toBe(true);
    }
    expect(normalized[1]).toBe(forward(join(base, "usr", "bin")));
    expect(normalized.some((entry) => /db_home\/bin$/i.test(entry))).toBe(false);
    expect(normalized.some((entry) => /msys64\/mingw64\/bin$/i.test(entry))).toBe(false);
    expect(normalized.filter((entry) => entry === "C:/WindowsApps")).toHaveLength(1);
    expect(normalized).toContain("C:/Tools");
    expect(normalized.filter((entry) => entry === forward(join(base, "usr", "bin")))).toHaveLength(
      1,
    );
  });

  it("installs the shim set idempotently", () => {
    setup();
    const first = buildMsysEnv({ env: { PATH: "C:/Tools" }, context });
    const second = buildMsysEnv({ env: { PATH: "C:/Tools" }, context });
    expect(first.shimDir).toBeDefined();
    expect(second.shimDir).toBe(first.shimDir);
    if (first.shimDir === undefined) return;
    for (const file of [
      "python3",
      "python3.cmd",
      "unzip",
      "diff",
      "cmp",
      "cmp-shim.mjs",
      "xxd",
      "make",
    ]) {
      expect(existsSync(join(first.shimDir, file))).toBe(true);
    }
  });
});
