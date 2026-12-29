/**
 * Executable classification and per-tool argument rules for the msys_bash
 * command adapter.
 *
 * The adapter rewrites path arguments only for executables that resolve outside
 * the prepared MSYS2 prefix (Windows-native .exe/.cmd/.bat) and only for the
 * argument positions the tool actually reads as paths. Everything else stays
 * byte-for-byte untouched.
 *
 * @module dsh-hashline-edit/msys/windows-tools
 */
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import {
  convertPathList,
  convertPathLikeValue,
  isPosixPathArg,
  isWindowsAbsolute,
  normalizeWindowsPath,
  toWindowsPath,
  type PathContext,
} from "./path-map.js";

/** How one executable name resolves in the current child environment. */
type ExecutableKind = "msys" | "windows" | "unknown";

/** Per-tool argument classification rules. */
export interface ToolRule {
  /** Whether positional arguments are paths, none, or paths after the first pattern argument. */
  readonly positional: "paths" | "none" | "skip-first";
  /** Flags whose following argument is a path. */
  readonly valueFlags: ReadonlySet<string>;
  /** Flags whose following argument is not a path (skip conversion, do not treat as positional). */
  readonly skipValueFlags: ReadonlySet<string>;
  /** Flags whose following argument is inline code (skip conversion, flag for hints). */
  readonly inlineCodeFlags: ReadonlySet<string>;
  /** Flags whose following argument is a semicolon-separated path list. */
  readonly pathListFlags: ReadonlySet<string>;
  /** --flag=path forms whose value is a path. */
  readonly eqPathFlags: ReadonlySet<string>;
  /** Whether -Dkey=value values are converted when they look like paths. */
  readonly defineValues: boolean;
  /** Flags whose following argument is host:container (docker -v). */
  readonly volumeFlags: ReadonlySet<string>;
  /** Prefix flags such as -I/dir whose attached value is a path. */
  readonly prefixFlags: readonly string[];
  /** Positional arguments matching these patterns are never converted (remote scp targets). */
  readonly skipArgPatterns: readonly RegExp[];
}

const MSYS_TOOLS = new Set([
  "ls",
  "cat",
  "sed",
  "awk",
  "gawk",
  "mawk",
  "grep",
  "egrep",
  "fgrep",
  "find",
  "xargs",
  "tar",
  "bsdtar",
  "gzip",
  "gunzip",
  "zcat",
  "zstd",
  "unzstd",
  "bzip2",
  "bunzip2",
  "xz",
  "unxz",
  "curl",
  "wget",
  "sort",
  "uniq",
  "head",
  "tail",
  "cut",
  "tr",
  "wc",
  "tee",
  "mkdir",
  "rmdir",
  "rm",
  "cp",
  "mv",
  "ln",
  "chmod",
  "chown",
  "chgrp",
  "touch",
  "stat",
  "realpath",
  "readlink",
  "dirname",
  "basename",
  "echo",
  "printf",
  "test",
  "true",
  "false",
  "pwd",
  "cd",
  "pushd",
  "popd",
  "sleep",
  "date",
  "uname",
  "which",
  "whereis",
  "file",
  "od",
  "hexdump",
  "strings",
  "split",
  "comm",
  "join",
  "paste",
  "fold",
  "fmt",
  "column",
  "nl",
  "tac",
  "rev",
  "seq",
  "expr",
  "bc",
  "diff",
  "cmp",
  "unzip",
  "xxd",
  "make",
  "cygpath",
  "sh",
  "bash",
  "dash",
  "zsh",
  "env",
  "timeout",
  "nice",
  "nohup",
  "stdbuf",
  "time",
  "command",
  "exec",
  "kill",
  "pkill",
  "ps",
]);

