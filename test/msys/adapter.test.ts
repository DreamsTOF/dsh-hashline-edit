import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMsysAdapter } from "../../dsh/msys/adapter.js";
import { createPathContext, type PathContext } from "../../dsh/msys/path-map.js";

const created: string[] = [];
let context: PathContext;
let drive: string;
let lower: string;
let env: Record<string, string>;

function setup(options: { pwsh?: boolean } = {}): void {
  const base = mkdtempSync(join(tmpdir(), "dsh-msys-adapter-"));
  created.push(base);
  mkdirSync(join(base, "usr", "bin"), { recursive: true });
  mkdirSync(join(base, "tmp"), { recursive: true });
  mkdirSync(join(base, "home"), { recursive: true });
  const toolsDir = mkdtempSync(join(tmpdir(), "dsh-msys-tools-"));
  created.push(toolsDir);
  writeFileSync(join(toolsDir, "mytool.exe"), "");
  if (options.pwsh === true) writeFileSync(join(toolsDir, "pwsh.exe"), "");
  context = createPathContext({
    root: join(base, "usr"),
    tmpDir: join(base, "tmp"),
    home: join(base, "home"),
    dshHome: join(base, "dsh"),
  });
  drive = [...context.drives][0] ?? "C";
  lower = drive.toLowerCase();
  env = { PATH: join(toolsDir) + ";" + join(base, "usr", "bin") };
}

