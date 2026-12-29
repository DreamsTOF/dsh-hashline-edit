import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMsysAdapter } from "../../dsh/msys/adapter.js";

// @ts-expect-error -- the vendored JS module ships without a TypeScript declaration.
const payloadModule = (await import("../../vendor/compact-batching/lib/msys2-payload.js")) as {
  msysEnv: (root: string, base: Record<string, string>, tmpDir: string) => Record<string, string>;
};
const { msysEnv } = payloadModule;

const bashPath = process.env.MSYS_REAL_BASH ?? "";
const enabled = process.env.MSYS_REAL_TEST === "1" && bashPath !== "" && existsSync(bashPath);
const suite = enabled ? describe : describe.skip;

const created: string[] = [];

function forward(value: string): string {
  return value.replaceAll("\\", "/");
}

function toPosix(value: string): string {
  const normalized = forward(value);
  return "/" + normalized.slice(0, 1).toLowerCase() + normalized.slice(2);
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

suite("real MSYS2 payload probe (MSYS_REAL_TEST=1)", () => {
  afterEach(() => {
    while (created.length > 0) {
      const directory = created.pop();
      if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs converted node/python paths, decodes GBK and materializes shims", async () => {
    const prefix = dirname(dirname(dirname(bashPath)));
    const root = join(prefix, "usr");
    const tmpDir = join(prefix, "tmp");
    const work = mkdtempSync(join(tmpdir(), "dsh-real-msys-"));
    created.push(work);
    const dshHome = join(work, "dsh-home");
    mkdirSync(dshHome, { recursive: true });
    const adapter = createMsysAdapter();
    const context = adapter.createContext({
      root,
      tmpDir,
      home: process.env.USERPROFILE ?? homedir(),
      dshHome,
    });
    const ambient: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (typeof value === "string") ambient[key] = value;
    }
    const env: Record<string, string> = {
      ...ambient,
      ...adapter.buildEnv(msysEnv(root, ambient, tmpDir), context),
    };

    const run = async (command: string, cwd: string): Promise<RunResult> => {
      const plan = adapter.planCommand(command, context, env);
      return await new Promise<RunResult>((resolve, reject) => {
        const child = spawn(bashPath, ["-c", plan.command], { cwd, env, windowsHide: true });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
        child.on("error", reject);
        child.on("close", (code) =>
          resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }),
        );
      });
    };

    const script = join(work, "hello.js");
    const data = join(work, "data.txt");
    writeFileSync(
      script,
      "const fs = require('fs'); console.log('read:' + fs.readFileSync(process.argv[2], 'utf8').trim());\n",
    );
    writeFileSync(data, "hello-real\n");
    const nodeResult = await run("node " + toPosix(script) + " " + toPosix(data), work);
    expect(nodeResult.code).toBe(0);
    expect(adapter.decodeOutput(nodeResult.stdout).text.trim()).toBe("read:hello-real");

    const gbkResult = await run(
      "python -c \"import sys; sys.stdout.buffer.write('中文'.encode('gbk'))\"",
      work,
    );
    expect(gbkResult.code).toBe(0);
    expect(adapter.decodeOutput(gbkResult.stdout)).toEqual({ text: "中文", encoding: "gbk" });

    const encodingResult = await run('python -c "import sys; print(sys.stdout.encoding)"', work);
    expect(adapter.decodeOutput(encodingResult.stdout).text.trim().toLowerCase()).toBe("utf-8");

    const python3Result = await run("python3 --version", work);
    expect(python3Result.code).toBe(0);
    expect(adapter.decodeOutput(python3Result.stdout).text).toMatch(/^Python 3\./);

    const a = join(work, "a.txt");
    const b = join(work, "b.txt");
    writeFileSync(a, "same\n");
    writeFileSync(b, "different\n");
    const diffResult = await run("diff " + toPosix(a) + " " + toPosix(b), work);
    expect(diffResult.code).toBe(1);
    const cmpResult = await run("cmp " + toPosix(a) + " " + toPosix(b), work);
    expect(cmpResult.code).toBe(1);
    const xxdResult = await run("xxd -p " + toPosix(a), work);
    expect(xxdResult.code).toBe(0);
    expect(adapter.decodeOutput(xxdResult.stdout).text.trim()).toBe("73616d650a");

    const zipPath = join(work, "sample.zip");
    const zipResult = await run(
      "python -c \"import zipfile; z=zipfile.ZipFile('" +
        forward(zipPath) +
        "','w'); z.writestr('inside.txt','hi'); z.close()\"",
      work,
    );
    expect(zipResult.code).toBe(0);
    const unzipResult = await run("unzip -l " + toPosix(zipPath), work);
    expect(unzipResult.code).toBe(0);
    expect(adapter.decodeOutput(unzipResult.stdout).text).toContain("inside.txt");

    const resolvedTmp = adapter.resolveWorkdir("/tmp", context, undefined);
    expect(forward(resolvedTmp)).toBe(forward(join(prefix, "tmp")));
    const pwdResult = await run("pwd -W", resolvedTmp);
    expect(pwdResult.code).toBe(0);
    expect(forward(adapter.decodeOutput(pwdResult.stdout).text.trim()).toLowerCase()).toBe(
      forward(resolvedTmp).toLowerCase(),
    );

    const psCommand = "powershell -NoProfile -Command '$PSVersionTable.PSVersion.Major'";
    const psPlan = adapter.planCommand(psCommand, context, env);
    expect(psPlan.powershellRewritten).toBe(true);
    expect(psPlan.command.startsWith("pwsh ")).toBe(true);
    const psResult = await run(psCommand, work);
    expect(psResult.code).toBe(0);
    expect(adapter.decodeOutput(psResult.stdout).text.trim()).toBe("7");
  }, 60_000);
});
