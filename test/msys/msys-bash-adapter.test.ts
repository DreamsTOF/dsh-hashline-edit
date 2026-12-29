import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { createMsysAdapter } from "../../dsh/msys/adapter.js";

const entry = new URL("../../vendor/compact-batching/lib/msys-bash.js", import.meta.url);
const { createMsysBashTool } = await import(entry.href);

const created: string[] = [];
const originalDshHome = process.env.DSH_HOME;

function setup() {
  const base = mkdtempSync(join(tmpdir(), "dsh-msys-bash-"));
  created.push(base);
  mkdirSync(join(base, "usr", "bin"), { recursive: true });
  mkdirSync(join(base, "tmp"), { recursive: true });
  mkdirSync(join(base, "home"), { recursive: true });
  const dshHome = join(base, "dsh");
  mkdirSync(dshHome, { recursive: true });
  process.env.DSH_HOME = dshHome;
  const bashPath = join(base, "usr", "bin", "bash.exe");
  const adapter = createMsysAdapter();
  const context = adapter.createContext({
    root: join(base, "usr"),
    tmpDir: join(base, "tmp"),
    home: join(base, "home"),
    dshHome: join(base, "dsh"),
  });
  const drive = [...context.drives][0] ?? "C";
  return { base, bashPath, adapter, context, drive, lower: drive.toLowerCase() };
}

function forward(value: string): string {
  return value.replaceAll("\\", "/");
}

function makeSpawn(chunks: { stdout?: Uint8Array[]; stderr?: Uint8Array[] }) {
  const specs: Record<string, unknown>[] = [];
  const spawn = (spec: Record<string, unknown>) => {
    specs.push(spec);
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const done = new Promise((resolve) => {
      setImmediate(() => {
        for (const chunk of chunks.stdout ?? []) stdout.write(Buffer.from(chunk));
        for (const chunk of chunks.stderr ?? []) stderr.write(Buffer.from(chunk));
        stdout.end();
        stderr.end();
        setImmediate(() => resolve({ exitCode: 0, signal: null }));
      });
    });
    return {
      stdout,
      stderr,
      done,
      collected: {
        stdout: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
        stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
      },
    };
  };
  return { spawn, specs };
}

function makeCtx(spawn: (spec: Record<string, unknown>) => unknown, jobs?: unknown) {
  const services: Record<string, unknown> = {
    subprocess: { spawn },
    sandboxPolicy: { resolve: () => ({ mode: "danger-full-access" }) },
  };
  if (jobs !== undefined) services.jobs = jobs;
  return { get: (name: string) => services[name] };
}

const exec = { agent: { session: { id: "session-1" } }, callId: "call-1" };

