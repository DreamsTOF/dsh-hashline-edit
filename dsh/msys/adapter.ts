/**
 * Command adapter for the vendored msys_bash tool.
 *
 * The adapter is the single place that knows about the MSYS2/Windows split:
 * argument aliases, workdir mapping, command-aware path conversion for
 * Windows-native executables, UTF-8 environment pins, child PATH curation,
 * raw-byte collection and model-facing hints. The vendored executor calls these
 * hooks only when the host plugin mounts an adapter; without one it keeps its
 * legacy behavior.
 *
 * @module dsh-hashline-edit/msys/adapter
 */
import {
  parseShellCommand,
  type ParsedCommand,
  type ParsedSimpleCommand,
  type ParsedWord,
} from "./command-parser.js";
import { ByteCollector, type ByteCollectorOptions } from "./collector.js";
import { decodeBytes, type DecodedBytes } from "./encoding.js";
import { buildMsysEnv } from "./env.js";
import {
  createPathContext,
  isAbsoluteWorkdir,
  isPosixPathArg,
  resolveWorkdir,
  type PathContext,
} from "./path-map.js";
import {
  classifyExecutable,
  convertEqValue,
  convertPathListValue,
  convertPathValue,
  convertVolumeValue,
  resolveOnPath,
  skipByPattern,
  toolRuleFor,
  type ToolRule,
} from "./windows-tools.js";

/** One argument path conversion performed by the adapter. */
interface PathConversion {
  readonly from: string;
  readonly to: string;
}

/** The command rewrite plan for one msys_bash call. */
interface CommandPlan {
  readonly command: string;
  readonly conversions: readonly PathConversion[];
  readonly warnings: readonly string[];
  readonly usesPowershell: boolean;
  readonly powershellRewritten: boolean;
  readonly powershellKept: boolean;
  readonly usesInlineCode: boolean;
  readonly inlinePosixPath: boolean;
}

/** Timeout alias resolution result. */
interface TimeoutResolution {
  readonly timeoutMs: number | undefined;
  readonly alias: string | undefined;
}

/** The hook surface the vendored msys_bash executor consumes. */
interface MsysAdapter {
  readonly acceptedAliasKeys: readonly string[];
  createContext(options: {
    readonly root: string;
    readonly tmpDir: string;
    readonly home: string;
    readonly dshHome: string;
  }): PathContext;
  resolveTimeoutMs(input: Record<string, unknown>): TimeoutResolution;
  resolveWorkdir(value: unknown, context: PathContext, basisCwd: string | undefined): string;
  isAbsoluteWorkdir(value: unknown, context: PathContext): boolean;
  planCommand(command: string, context: PathContext, env: Record<string, string>): CommandPlan;
  buildEnv(env: Record<string, string | undefined>, context: PathContext): Record<string, string>;
  createCollector(options: ByteCollectorOptions): ByteCollector;
  decodeOutput(bytes: Uint8Array): DecodedBytes;
  renderHints(plan: CommandPlan | undefined, value: Record<string, unknown>): string[];
}

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface PlanState {
  readonly conversions: PathConversion[];
  usesPowershell: boolean;
  powershellRewritten: boolean;
  powershellKept: boolean;
  usesInlineCode: boolean;
  inlinePosixPath: boolean;
}

const MAX_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1_000;
const TIMEOUT_KEYS = ["timeoutMs", "timeout", "timeout_ms"] as const;
const SHELL_WRAPPERS = new Set(["bash", "sh", "dash", "zsh"]);
const POSIX_DRIVE_IN_TEXT = /\/([A-Za-z])\//gu;
const CYGDRIVE_IN_TEXT = /\/cygdrive\/[A-Za-z]\//gu;