const WINDOWS_TOOLS = new Set([
  "node",
  "nodejs",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "corepack",
  "tsc",
  "eslint",
  "prettier",
  "python",
  "python3",
  "py",
  "pip",
  "pip3",
  "rg",
  "git",
  "java",
  "javac",
  "jar",
  "javaw",
  "mvn",
  "gradle",
  "psql",
  "pg_dump",
  "pg_restore",
  "createdb",
  "dropdb",
  "docker",
  "docker-compose",
  "kubectl",
  "helm",
  "gcc",
  "g++",
  "cc",
  "clang",
  "cmake",
  "ninja",
  "patch",
  "zip",
  "ssh",
  "scp",
  "sftp",
  "dotnet",
  "cargo",
  "rustc",
  "go",
  "gh",
  "ffmpeg",
  "ffprobe",
  "magick",
  "convert",
  "powershell",
  "pwsh",
  "cmd",
  "tasklist",
  "taskkill",
  "netstat",
  "sc",
  "reg",
  "where",
  "winget",
  "choco",
  "7z",
  "sqlite3",
  "redis-cli",
  "code",
  "msbuild",
  "cl",
  "mingw32-make",
]);

interface RuleInput {
  readonly positional: "paths" | "none" | "skip-first";
  readonly valueFlags?: readonly string[];
  readonly skipValueFlags?: readonly string[];
  readonly inlineCodeFlags?: readonly string[];
  readonly pathListFlags?: readonly string[];
  readonly eqPathFlags?: readonly string[];
  readonly defineValues?: boolean;
  readonly volumeFlags?: readonly string[];
  readonly prefixFlags?: readonly string[];
  readonly skipArgPatterns?: readonly RegExp[];
}

function rule(partial: RuleInput): ToolRule {
  return {
    positional: partial.positional,
    valueFlags: new Set(partial.valueFlags ?? []),
    skipValueFlags: new Set(partial.skipValueFlags ?? []),
    inlineCodeFlags: new Set(partial.inlineCodeFlags ?? []),
    pathListFlags: new Set(partial.pathListFlags ?? []),
    eqPathFlags: new Set(partial.eqPathFlags ?? []),
    defineValues: partial.defineValues ?? false,
    volumeFlags: new Set(partial.volumeFlags ?? []),
    prefixFlags: partial.prefixFlags ?? [],
    skipArgPatterns: partial.skipArgPatterns ?? [],
  };
}