afterEach(() => {
  if (originalDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalDshHome;
  while (created.length > 0) {
    const directory = created.pop();
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
  }
});

describe("msys_bash adapter integration", () => {
  it("rewrites the command, maps /tmp, pipes raw bytes and decodes GBK output", async () => {
    const { base, bashPath, adapter, drive, lower } = setup();
    const gbk = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]);
    const { spawn, specs } = makeSpawn({ stdout: [gbk] });
    const tool = createMsysBashTool({
      ctx: makeCtx(spawn),
      config: { bashPath, msysAdapter: adapter, bashProxyEnv: () => ({}) },
    });
    const result = await tool.execute(
      { command: "node /" + lower + "/proj/foo.js", workdir: "/tmp" },
      exec,
    );
    expect(result.status).toBe("completed");
    expect(result.stdout).toBe("中文");
    expect(result.encoding).toBe("gbk");
    expect(result.workdir).toBe(forward(join(base, "tmp")));
    expect(specs[0]?.argv).toEqual([bashPath, "-c", "node " + drive + ":/proj/foo.js"]);
    expect(specs[0]?.cwd).toBe(forward(join(base, "tmp")));
    expect((specs[0]?.stdio as { stdout?: unknown } | undefined)?.stdout).toBe("pipe");
    const rendered = tool.output.render({}, result);
    expect(rendered[0]?.text).toContain("中文");
    expect(rendered[0]?.text).toContain("[output decoded from gbk]");
  });

  it("accepts timeout aliases and rejects unknown keys with the full accepted list", async () => {
    const { bashPath, adapter } = setup();
    const { spawn } = makeSpawn({ stdout: [Buffer.from("ok")] });
    const tool = createMsysBashTool({
      ctx: makeCtx(spawn),
      config: { bashPath, msysAdapter: adapter, bashProxyEnv: () => ({}) },
    });
    const result = await tool.execute({ command: "echo ok", timeout: 5000, workdir: "/tmp" }, exec);
    expect(result.status).toBe("completed");
    await expect(
      tool.execute({ command: "echo ok", timeouteMs: 5000, workdir: "/tmp" }, exec),
    ).rejects.toThrow(/INVALID_ARGS: unknown argument/);
    await expect(
      tool.execute({ command: "echo ok", timeouteMs: 5000, workdir: "/tmp" }, exec),
    ).rejects.toThrow(/timeoutMs/);
  });

  it("rewrites powershell to pwsh and renders the rewrite and inline-code hints", async () => {
    const { base, bashPath, adapter, lower } = setup();
    const toolsDir = join(base, "tools");
    mkdirSync(toolsDir, { recursive: true });
    writeFileSync(join(toolsDir, "pwsh.exe"), "");
    const originalPath = process.env.PATH;
    process.env.PATH = toolsDir + ";" + (originalPath ?? "");
    try {
      const { spawn, specs } = makeSpawn({ stdout: [Buffer.from("ps")] });
      const tool = createMsysBashTool({
        ctx: makeCtx(spawn),
        config: { bashPath, msysAdapter: adapter, bashProxyEnv: () => ({}) },
      });
      const result = await tool.execute(
        { command: 'powershell -Command "Get-Process"', workdir: "/tmp" },
        exec,
      );
      expect(specs[0]?.argv).toEqual([bashPath, "-c", 'pwsh -Command "Get-Process"']);
      expect(
        result.hints?.some((line: string) => line.includes("powershell rewritten to pwsh")),
      ).toBe(true);
      expect(tool.output.render({}, result)[0]?.text).toContain(
        "[hint: powershell rewritten to pwsh",
      );
      const inline = await tool.execute(
        { command: "node -e \"require('/" + lower + "/x')\"", workdir: "/tmp" },
        exec,
      );
      expect(
        inline.hints?.some((line: string) => line.includes("inline script uses a POSIX path")),
      ).toBe(true);
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
    }
  });

  it("decodes background job reads through the same collector", async () => {
    const { bashPath, adapter } = setup();
    const gbk = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]);
    const { spawn } = makeSpawn({ stdout: [gbk] });
    let started: Record<string, unknown> | undefined;
    const jobs = {
      start(spec: Record<string, unknown>) {
        started = spec;
        (spec as { run: () => void }).run();
        return "job-1";
      },
      wait: () => Promise.resolve({ status: "running" }),
      read: () => ({ chunks: [], job: { output: { spillPaths: [] } } }),
      remove: () => undefined,
    };
    const tool = createMsysBashTool({
      ctx: makeCtx(spawn, jobs),
      config: { bashPath, msysAdapter: adapter, bashProxyEnv: () => ({}) },
    });
    const result = await tool.execute(
      { command: "python -c \"print('x')\"", run_in_background: true, workdir: "/tmp" },
      exec,
    );
    expect(result.status).toBe("running");
    expect(result.jobId).toBe("job-1");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const outputs = started?.output as Array<{ read: (from: number) => { text: string } }>;
    expect(outputs[0]?.read(0).text).toBe("中文");
    expect(outputs[1]?.read(0).text).toBe("");
  });

  it("restores legacy collect mode when the adapter kill switch is off", async () => {
    const { base, bashPath } = setup();
    const { spawn, specs } = makeSpawn({});
    const tool = createMsysBashTool({
      ctx: makeCtx(spawn),
      config: { bashPath, msysAdapter: () => undefined, bashProxyEnv: () => ({}) },
    });
    const result = await tool.execute(
      { command: "node /d/foo.js", workdir: join(base, "tmp") },
      exec,
    );
    expect(result.status).toBe("completed");
    expect(result.stdout).toBe("");
    expect(result.encoding).toBeUndefined();
    const stdio = specs[0]?.stdio as Record<string, unknown>;
    expect(stdio.stdout).not.toBe("pipe");
    expect((specs[0]?.argv as string[] | undefined)?.[2]).toBe("node /d/foo.js");
  });
});
