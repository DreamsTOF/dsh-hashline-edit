import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPathContext, type PathContext } from "../../dsh/msys/path-map.js";
import {
  classifyExecutable,
  convertEqValue,
  convertPathListValue,
  convertPathValue,
  convertVolumeValue,
  resolveOnPath,
  skipByPattern,
  toolRuleFor,
} from "../../dsh/msys/windows-tools.js";

const created: string[] = [];
let context: PathContext;
let drive: string;

function setup(): PathContext {
  const base = mkdtempSync(join(tmpdir(), "dsh-windows-tools-"));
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
  drive = [...context.drives][0] ?? "C";
  return context;
}

afterEach(() => {
  while (created.length > 0) {
    const directory = created.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("classifyExecutable", () => {
  it("classifies static MSYS and Windows tools", () => {
    const ctx = setup();
    expect(classifyExecutable("ls", "", ctx)).toBe("msys");
    expect(classifyExecutable("grep", "", ctx)).toBe("msys");
    expect(classifyExecutable("node", "", ctx)).toBe("windows");
    expect(classifyExecutable("node.exe", "", ctx)).toBe("windows");
    expect(classifyExecutable("powershell", "", ctx)).toBe("windows");
    expect(classifyExecutable("C:/Program Files/nodejs/node.exe", "", ctx)).toBe("windows");
  });

  it("classifies executables by path and PATH location", () => {
    const ctx = setup();
    const base = created[0] ?? "";
    const nativeDir = mkdtempSync(join(tmpdir(), "dsh-native-tools-"));
    created.push(nativeDir);
    writeFileSync(join(base, "usr", "bin", "mystery-msys"), "");
    writeFileSync(join(nativeDir, "native.exe"), "");
    const path = join(base, "usr", "bin") + ";" + nativeDir;
    expect(classifyExecutable("mystery-msys", path, ctx)).toBe("msys");
    expect(classifyExecutable("native.exe", path, ctx)).toBe("windows");
    expect(classifyExecutable("native", path, ctx)).toBe("windows");
    expect(classifyExecutable("no-such-tool-xyz", path, ctx)).toBe("unknown");
    expect(classifyExecutable("/" + drive.toLowerCase() + "/tools/foo.exe", "", ctx)).toBe(
      "windows",
    );
    expect(classifyExecutable(join(base, "usr", "bin", "bash.exe"), "", ctx)).toBe("msys");
  });

  it("resolves an executable on PATH for rewrite targets", () => {
    const ctx = setup();
    const base = created[0] ?? "";
    const nativeDir = mkdtempSync(join(tmpdir(), "dsh-native-tools-"));
    created.push(nativeDir);
    writeFileSync(join(nativeDir, "pwsh.exe"), "");
    const path = join(base, "usr", "bin") + ";" + nativeDir;
    const resolved = resolveOnPath("pwsh", path, ctx);
    expect(resolved?.toLowerCase().endsWith("pwsh.exe")).toBe(true);
    expect(resolveOnPath("pwsh", join(base, "usr", "bin"), ctx)).toBeUndefined();
  });
});

describe("toolRuleFor", () => {
  it("records inline-code flags, value flags and positional modes", () => {
    expect(toolRuleFor("node").inlineCodeFlags.has("-e")).toBe(true);
    expect(toolRuleFor("node").inlineCodeFlags.has("--eval")).toBe(true);
    expect(toolRuleFor("python").inlineCodeFlags.has("-c")).toBe(true);
    expect(toolRuleFor("bash").inlineCodeFlags.size).toBe(0);
    expect(toolRuleFor("rg").positional).toBe("skip-first");
    expect(toolRuleFor("git").valueFlags.has("-C")).toBe(true);
    expect(toolRuleFor("psql").valueFlags.has("-f")).toBe(true);
    expect(toolRuleFor("psql").skipValueFlags.has("-c")).toBe(true);
    expect(toolRuleFor("mvn").defineValues).toBe(true);
    expect(toolRuleFor("docker").volumeFlags.has("-v")).toBe(true);
    expect(toolRuleFor("powershell").inlineCodeFlags.has("-Command")).toBe(true);
    expect(toolRuleFor("cmd").inlineCodeFlags.has("/c")).toBe(true);
    expect(toolRuleFor("some-unknown-tool").positional).toBe("paths");
  });
});

describe("value converters", () => {
  it("converts POSIX path values only", () => {
    const ctx = setup();
    const lower = drive.toLowerCase();
    expect(convertPathValue("/" + lower + "/proj/a.txt", ctx)).toBe(drive + ":/proj/a.txt");
    expect(convertPathValue("relative/a.txt", ctx)).toBe("relative/a.txt");
    expect(convertEqValue("/" + lower + "/proj", ctx)).toBe(drive + ":/proj");
    expect(convertPathListValue("/" + lower + "/a;/" + lower + "/b", ctx)).toBe(
      drive + ":/a;" + drive + ":/b",
    );
    expect(convertPathListValue("relative;/" + lower + "/b", ctx)).toBe(
      "relative;" + drive + ":/b",
    );
  });

  it("converts only the host side of docker volume values", () => {
    const ctx = setup();
    const lower = drive.toLowerCase();
    expect(convertVolumeValue("/" + lower + "/data:/var/lib/data", ctx)).toBe(
      drive + ":/data:/var/lib/data",
    );
    expect(convertVolumeValue("/" + lower + "/data:/var/lib/data:ro", ctx)).toBe(
      drive + ":/data:/var/lib/data:ro",
    );
    expect(convertVolumeValue("C:/data:/var/lib/data", ctx)).toBe("C:/data:/var/lib/data");
    expect(convertVolumeValue("named-volume:/data", ctx)).toBe("named-volume:/data");
  });

  it("skips remote scp targets", () => {
    const rule = toolRuleFor("scp");
    expect(skipByPattern(rule, "user@host:/d/remote")).toBe(true);
    expect(skipByPattern(rule, "host:/d/remote")).toBe(true);
    expect(skipByPattern(rule, "/d/local")).toBe(false);
    expect(skipByPattern(rule, "D:/local")).toBe(false);
  });
});