const RULES = new Map<string, ToolRule>([
  [
    "node",
    rule({
      positional: "paths",
      valueFlags: ["--env-file", "--env-file-if-exists"],
      skipValueFlags: [
        "-r",
        "--require",
        "--import",
        "-C",
        "--conditions",
        "--loader",
        "--experimental-loader",
        "--input-type",
      ],
      inlineCodeFlags: ["-e", "--eval", "-p", "--print"],
      eqPathFlags: ["--env-file", "--env-file-if-exists"],
    }),
  ],
  [
    "python",
    rule({
      positional: "paths",
      skipValueFlags: ["-m", "-W", "-X", "-Q"],
      inlineCodeFlags: ["-c"],
    }),
  ],
  [
    "python3",
    rule({
      positional: "paths",
      skipValueFlags: ["-m", "-W", "-X", "-Q"],
      inlineCodeFlags: ["-c"],
    }),
  ],
  [
    "py",
    rule({
      positional: "paths",
      skipValueFlags: ["-m", "-W", "-X", "-Q"],
      inlineCodeFlags: ["-c"],
    }),
  ],
  [
    "npm",
    rule({
      positional: "paths",
      valueFlags: ["--dir", "--prefix", "-C", "--workspace", "--filter"],
      skipValueFlags: ["--registry", "--tag", "--version", "--userconfig"],
      eqPathFlags: ["--dir", "--prefix", "--userconfig"],
    }),
  ],
  [
    "npx",
    rule({
      positional: "paths",
      valueFlags: ["--dir", "--prefix", "-C", "--workspace", "--filter"],
      skipValueFlags: ["--registry", "--tag"],
      eqPathFlags: ["--dir", "--prefix"],
    }),
  ],
  [
    "pnpm",
    rule({
      positional: "paths",
      valueFlags: [
        "--dir",
        "--prefix",
        "-C",
        "--workspace",
        "--filter",
        "--store-dir",
        "--cache-dir",
      ],
      skipValueFlags: ["--registry", "--tag", "--config"],
      eqPathFlags: ["--dir", "--prefix", "--store-dir", "--cache-dir"],
    }),
  ],
  [
    "yarn",
    rule({
      positional: "paths",
      valueFlags: ["--cwd", "--modules-folder", "--cache-folder"],
      skipValueFlags: ["--registry", "--tag"],
      eqPathFlags: ["--cwd", "--modules-folder", "--cache-folder"],
    }),
  ],
  [
    "rg",
    rule({
      positional: "skip-first",
      skipValueFlags: [
        "-e",
        "--regexp",
        "-g",
        "--glob",
        "-t",
        "--type",
        "-T",
        "--type-not",
        "--type-add",
        "--max-count",
        "-m",
        "-A",
        "-B",
        "-C",
        "--after-context",
        "--before-context",
        "--context",
        "--max-depth",
        "-d",
        "--threads",
        "-j",
        "--color",
        "--colors",
        "--encoding",
        "-E",
        "--path-separator",
        "--pre",
        "--pre-glob",
        "--engine",
        "--sort",
        "--sortr",
      ],
    }),
  ],
  [
    "git",
    rule({
      positional: "paths",
      valueFlags: ["-C", "--git-dir", "--work-tree", "--file", "--output", "-o", "--exec-path"],
      skipValueFlags: [
        "-m",
        "--message",
        "--grep",
        "-S",
        "-G",
        "--author",
        "--committer",
        "--since",
        "--until",
        "--format",
        "--pretty",
        "--date",
        "--branch",
        "-b",
        "--config",
        "--env",
        "--namespace",
        "--super-prefix",
        "--max-count",
        "-n",
        "--skip",
        "--offset",
        "--color",
        "--diff-filter",
        "--find-renames",
        "-M",
        "--find-copies",
        "--depth",
        "--strategy",
        "-s",
        "--strategy-option",
        "-X",
        "--upload-pack",
        "--receive-pack",
        "--reference",
        "--separate-git-dir",
      ],
      eqPathFlags: ["--git-dir", "--work-tree", "--file", "--output", "--exec-path"],
    }),
  ],
  [
    "java",
    rule({
      positional: "paths",
      valueFlags: [
        "-cp",
        "-classpath",
        "--class-path",
        "-d",
        "-sourcepath",
        "--module-path",
        "-p",
        "--upgrade-module-path",
        "-jar",
      ],
      pathListFlags: [
        "-cp",
        "-classpath",
        "--class-path",
        "--module-path",
        "--upgrade-module-path",
      ],
      skipValueFlags: ["-X", "-XX", "-D"],
    }),
  ],
  [
    "javac",
    rule({
      positional: "paths",
      valueFlags: [
        "-cp",
        "-classpath",
        "--class-path",
        "-d",
        "-sourcepath",
        "--module-path",
        "-p",
        "--module-source-path",
        "-h",
        "-s",
      ],
      pathListFlags: ["-cp", "-classpath", "--class-path", "--module-path", "--module-source-path"],
      skipValueFlags: [
        "-encoding",
        "--release",
        "-source",
        "-target",
        "--source",
        "--target",
        "-J",
        "-X",
      ],
    }),
  ],
  [
    "jar",
    rule({
      positional: "paths",
      valueFlags: ["-C", "-f", "--file"],
      skipValueFlags: ["-J", "-m", "--manifest"],
      eqPathFlags: ["--file"],
    }),
  ],
  [
    "mvn",
    rule({
      positional: "paths",
      valueFlags: [
        "-f",
        "--file",
        "-s",
        "--settings",
        "-gs",
        "--global-settings",
        "-t",
        "--toolchains",
      ],
      skipValueFlags: [
        "-pl",
        "--projects",
        "-P",
        "--activate-profiles",
        "-T",
        "--threads",
        "-l",
        "--log-file",
        "-B",
        "-q",
        "-X",
      ],
      eqPathFlags: [
        "-f",
        "--file",
        "-s",
        "--settings",
        "-gs",
        "--global-settings",
        "-t",
        "--toolchains",
      ],
      defineValues: true,
    }),
  ],
  [
    "gradle",
    rule({
      positional: "paths",
      valueFlags: ["-p", "--project-dir", "-b", "--build-file", "-c", "--settings-file"],
      skipValueFlags: ["-x", "--exclude-task", "-D", "-P"],
      eqPathFlags: ["-p", "--project-dir", "-b", "--build-file", "-c", "--settings-file"],
      defineValues: true,
    }),
  ],
  [
    "psql",
    rule({
      positional: "none",
      valueFlags: ["-f", "--file", "-o", "--output", "-L", "--log-file"],
      skipValueFlags: [
        "-c",
        "--command",
        "-d",
        "--dbname",
        "-h",
        "--host",
        "-p",
        "--port",
        "-U",
        "--username",
        "-v",
        "--set",
        "-P",
        "--pset",
        "-F",
        "--field-separator",
        "-R",
        "--record-separator",
        "--variable",
        "-V",
      ],
    }),
  ],
  [
    "pg_dump",
    rule({
      positional: "none",
      valueFlags: [
        "-f",
        "--file",
        "-d",
        "--dbname",
        "-h",
        "--host",
        "-p",
        "--port",
        "-U",
        "--username",
      ],
      skipValueFlags: [
        "-d",
        "--dbname",
        "-h",
        "--host",
        "-p",
        "--port",
        "-U",
        "--username",
        "-F",
        "--format",
        "-t",
        "--table",
        "-n",
        "--schema",
      ],
    }),
  ],
  [
    "pg_restore",
    rule({
      positional: "paths",
      valueFlags: [
        "-f",
        "--file",
        "-d",
        "--dbname",
        "-h",
        "--host",
        "-p",
        "--port",
        "-U",
        "--username",
      ],
      skipValueFlags: [
        "-d",
        "--dbname",
        "-h",
        "--host",
        "-p",
        "--port",
        "-U",
        "--username",
        "-F",
        "--format",
        "-t",
        "--table",
        "-n",
        "--schema",
      ],
    }),
  ],
  [
    "docker",
    rule({
      positional: "none",
      valueFlags: [
        "-f",
        "--file",
        "--project-directory",
        "--context",
        "--config",
        "--tlscacert",
        "--tlscert",
        "--tlskey",
        "--output",
        "-o",
      ],
      volumeFlags: ["-v", "--volume"],
      skipValueFlags: [
        "-p",
        "--publish",
        "-e",
        "--env",
        "--env-file",
        "--name",
        "--network",
        "--entrypoint",
        "-u",
        "--user",
        "-w",
        "--workdir",
        "--platform",
        "--restart",
        "--memory",
        "--cpus",
        "--label",
        "-l",
        "--tag",
        "-t",
        "--build-arg",
        "--target",
        "--progress",
        "--format",
        "--filter",
      ],
      eqPathFlags: ["-f", "--file", "--project-directory", "--context", "--output"],
    }),
  ],
  [
    "kubectl",
    rule({
      positional: "paths",
      valueFlags: ["-f", "--filename", "--kubeconfig"],
      skipValueFlags: [
        "-o",
        "--output",
        "-n",
        "--namespace",
        "--context",
        "--cluster",
        "--user",
        "--selector",
        "-l",
        "--field-selector",
      ],
      eqPathFlags: ["-f", "--filename", "--kubeconfig"],
    }),
  ],
  [
    "helm",
    rule({
      positional: "paths",
      valueFlags: ["-f", "--values", "--kubeconfig", "--registry-config"],
      skipValueFlags: ["-n", "--namespace", "--set", "--set-string", "--set-file", "--version"],
      eqPathFlags: ["-f", "--values", "--kubeconfig", "--registry-config"],
    }),
  ],
  [
    "gcc",
    rule({
      positional: "paths",
      valueFlags: ["-o", "-I", "-L", "-isystem", "-include", "-imacros", "-MF", "-MT", "-MQ"],
      skipValueFlags: [
        "-D",
        "-U",
        "-std",
        "-march",
        "-m",
        "-W",
        "-f",
        "-O",
        "-g",
        "-x",
        "-Wl",
        "-Wa",
      ],
      prefixFlags: ["-I", "-L", "-isystem", "-include", "-MF", "-MT", "-MQ", "-o"],
    }),
  ],
  [
    "g++",
    rule({
      positional: "paths",
      valueFlags: ["-o", "-I", "-L", "-isystem", "-include", "-imacros", "-MF", "-MT", "-MQ"],
      skipValueFlags: [
        "-D",
        "-U",
        "-std",
        "-march",
        "-m",
        "-W",
        "-f",
        "-O",
        "-g",
        "-x",
        "-Wl",
        "-Wa",
      ],
      prefixFlags: ["-I", "-L", "-isystem", "-include", "-MF", "-MT", "-MQ", "-o"],
    }),
  ],
  [
    "cc",
    rule({
      positional: "paths",
      valueFlags: ["-o", "-I", "-L", "-isystem", "-include", "-imacros", "-MF", "-MT", "-MQ"],
      skipValueFlags: [
        "-D",
        "-U",
        "-std",
        "-march",
        "-m",
        "-W",
        "-f",
        "-O",
        "-g",
        "-x",
        "-Wl",
        "-Wa",
      ],
      prefixFlags: ["-I", "-L", "-isystem", "-include", "-MF", "-MT", "-MQ", "-o"],
    }),
  ],
  [
    "clang",
    rule({
      positional: "paths",
      valueFlags: ["-o", "-I", "-L", "-isystem", "-include", "-imacros", "-MF", "-MT", "-MQ"],
      skipValueFlags: ["-D", "-U", "-std", "-march", "-m", "-W", "-f", "-O", "-g", "-x"],
      prefixFlags: ["-I", "-L", "-isystem", "-include", "-MF", "-MT", "-MQ", "-o"],
    }),
  ],
  [
    "cmake",
    rule({
      positional: "paths",
      valueFlags: ["-S", "-B", "-C", "--install-prefix", "--toolchain-file", "--graphviz"],
      skipValueFlags: ["-G", "-T", "-A", "--build", "--target", "--config"],
      eqPathFlags: ["-S", "-B", "-C", "--install-prefix", "--toolchain-file", "--graphviz"],
      defineValues: true,
    }),
  ],
  [
    "ninja",
    rule({
      positional: "paths",
      valueFlags: ["-f", "-C"],
      skipValueFlags: ["-j", "-k", "-l", "-d", "-t", "-w"],
    }),
  ],
  [
    "patch",
    rule({
      positional: "paths",
      valueFlags: [
        "-i",
        "--input",
        "-o",
        "--output",
        "-d",
        "--directory",
        "-r",
        "--reject-file",
        "-B",
        "-Y",
        "-z",
      ],
      skipValueFlags: [
        "-p",
        "-b",
        "-V",
        "-F",
        "--strip",
        "--suffix",
        "--basename-prefix",
        "--fuzz",
      ],
    }),
  ],
  [
    "zip",
    rule({
      positional: "paths",
      valueFlags: ["-i", "--include", "-x", "--exclude"],
      skipValueFlags: ["-n", "-t", "-tt"],
    }),
  ],
  [
    "ssh",
    rule({
      positional: "none",
      valueFlags: ["-i", "-F", "-E", "-S"],
      skipValueFlags: ["-o", "-l", "-p", "-J", "-L", "-R", "-D", "-W", "-b", "-c", "-m", "-Q"],
    }),
  ],
  [
    "scp",
    rule({
      positional: "paths",
      valueFlags: ["-i", "-F", "-P", "-o", "-c", "-l", "-S"],
      skipValueFlags: ["-P", "-o", "-c", "-l"],
      skipArgPatterns: [/@/, /^[^/]*:/],
    }),
  ],
  [
    "dotnet",
    rule({
      positional: "paths",
      valueFlags: ["-o", "--output", "--project", "--configfile", "--runtimeconfig"],
      skipValueFlags: [
        "-c",
        "--configuration",
        "-f",
        "--framework",
        "-r",
        "--runtime",
        "-v",
        "--verbosity",
      ],
      eqPathFlags: ["--output", "--project", "--configfile", "--runtimeconfig"],
    }),
  ],
  [
    "cargo",
    rule({
      positional: "paths",
      valueFlags: ["--manifest-path", "--target-dir", "-o"],
      skipValueFlags: [
        "-p",
        "--package",
        "--features",
        "--bin",
        "--example",
        "--profile",
        "-j",
        "--jobs",
        "--color",
      ],
      eqPathFlags: ["--manifest-path", "--target-dir"],
    }),
  ],
  [
    "rustc",
    rule({
      positional: "paths",
      valueFlags: ["-o", "--out-dir", "--extern", "-L"],
      skipValueFlags: [
        "--edition",
        "--crate-name",
        "--crate-type",
        "--emit",
        "-C",
        "-Z",
        "-A",
        "-W",
        "-D",
        "-F",
        "--cfg",
      ],
      eqPathFlags: ["--out-dir"],
    }),
  ],
  [
    "go",
    rule({
      positional: "paths",
      valueFlags: ["-o", "-C", "-modfile"],
      skipValueFlags: [
        "-ldflags",
        "-tags",
        "-gcflags",
        "-asmflags",
        "-p",
        "-run",
        "-bench",
        "-timeout",
        "-mod",
        "-exec",
      ],
    }),
  ],
  [
    "gh",
    rule({
      positional: "paths",
      valueFlags: ["--body-file", "--output", "-o", "--input"],
      skipValueFlags: [
        "-R",
        "--repo",
        "-F",
        "--field",
        "-f",
        "--raw-field",
        "-H",
        "--header",
        "-b",
        "--body",
        "-t",
        "--title",
        "--jq",
        "--template",
        "--method",
        "-X",
        "--limit",
        "-L",
      ],
      eqPathFlags: ["--body-file", "--output", "--input"],
    }),
  ],
  [
    "ffmpeg",
    rule({
      positional: "paths",
      valueFlags: ["-i", "-filter_complex_script", "-filter_script", "-o"],
      skipValueFlags: [
        "-c",
        "-codec",
        "-f",
        "-format",
        "-r",
        "-s",
        "-b:v",
        "-b:a",
        "-ar",
        "-ac",
        "-t",
        "-ss",
        "-vf",
        "-af",
        "-map",
        "-loglevel",
        "-preset",
        "-crf",
        "-pix_fmt",
        "-movflags",
      ],
    }),
  ],
  [
    "ffprobe",
    rule({
      positional: "paths",
      valueFlags: ["-i", "-o"],
      skipValueFlags: [
        "-v",
        "-show_format",
        "-show_streams",
        "-of",
        "-print_format",
        "-select_streams",
      ],
    }),
  ],
  [
    "magick",
    rule({
      positional: "paths",
      valueFlags: ["-i", "-o", "-write", "-define", "-size"],
      skipValueFlags: [
        "-resize",
        "-quality",
        "-format",
        "-background",
        "-fill",
        "-stroke",
        "-density",
        "-colorspace",
        "-filter",
        "-gravity",
        "-crop",
        "-rotate",
        "-depth",
        "-compress",
      ],
    }),
  ],
  [
    "convert",
    rule({
      positional: "paths",
      valueFlags: ["-i", "-o", "-write", "-define", "-size"],
      skipValueFlags: [
        "-resize",
        "-quality",
        "-format",
        "-background",
        "-fill",
        "-stroke",
        "-density",
        "-colorspace",
        "-filter",
        "-gravity",
        "-crop",
        "-rotate",
        "-depth",
        "-compress",
      ],
    }),
  ],
  [
    "powershell",
    rule({
      positional: "none",
      valueFlags: ["-File", "-WorkingDirectory", "-f", "-wd"],
      inlineCodeFlags: ["-Command", "-c", "-EncodedCommand", "-e", "-ec"],
      skipValueFlags: [
        "-ExecutionPolicy",
        "-ep",
        "-WindowStyle",
        "-Version",
        "-v",
        "-OutputFormat",
        "-of",
        "-InputFormat",
        "-if",
        "-ConfigurationName",
      ],
    }),
  ],
  [
    "pwsh",
    rule({
      positional: "none",
      valueFlags: ["-File", "-WorkingDirectory", "-f", "-wd"],
      inlineCodeFlags: ["-Command", "-c", "-EncodedCommand", "-e", "-ec"],
      skipValueFlags: [
        "-ExecutionPolicy",
        "-ep",
        "-WindowStyle",
        "-Version",
        "-v",
        "-OutputFormat",
        "-of",
        "-InputFormat",
        "-if",
        "-ConfigurationName",
      ],
    }),
  ],
  [
    "cmd",
    rule({
      positional: "none",
      inlineCodeFlags: ["/c", "/k", "/C", "/K", "/r", "/R"],
    }),
  ],
  ["sqlite3", rule({ positional: "paths" })],
  ["code", rule({ positional: "paths", valueFlags: ["--user-data-dir", "--extensions-dir"] })],
  ["7z", rule({ positional: "paths", valueFlags: ["-o"] })],
  [
    "tsc",
    rule({
      positional: "paths",
      valueFlags: ["--project", "-p", "--outDir", "--tsconfig"],
      skipValueFlags: [
        "--target",
        "--module",
        "--moduleResolution",
        "--lib",
        "--jsx",
        "--locale",
        "--pretty",
      ],
      eqPathFlags: ["--project", "--outDir", "--tsconfig"],
    }),
  ],
  [
    "eslint",
    rule({
      positional: "paths",
      valueFlags: ["--config", "-c", "--output-file", "-o", "--cache-location"],
      skipValueFlags: ["--format", "-f", "--ext", "--parser-options", "--rule"],
      eqPathFlags: ["--config", "--output-file", "--cache-location"],
    }),
  ],
  [
    "prettier",
    rule({
      positional: "paths",
      valueFlags: ["--config", "--ignore-path", "--parser"],
      skipValueFlags: ["--parser", "--print-width", "--tab-width"],
      eqPathFlags: ["--config", "--ignore-path"],
    }),
  ],
  [
    "mingw32-make",
    rule({
      positional: "paths",
      valueFlags: ["-f", "-C", "-o", "-W", "-I"],
      skipValueFlags: [
        "-j",
        "-l",
        "-k",
        "-n",
        "-s",
        "-t",
        "-q",
        "-p",
        "-r",
        "-R",
        "-B",
        "-e",
        "-d",
      ],
    }),
  ],
]);