afterEach(() => {
  while (created.length > 0) {
    const directory = created.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

const adapter = createMsysAdapter();

function plan(command: string) {
  return adapter.planCommand(command, context, env);
}

describe("planCommand path conversion", () => {
  it("converts positional paths for Windows-native tools only", () => {
    setup();
    const slash = "/" + lower + "/proj";
    expect(plan("node " + slash + "/foo.js").command).toBe("node " + drive + ":/proj/foo.js");
    expect(plan("python " + slash + "/script.py").command).toBe(
      "python " + drive + ":/proj/script.py",
    );
    expect(plan("mytool " + slash + "/a.txt").command).toBe("mytool " + drive + ":/proj/a.txt");
    expect(plan("ls " + slash).command).toBe("ls " + slash);
    expect(plan("grep -n x " + slash).command).toBe("grep -n x " + slash);
  });

  it("keeps non-path flags, patterns and inline code untouched", () => {
    setup();
    const slash = "/" + lower + "/proj";
    expect(plan("git commit -m " + slash).command).toBe("git commit -m " + slash);
    expect(plan("git diff --no-index " + slash + "/a " + slash + "/b").command).toBe(
      "git diff --no-index " + drive + ":/proj/a " + drive + ":/proj/b",
    );
    expect(plan("rg pattern " + slash).command).toBe("rg pattern " + drive + ":/proj");
    expect(plan("rg --files " + slash).command).toBe("rg --files " + drive + ":/proj");
    expect(plan("rg -e " + slash + " " + slash + "/src").command).toBe(
      "rg -e " + slash + " " + drive + ":/proj/src",
    );
    expect(plan("node -e \"require('" + slash + "')\"").command).toBe(
      "node -e \"require('" + slash + "')\"",
    );
    expect(plan("node --eval=\"require('" + slash + "')\"").command).toBe(
      "node --eval=\"require('" + slash + "')\"",
    );
    expect(plan("taskkill /F /PID 1").command).toBe("taskkill /F /PID 1");
  });

  it("converts path-flag values and attached/defined values", () => {
    setup();
    const slash = "/" + lower + "/proj";
    expect(plan("git -C " + slash + " status").command).toBe("git -C " + drive + ":/proj status");
    expect(plan('git -C "' + slash + '/my repo" status').command).toBe(
      "git -C '" + drive + ":/proj/my repo' status",
    );
    expect(plan("psql -f " + slash + "/a.sql -c \"select '" + slash + "/x'\"").command).toBe(
      "psql -f " + drive + ":/proj/a.sql -c \"select '" + slash + "/x'\"",
    );
    expect(
      plan("mvn -f " + slash + "/pom.xml -Dmdep.outputFile=" + slash + "/out.txt compile").command,
    ).toBe(
      "mvn -f " + drive + ":/proj/pom.xml -Dmdep.outputFile=" + drive + ":/proj/out.txt compile",
    );
    expect(plan('java -cp "' + slash + "/a;" + slash + '/b" Main').command).toBe(
      "java -cp '" + drive + ":/proj/a;" + drive + ":/proj/b' Main",
    );
    expect(
      plan("gcc -I" + slash + "/include -o " + slash + "/out " + slash + "/main.c").command,
    ).toBe(
      "gcc -I" + drive + ":/proj/include -o " + drive + ":/proj/out " + drive + ":/proj/main.c",
    );
    expect(plan("docker run -v " + slash + ":/data image").command).toBe(
      "docker run -v " + drive + ":/proj:/data image",
    );
    expect(plan("scp " + slash + "/a user@host:" + slash + "/b").command).toBe(
      "scp " + drive + ":/proj/a user@host:" + slash + "/b",
    );
  });

  it("rewrites nested bash -c scripts and command substitutions", () => {
    setup();
    const slash = "/" + lower + "/proj";
    expect(plan("bash -c 'node " + slash + "/foo.js'").command).toBe(
      "bash -c 'node " + drive + ":/proj/foo.js'",
    );
    expect(plan("echo $(node " + slash + "/foo.js)").command).toBe(
      "echo $(node " + drive + ":/proj/foo.js)",
    );
    expect(plan("timeout 5 node " + slash + "/foo.js").command).toBe(
      "timeout 5 node " + drive + ":/proj/foo.js",
    );
    expect(plan("env FOO=1 node " + slash + "/foo.js").command).toBe(
      "env FOO=1 node " + drive + ":/proj/foo.js",
    );
  });

  it("quotes converted paths that contain spaces and re-parses to the converted value", () => {
    setup();
    const slash = "/" + lower + "/my proj";
    const result = plan('node "' + slash + '/a.js"');
    expect(result.command).toBe("node '" + drive + ":/my proj/a.js'");
    expect(result.conversions).toEqual([{ from: slash + "/a.js", to: drive + ":/my proj/a.js" }]);
  });

  it("fails open on dynamic words and syntax errors", () => {
    setup();
    const slash = "/" + lower + "/proj";
    expect(plan('node "$DIR/a.js"').command).toBe('node "$DIR/a.js"');
    expect(plan("node '" + slash + "/a.js").command).toBe("node '" + slash + "/a.js");
    expect(plan("node " + slash + "/a.js # trailing").command).toBe(
      "node " + drive + ":/proj/a.js # trailing",
    );
  });

  it("detects inline code and PowerShell usage for hints", () => {
    setup();
    const slash = "/" + lower + "/proj";
    const inline = plan("node -e \"require('" + slash + "')\"");
    expect(inline.usesInlineCode).toBe(true);
    expect(inline.inlinePosixPath).toBe(true);
    const powershell = plan('powershell -Command "Get-Item ' + slash + '"');
    expect(powershell.command).toBe('powershell -Command "Get-Item ' + slash + '"');
    expect(powershell.usesPowershell).toBe(true);
    expect(powershell.usesInlineCode).toBe(true);
    expect(powershell.powershellRewritten).toBe(false);
    expect(powershell.powershellKept).toBe(true);
    const cmd = plan('cmd /c "dir ' + slash + '"');
    expect(cmd.usesInlineCode).toBe(true);
    expect(cmd.usesPowershell).toBe(false);
    const hints = adapter.renderHints(powershell, { encoding: "gbk" });
    expect(hints.some((line) => line.includes("pwsh tool"))).toBe(true);
    expect(hints.some((line) => line.includes("PowerShell 5.1"))).toBe(true);
    expect(hints.some((line) => line.includes("output decoded from gbk"))).toBe(true);
    expect(
      adapter
        .renderHints(inline, {})
        .some((line) => line.includes("inline script uses a POSIX path")),
    ).toBe(true);
  });

  it("rewrites powershell and powershell.exe to pwsh when pwsh resolves on the child PATH", () => {
    setup({ pwsh: true });
    const slash = "/" + lower + "/proj";
    const bare = plan('powershell -Command "Get-Item ' + slash + '"');
    expect(bare.command).toBe('pwsh -Command "Get-Item ' + slash + '"');
    expect(bare.usesPowershell).toBe(true);
    expect(bare.powershellRewritten).toBe(true);
    expect(bare.powershellKept).toBe(false);
    expect(bare.usesInlineCode).toBe(true);
    expect(plan("powershell.exe -NoProfile -File x.ps1").command).toBe(
      "pwsh -NoProfile -File x.ps1",
    );
    expect(plan('"powershell" -Command "Get-Process"').command).toBe('pwsh -Command "Get-Process"');
    expect(
      plan(drive + ":/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -Command 1").command,
    ).toBe("pwsh -Command 1");
    expect(plan("env FOO=1 powershell -Command 1").command).toBe("env FOO=1 pwsh -Command 1");
    expect(plan("timeout 5 powershell -Command 1").command).toBe("timeout 5 pwsh -Command 1");
    expect(plan("bash -c 'powershell -Command 1'").command).toBe("bash -c 'pwsh -Command 1'");
    expect(plan("echo $(powershell -Command 1)").command).toBe("echo $(pwsh -Command 1)");
    expect(
      adapter.renderHints(bare, {}).some((line) => line.includes("powershell rewritten to pwsh")),
    ).toBe(true);
  });

  it("leaves pwsh, dynamic words, argument positions and cmd inline scripts untouched", () => {
    setup({ pwsh: true });
    const pwsh = plan('pwsh -Command "Get-Process"');
    expect(pwsh.command).toBe('pwsh -Command "Get-Process"');
    expect(pwsh.usesPowershell).toBe(true);
    expect(pwsh.powershellRewritten).toBe(false);
    expect(pwsh.powershellKept).toBe(false);
    expect(
      adapter.renderHints(pwsh, {}).some((line) => line.includes("pwsh invoked inside bash")),
    ).toBe(true);
    expect(plan('$PS -Command "Get-Process"').command).toBe('$PS -Command "Get-Process"');
    expect(plan("where powershell").command).toBe("where powershell");
    expect(plan('cmd /c "powershell -Command 1"').command).toBe('cmd /c "powershell -Command 1"');
  });

  it("keeps powershell unchanged when pwsh is not on the child PATH", () => {
    setup();
    const kept = plan('powershell.exe -Command "Get-Process"');
    expect(kept.command).toBe('powershell.exe -Command "Get-Process"');
    expect(kept.powershellKept).toBe(true);
    expect(kept.powershellRewritten).toBe(false);
    expect(
      adapter.renderHints(kept, {}).some((line) => line.includes("kept as Windows PowerShell 5.1")),
    ).toBe(true);
  });
});

describe("adapter helpers", () => {
  it("resolves timeout aliases and clamps values", () => {
    expect(adapter.resolveTimeoutMs({ timeoutMs: 500 })).toEqual({
      timeoutMs: 1000,
      alias: "timeoutMs",
    });
    expect(adapter.resolveTimeoutMs({ timeout: 5000 })).toEqual({
      timeoutMs: 5000,
      alias: "timeout",
    });
    expect(adapter.resolveTimeoutMs({ timeout_ms: 999999 })).toEqual({
      timeoutMs: 600000,
      alias: "timeout_ms",
    });
    expect(adapter.resolveTimeoutMs({ timeouteMs: 5000 })).toEqual({
      timeoutMs: undefined,
      alias: undefined,
    });
    expect(adapter.resolveTimeoutMs({ timeout: "bad" })).toEqual({
      timeoutMs: undefined,
      alias: "timeout",
    });
    expect(adapter.resolveTimeoutMs({})).toEqual({ timeoutMs: undefined, alias: undefined });
    expect(adapter.acceptedAliasKeys).toEqual(["timeout", "timeout_ms"]);
  });

  it("resolves workdirs and builds environments", () => {
    setup();
    expect(adapter.resolveWorkdir("/tmp", context, undefined)).toBe(
      join(context.prefix, "tmp").replaceAll("\\", "/"),
    );
    expect(adapter.isAbsoluteWorkdir("/tmp", context)).toBe(true);
    expect(adapter.isAbsoluteWorkdir("relative", context)).toBe(false);
    const built = adapter.buildEnv({ PATH: "C:/Tools" }, context);
    expect(built.LC_MESSAGES).toBe("C");
    expect(built.PYTHONIOENCODING).toBe("utf-8");
  });

  it("decodes raw bytes and collects streams", () => {
    setup();
    const gbk = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]);
    expect(adapter.decodeOutput(gbk)).toEqual({ text: "中文", encoding: "gbk" });
    const collector = adapter.createCollector({ maxBytes: 1024 });
    collector.push(gbk);
    expect(collector.readFrom(0).text).toBe("中文");
    expect(collector.encoding).toBe("gbk");
  });
});