function quoteForBash(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value;
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function toolBase(value: string): string {
  const cleaned = value.replace(/^["']|["']$/g, "").replaceAll("\\", "/");
  const segments = cleaned.split("/");
  const base = (segments[segments.length - 1] ?? cleaned).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/u, "");
}

function containsPosixDrivePath(text: string, context: PathContext): boolean {
  if (CYGDRIVE_IN_TEXT.test(text)) return true;
  for (const match of text.matchAll(POSIX_DRIVE_IN_TEXT)) {
    if (context.drives.has((match[1] ?? "").toUpperCase())) return true;
  }
  return false;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  if (edits.length === 0) return text;
  const sorted = [...edits].sort((left, right) => left.start - right.start);
  let result = "";
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor || edit.start > text.length || edit.end < edit.start) continue;
    result += text.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  result += text.slice(cursor);
  return result;
}

function replaceWord(word: ParsedWord, newValue: string, state: PlanState, edits: Edit[]): void {
  edits.push({ start: word.start, end: word.end, text: quoteForBash(newValue) });
  state.conversions.push({ from: word.value, to: newValue });
}

function consumeEnvWrapper(words: readonly ParsedWord[], start: number): number {
  let index = start + 1;
  while (index < words.length) {
    const value = words[index]?.value ?? "";
    if (value === "--") return index + 1;
    if (value === "-u" || value === "--unset" || value === "-C" || value === "--chdir") {
      index += 2;
      continue;
    }
    if (value.startsWith("-")) {
      index += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(value)) {
      index += 1;
      continue;
    }
    return index;
  }
  return index;
}

function consumeWrapper(
  tool: string,
  words: readonly ParsedWord[],
  start: number,
): number | undefined {
  let index = start + 1;
  if (tool === "env") return consumeEnvWrapper(words, start);
  if (tool === "command") {
    while (index < words.length) {
      const value = words[index]?.value ?? "";
      if (value === "--") return index + 1;
      if (value === "-p") {
        index += 1;
        continue;
      }
      if (value.startsWith("-")) return undefined;
      return index;
    }
    return index;
  }
  if (tool === "exec") {
    while (index < words.length) {
      const value = words[index]?.value ?? "";
      if (value === "--") return index + 1;
      if (value === "-a") {
        index += 2;
        continue;
      }
      if (value === "-c" || value === "-l") {
        index += 1;
        continue;
      }
      if (value.startsWith("-")) return undefined;
      return index;
    }
    return index;
  }
  if (tool === "time") {
    while (
      index < words.length &&
      ((words[index]?.value ?? "") === "-p" || (words[index]?.value ?? "") === "--")
    )
      index += 1;
    return index;
  }
  if (tool === "nohup") return index;
  if (tool === "nice") {
    while (index < words.length) {
      const value = words[index]?.value ?? "";
      if (value === "-n") {
        index += 2;
        continue;
      }
      if (/^-\d+$/u.test(value)) {
        index += 1;
        continue;
      }
      break;
    }
    return index;
  }
  if (tool === "stdbuf") {
    while (index < words.length) {
      const value = words[index]?.value ?? "";
      if (value === "-i" || value === "-o" || value === "-e") {
        index += 2;
        continue;
      }
      if (/^-[ioe]./u.test(value)) {
        index += 1;
        continue;
      }
      break;
    }
    return index;
  }
  if (tool === "timeout") {
    while (index < words.length) {
      const value = words[index]?.value ?? "";
      if (value === "-s" || value === "--signal" || value === "-k" || value === "--kill-after") {
        index += 2;
        continue;
      }
      if (
        value === "--preserve-status" ||
        value === "--foreground" ||
        value === "-v" ||
        value === "--verbose"
      ) {
        index += 1;
        continue;
      }
      if (value.startsWith("-")) return undefined;
      break;
    }
    return index + 1;
  }
  return undefined;
}

function collectShellScript(
  word: ParsedWord,
  context: PathContext,
  env: Record<string, string>,
  state: PlanState,
  edits: Edit[],
): void {
  if (word.dynamic) return;
  const inner = word.value;
  if (inner === "") return;
  const parsed = parseShellCommand(inner, 0);
  if (!parsed.ok) return;
  const innerEdits: Edit[] = [];
  collectParsed(parsed, context, env, state, innerEdits);
  if (innerEdits.length === 0) return;
  const rewritten = applyEdits(inner, innerEdits);
  edits.push({ start: word.start, end: word.end, text: quoteForBash(rewritten) });
}

function findShellScriptArg(words: readonly ParsedWord[], start: number): ParsedWord | undefined {
  for (let index = start + 1; index < words.length; index += 1) {
    const value = words[index]?.value ?? "";
    if (value === "--") return undefined;
    if (
      value === "-c" ||
      (value.startsWith("-") && !value.startsWith("--") && value.includes("c"))
    ) {
      return words[index + 1];
    }
  }
  return undefined;
}

function collectSimpleCommand(
  command: ParsedSimpleCommand,
  context: PathContext,
  env: Record<string, string>,
  state: PlanState,
  edits: Edit[],
): void {
  const words = command.words;
  if (words.length === 0) return;
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (word === undefined) return;
    if (word.dynamic) return;
    const base = toolBase(word.value);
    if (
      base === "env" ||
      base === "command" ||
      base === "exec" ||
      base === "time" ||
      base === "nohup" ||
      base === "nice" ||
      base === "stdbuf" ||
      base === "timeout"
    ) {
      const next = consumeWrapper(base, words, index);
      if (next === undefined) return;
      index = next;
      continue;
    }
    break;
  }
  const toolWord = words[index];
  if (toolWord === undefined) return;
  let tool = toolBase(toolWord.value);
  let executable = toolWord.value;
  if (SHELL_WRAPPERS.has(tool)) {
    const script = findShellScriptArg(words, index);
    if (script !== undefined) collectShellScript(script, context, env, state, edits);
    return;
  }
  if (tool === "powershell") {
    state.usesPowershell = true;
    // WHY: inside MSYS2, `powershell` resolves to Windows PowerShell 5.1. Rewrite the
    // WHY: executable to pwsh (PowerShell 7) only when the child PATH resolves pwsh, so
    // WHY: the rewritten command stays runnable and a missing pwsh fails open unchanged.
    if (resolveOnPath("pwsh", env.PATH, context) !== undefined) {
      edits.push({ start: toolWord.start, end: toolWord.end, text: quoteForBash("pwsh") });
      state.powershellRewritten = true;
      tool = "pwsh";
      executable = "pwsh";
    } else {
      state.powershellKept = true;
    }
  } else if (tool === "pwsh") {
    state.usesPowershell = true;
  }
  const kind = classifyExecutable(executable, env.PATH, context);
  if (kind !== "windows") return;
  const rule: ToolRule = toolRuleFor(executable);
  const rgNoPattern =
    tool === "rg" &&
    words.slice(index + 1).some((word) => word.value === "--files" || word.value === "--type-list");
  const rgPatternFlag =
    tool === "rg" &&
    words.slice(index + 1).some((word) => word.value === "-e" || word.value === "--regexp");
  let pending: "value" | "skip" | "inline" | "pathList" | "volume" | undefined;
  let positional = 0;
  let afterDoubleDash = false;
  for (let wordIndex = index + 1; wordIndex < words.length; wordIndex += 1) {
    const word = words[wordIndex];
    if (word === undefined) break;
    const value = word.value;
    if (pending !== undefined) {
      if (pending === "inline") {
        state.usesInlineCode = true;
        if (containsPosixDrivePath(word.raw, context)) state.inlinePosixPath = true;
      } else if (!word.dynamic) {
        if (pending === "value") {
          const converted = convertPathValue(value, context);
          if (converted !== value) replaceWord(word, converted, state, edits);
        } else if (pending === "pathList") {
          const converted = convertPathListValue(value, context);
          if (converted !== value) replaceWord(word, converted, state, edits);
        } else if (pending === "volume") {
          const converted = convertVolumeValue(value, context);
          if (converted !== value) replaceWord(word, converted, state, edits);
        }
      }
      pending = undefined;
      continue;
    }
    if (!afterDoubleDash && value === "--") {
      afterDoubleDash = true;
      continue;
    }
    const windowsStyleFlag = tool === "cmd" && /^\/[A-Za-z]$/u.test(value);
    if (!afterDoubleDash && ((value.startsWith("-") && value !== "-") || windowsStyleFlag)) {
      const equalIndex = value.indexOf("=");
      if (equalIndex > 0) {
        const flag = value.slice(0, equalIndex);
        const rawValue = value.slice(equalIndex + 1);
        if (rule.inlineCodeFlags.has(flag)) {
          state.usesInlineCode = true;
          if (containsPosixDrivePath(value, context)) state.inlinePosixPath = true;
          continue;
        }
        if (rule.volumeFlags.has(flag)) {
          if (!word.dynamic) {
            const converted = convertVolumeValue(rawValue, context);
            if (converted !== rawValue)
              replaceWord(word, value.slice(0, equalIndex + 1) + converted, state, edits);
          }
          continue;
        }
        if (rule.eqPathFlags.has(flag) || (rule.defineValues && flag.startsWith("-D"))) {
          if (!word.dynamic) {
            const converted = convertEqValue(rawValue, context);
            if (converted !== rawValue)
              replaceWord(word, value.slice(0, equalIndex + 1) + converted, state, edits);
          }
          continue;
        }
        if (rule.pathListFlags.has(flag)) {
          if (!word.dynamic) {
            const converted = convertPathListValue(rawValue, context);
            if (converted !== rawValue)
              replaceWord(word, value.slice(0, equalIndex + 1) + converted, state, edits);
          }
          continue;
        }
        if (rule.valueFlags.has(flag)) {
          if (!word.dynamic) {
            const converted = convertPathValue(rawValue, context);
            if (converted !== rawValue)
              replaceWord(word, value.slice(0, equalIndex + 1) + converted, state, edits);
          }
          continue;
        }
        continue;
      }
      if (rule.inlineCodeFlags.has(value)) {
        pending = "inline";
        continue;
      }
      if (rule.volumeFlags.has(value)) {
        pending = "volume";
        continue;
      }
      if (rule.pathListFlags.has(value)) {
        pending = "pathList";
        continue;
      }
      if (rule.valueFlags.has(value)) {
        pending = "value";
        continue;
      }
      if (rule.skipValueFlags.has(value)) {
        pending = "skip";
        continue;
      }
      let handled = false;
      for (const prefix of rule.prefixFlags) {
        if (value.startsWith(prefix) && value.length > prefix.length) {
          const suffix = value.slice(prefix.length);
          if (!word.dynamic && isPosixPathArg(suffix, context)) {
            const converted = convertPathValue(suffix, context);
            if (converted !== suffix) replaceWord(word, prefix + converted, state, edits);
          }
          handled = true;
          break;
        }
      }
      if (handled) continue;
      continue;
    }
    positional += 1;
    if (rule.positional === "none") continue;
    if (rule.positional === "skip-first" && !rgNoPattern && !rgPatternFlag && positional === 1)
      continue;
    if (skipByPattern(rule, value)) continue;
    if (!word.dynamic) {
      const converted = convertPathValue(value, context);
      if (converted !== value) replaceWord(word, converted, state, edits);
    }
  }
}