const DEFAULT_RULE: ToolRule = rule({ positional: "paths" });

const classifyCache = new Map<string, ExecutableKind>();

function executableName(name: string): string {
  const cleaned = name.replace(/^["']|["']$/g, "").replaceAll("\\", "/");
  const base = basename(cleaned).toLowerCase();
  return base.replace(/\.(exe|cmd|bat|com|ps1)$/u, "");
}

function insidePrefix(candidate: string, context: PathContext): boolean {
  const normalized = normalizeWindowsPath(candidate).toLowerCase();
  const prefix = normalizeWindowsPath(context.prefix).toLowerCase().replace(/\/+$/u, "");
  return normalized === prefix || normalized.startsWith(prefix + "/");
}

/**
 * Whether a candidate path is an executable entry: a regular file or a
 * reparse point. `existsSync` follows links, so it reports false for a
 * Microsoft Store app-execution alias such as `.../WindowsApps/pwsh.exe`
 * (its target denies stat with EACCES); lstat opens the entry itself and
 * sees the symlink. A directory never matches.
 */
function candidateExists(candidate: string): boolean {
  try {
    const stat = lstatSync(candidate);
    return stat.isFile() || stat.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolve one executable name against the child PATH, returning the first
 * existing candidate path. The adapter also calls this to prove that a
 * rewrite target (`pwsh`) is runnable in the same child environment.
 */
export function resolveOnPath(
  name: string,
  envPath: string | undefined,
  context: PathContext,
): string | undefined {
  if (typeof envPath !== "string" || envPath === "") return undefined;
  const separator = envPath.includes(";") ? ";" : ":";
  for (const rawEntry of envPath.split(separator)) {
    let entry = rawEntry.trim().replace(/^["']|["']$/g, "");
    if (entry === "") continue;
    if (entry.startsWith("/")) entry = toWindowsPath(entry, context) ?? entry;
    if (!isWindowsAbsolute(entry)) continue;
    const directory = normalizeWindowsPath(entry);
    for (const candidate of [
      join(directory, name),
      join(directory, name + ".exe"),
      join(directory, name + ".cmd"),
      join(directory, name + ".bat"),
      join(directory, name + ".com"),
    ]) {
      if (candidateExists(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Classify one executable name for the current child PATH. A path inside the
 * prepared MSYS prefix is an MSYS tool; an outside .exe/.cmd/.bat/.com is
 * Windows-native; anything unresolved is unknown and never rewritten.
 */
export function classifyExecutable(
  name: string,
  envPath: string | undefined,
  context: PathContext,
): ExecutableKind {
  if (name === "") return "unknown";
  const cacheKey = name + "\u0000" + (envPath ?? "");
  const cached = classifyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  let kind: ExecutableKind = "unknown";
  const cleaned = name.replace(/^["']|["']$/g, "").replaceAll("\\", "/");
  if (cleaned.includes("/")) {
    const mapped = cleaned.startsWith("/") ? toWindowsPath(cleaned, context) : cleaned;
    if (mapped !== undefined && isWindowsAbsolute(mapped)) {
      if (insidePrefix(mapped, context)) kind = "msys";
      else if (/\.(exe|cmd|bat|com|ps1)$/iu.test(mapped)) kind = "windows";
    }
  } else {
    const base = executableName(name);
    if (MSYS_TOOLS.has(base)) kind = "msys";
    else if (WINDOWS_TOOLS.has(base)) kind = "windows";
    else {
      const resolved = resolveOnPath(name, envPath, context);
      if (resolved !== undefined) {
        if (insidePrefix(resolved, context)) kind = "msys";
        else if (/\.(exe|cmd|bat|com|ps1)$/iu.test(resolved)) kind = "windows";
      }
    }
  }
  if (classifyCache.size > 2000) classifyCache.clear();
  classifyCache.set(cacheKey, kind);
  return kind;
}

/** Per-tool argument rules; unknown Windows tools get the conservative default. */
export function toolRuleFor(name: string): ToolRule {
  const base = executableName(name);
  return RULES.get(base) ?? DEFAULT_RULE;
}

/** Convert one host:container volume value, converting only the host side. */
export function convertVolumeValue(value: string, context: PathContext): string {
  const separatorIndex = value.startsWith("/") ? value.indexOf(":") : value.indexOf(":", 2);
  if (separatorIndex === -1) return convertPathLikeValue(value, context);
  const host = value.slice(0, separatorIndex);
  const rest = value.slice(separatorIndex);
  return convertPathLikeValue(host, context) + rest;
}

/** Convert the value of a --flag=value or -Dkey=value argument. */
export function convertEqValue(value: string, context: PathContext): string {
  if (!isPosixPathArg(value, context)) return value;
  return toWindowsPath(value, context) ?? value;
}

/** Convert a semicolon path list (classpath-style flags). */
export function convertPathListValue(value: string, context: PathContext): string {
  return convertPathList(value, context);
}

/** Convert one path value only when it looks like a path; otherwise keep it. */
export function convertPathValue(value: string, context: PathContext): string {
  return convertPathLikeValue(value, context);
}

/** Whether a positional argument should be skipped by the tool's remote-target patterns. */
export function skipByPattern(ruleValue: ToolRule, value: string): boolean {
  if (isWindowsAbsolute(value)) return false;
  return ruleValue.skipArgPatterns.some((pattern) => pattern.test(value));
}