function collectParsed(
  parsed: ParsedCommand,
  context: PathContext,
  env: Record<string, string>,
  state: PlanState,
  edits: Edit[],
): void {
  for (const command of parsed.commands) collectSimpleCommand(command, context, env, state, edits);
  for (const nested of parsed.nested) collectParsed(nested, context, env, state, edits);
}

/** Create the stateless adapter consumed by the vendored msys_bash executor. */
export function createMsysAdapter(): MsysAdapter {
  return {
    acceptedAliasKeys: ["timeout", "timeout_ms"],
    createContext(options) {
      return createPathContext(options);
    },
    resolveTimeoutMs(input) {
      for (const key of TIMEOUT_KEYS) {
        const raw = input[key];
        if (raw === undefined || raw === null || raw === "") continue;
        const numeric = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(numeric) || numeric <= 0) return { timeoutMs: undefined, alias: key };
        return {
          timeoutMs: Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(numeric))),
          alias: key,
        };
      }
      return { timeoutMs: undefined, alias: undefined };
    },
    resolveWorkdir(value, context, basisCwd) {
      return resolveWorkdir(value, context, basisCwd);
    },
    isAbsoluteWorkdir(value, context) {
      return isAbsoluteWorkdir(value, context);
    },
    planCommand(command, context, env) {
      const parsed = parseShellCommand(command);
      if (!parsed.ok) {
        return {
          command,
          conversions: [],
          warnings: [],
          usesPowershell: false,
          powershellRewritten: false,
          powershellKept: false,
          usesInlineCode: false,
          inlinePosixPath: false,
        };
      }
      const state: PlanState = {
        conversions: [],
        usesPowershell: false,
        powershellRewritten: false,
        powershellKept: false,
        usesInlineCode: false,
        inlinePosixPath: false,
      };
      const edits: Edit[] = [];
      collectParsed(parsed, context, env, state, edits);
      const rewritten = edits.length === 0 ? command : applyEdits(command, edits);
      return {
        command: rewritten,
        conversions: state.conversions,
        warnings: [],
        usesPowershell: state.usesPowershell,
        powershellRewritten: state.powershellRewritten,
        powershellKept: state.powershellKept,
        usesInlineCode: state.usesInlineCode,
        inlinePosixPath: state.inlinePosixPath,
      };
    },
    buildEnv(env, context) {
      return buildMsysEnv({ env, context }).env;
    },
    createCollector(options) {
      return new ByteCollector(options);
    },
    decodeOutput(bytes) {
      return decodeBytes(bytes);
    },
    renderHints(plan, value) {
      const lines: string[] = [];
      if (typeof value.encoding === "string" && value.encoding !== "utf-8") {
        lines.push("[output decoded from " + value.encoding + "]");
      }
      if (plan?.powershellRewritten === true) {
        lines.push(
          "[hint: powershell rewritten to pwsh (PowerShell 7); prefer the pwsh tool (no bash quoting or $ expansion), or write a .ps1 and use -File/-EncodedCommand with single quotes]",
        );
      } else if (plan?.powershellKept === true) {
        lines.push(
          "[hint: powershell kept as Windows PowerShell 5.1 because pwsh (PowerShell 7) is not on PATH; prefer the pwsh tool (no bash quoting or $ expansion), or write a .ps1 and use -File/-EncodedCommand with single quotes]",
        );
      } else if (plan?.usesPowershell === true) {
        lines.push(
          "[hint: pwsh invoked inside bash; prefer the pwsh tool (no bash quoting or $ expansion), or write a .ps1 and use -File/-EncodedCommand with single quotes]",
        );
      }
      if (plan?.usesInlineCode === true && plan.inlinePosixPath) {
        lines.push(
          "[hint: inline script uses a POSIX path; use D:/... or $(pwd -W) inside inline code for Windows-native interpreters]",
        );
      }
      return lines;
    },
  };
}
