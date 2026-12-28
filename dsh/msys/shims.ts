/**
 * Materialises the MSYS2 shim directory that fills the commands the vendored
 * MSYS2 payload does not ship: python3, unzip, diff, cmp, xxd and make.
 *
 * The directory is keyed by SHIM_SET_VERSION so a materialised set is immutable:
 * bump the version whenever any generated script changes, and callers prepend
 * the returned directory to the child PATH. A marker file written last keeps
 * materialisation idempotent and crash-recoverable.
 *
 * @module dsh-hashline-edit/msys/shims
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Version of the generated shim set; the directory name is v<version>. */
export const SHIM_SET_VERSION: number = 1;

/** Inputs for ensureShimDir. */
export interface ShimOptions {
  /** DSH home directory that owns the generated shim cache. */
  readonly dshHome: string;
  /** MSYS2 root prefix; callers pass the same prefix they use for the payload. */
  readonly prefix: string;
}

interface ShimFile {
  readonly name: string;
  readonly content: string;
  readonly executable: boolean;
}

const PYTHON3_SCRIPT = `#!/bin/sh
exec python "$@"
`;

const PYTHON3_CMD = "@echo off\r\npython %*\r\n";

const UNZIP_SCRIPT = `#!/bin/sh
mode=extract
outdir=
endopts=0
remaining=$#
while [ "$remaining" -gt 0 ]; do
  arg=$1
  shift
  remaining=$((remaining - 1))
  if [ "$endopts" -eq 1 ]; then
    set -- "$@" "$arg"
    continue
  fi
  case "$arg" in
    --)
      endopts=1
      ;;
    -?*)
      cluster=\${arg#-}
      while [ -n "$cluster" ]; do
        ch=\${cluster%"\${cluster#?}"}
        cluster=\${cluster#?}
        case "$ch" in
          o|q|j)
            ;;
          l)
            mode=list
            ;;
          p)
            mode=stdout
            ;;
          d)
            if [ -n "$cluster" ]; then
              outdir=$cluster
              cluster=
            elif [ "$remaining" -gt 0 ]; then
              outdir=$1
              shift
              remaining=$((remaining - 1))
            else
              echo "unzip: option -d requires a directory" >&2
              exit 2
            fi
            ;;
          *)
            echo "unzip: unsupported option -$ch" >&2
            exit 2
            ;;
        esac
      done
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
done
if [ "$#" -lt 1 ]; then
  echo "unzip: usage: unzip [-o] [-q] [-l] [-p] [-j] [-d DIR] zipfile [member ...]" >&2
  exit 2
fi
zip=$1
shift
if [ "$mode" = list ]; then
  if [ "$#" -gt 0 ]; then
    exec bsdtar -tf "$zip" -- "$@"
  fi
  exec bsdtar -tf "$zip"
fi
if [ "$mode" = stdout ]; then
  if [ "$#" -gt 0 ]; then
    exec bsdtar -xOf "$zip" -- "$@"
  fi
  exec bsdtar -xOf "$zip"
fi
if [ -n "$outdir" ]; then
  mkdir -p "$outdir" || {
    echo "unzip: cannot create directory: $outdir" >&2
    exit 2
  }
  if [ "$#" -gt 0 ]; then
    exec bsdtar -xf "$zip" -C "$outdir" -- "$@"
  fi
  exec bsdtar -xf "$zip" -C "$outdir"
fi
if [ "$#" -gt 0 ]; then
  exec bsdtar -xf "$zip" -- "$@"
fi
exec bsdtar -xf "$zip"
`;

const DIFF_SCRIPT = `#!/bin/sh
opts=
endopts=0
remaining=$#
while [ "$remaining" -gt 0 ]; do
  arg=$1
  shift
  remaining=$((remaining - 1))
  if [ "$endopts" -eq 1 ]; then
    set -- "$@" "$arg"
    continue
  fi
  case "$arg" in
    --)
      endopts=1
      ;;
    --brief)
      opts="$opts --quiet"
      ;;
    --*)
      echo "diff: unsupported option $arg" >&2
      exit 2
      ;;
    -?*)
      cluster=\${arg#-}
      while [ -n "$cluster" ]; do
        ch=\${cluster%"\${cluster#?}"}
        cluster=\${cluster#?}
        case "$ch" in
          q)
            opts="$opts --quiet"
            ;;
          u)
            opts="$opts -u"
            ;;
          w)
            opts="$opts --ignore-all-space"
            ;;
          b)
            opts="$opts --ignore-space-change"
            ;;
          B)
            opts="$opts --ignore-blank-lines"
            ;;
          r|N|a)
            ;;
          *)
            echo "diff: unsupported option -$ch" >&2
            exit 2
            ;;
        esac
      done
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
done
if [ "$#" -ne 2 ]; then
  echo "diff: usage: diff [-q] [-u] [-w] [-b] [-B] [-r] [-N] [-a] file1 file2" >&2
  exit 2
fi
remaining=$#
while [ "$remaining" -gt 0 ]; do
  arg=$1
  shift
  remaining=$((remaining - 1))
  case "$arg" in
    /*)
      converted=$(cygpath -w "$arg") || {
        echo "diff: cannot convert path: $arg" >&2
        exit 2
      }
      set -- "$@" "$converted"
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
done
exec git diff --no-index $opts -- "$@"
`;

const BACKSLASH = String.fromCharCode(92);
const BACKTICK = String.fromCharCode(96);
const SHELL_SPECIAL = /["$]/g;

/** Quote one argument for a POSIX shell double-quoted string, using forward slashes. */
function shellDoubleQuote(value: string): string {
  const normalized = value.split(BACKSLASH).join("/");
  const quoted = normalized
    .replace(SHELL_SPECIAL, (char) => BACKSLASH + char)
    .split(BACKTICK)
    .join(BACKSLASH + BACKTICK);
  return '"' + quoted + '"';
}

function buildCmpScript(dir: string): string {
  const runner = shellDoubleQuote(join(dir, "cmp-shim.mjs"));
  return `#!/bin/sh
opts=
endopts=0
remaining=$#
while [ "$remaining" -gt 0 ]; do
  arg=$1
  shift
  remaining=$((remaining - 1))
  if [ "$endopts" -eq 1 ]; then
    case "$arg" in
      /*)
        converted=$(cygpath -w "$arg") || {
          echo "cmp: cannot convert path: $arg" >&2
          exit 2
        }
        set -- "$@" "$converted"
        ;;
      *)
        set -- "$@" "$arg"
        ;;
    esac
    continue
  fi
  case "$arg" in
    --)
      endopts=1
      ;;
    -?*)
      cluster=\${arg#-}
      while [ -n "$cluster" ]; do
        ch=\${cluster%"\${cluster#?}"}
        cluster=\${cluster#?}
        case "$ch" in
          s|l)
            opts="$opts -$ch"
            ;;
          n)
            if [ -n "$cluster" ]; then
              value=$cluster
              cluster=
            elif [ "$remaining" -gt 0 ]; then
              value=$1
              shift
              remaining=$((remaining - 1))
            else
              echo "cmp: option -n requires a byte count" >&2
              exit 2
            fi
            case "$value" in
              ''|*[!0-9]*)
                echo "cmp: invalid byte count for -n: $value" >&2
                exit 2
                ;;
            esac
            opts="$opts -n $value"
            ;;
          *)
            echo "cmp: unsupported option -$ch" >&2
            exit 2
            ;;
        esac
      done
      ;;
    *)
      case "$arg" in
        /*)
          converted=$(cygpath -w "$arg") || {
            echo "cmp: cannot convert path: $arg" >&2
            exit 2
          }
          set -- "$@" "$converted"
          ;;
        *)
          set -- "$@" "$arg"
          ;;
      esac
      ;;
  esac
done
exec node ${runner} $opts -- "$@"
`;
}

const XXD_SCRIPT = `#!/bin/sh
plain=0
limit=
skip=
endopts=0
remaining=$#
while [ "$remaining" -gt 0 ]; do
  arg=$1
  shift
  remaining=$((remaining - 1))
  if [ "$endopts" -eq 1 ]; then
    set -- "$@" "$arg"
    continue
  fi
  case "$arg" in
    --)
      endopts=1
      ;;
    -?*)
      cluster=\${arg#-}
      while [ -n "$cluster" ]; do
        ch=\${cluster%"\${cluster#?}"}
        cluster=\${cluster#?}
        case "$ch" in
          p)
            plain=1
            ;;
          r)
            echo "xxd: unsupported option -r" >&2
            exit 2
            ;;
          l)
            if [ -n "$cluster" ]; then
              limit=$cluster
              cluster=
            elif [ "$remaining" -gt 0 ]; then
              limit=$1
              shift
              remaining=$((remaining - 1))
            else
              echo "xxd: option -l requires an argument" >&2
              exit 2
            fi
            ;;
          s)
            if [ -n "$cluster" ]; then
              skip=$cluster
              cluster=
            elif [ "$remaining" -gt 0 ]; then
              skip=$1
              shift
              remaining=$((remaining - 1))
            else
              echo "xxd: option -s requires an argument" >&2
              exit 2
            fi
            ;;
          *)
            echo "xxd: unsupported option -$ch" >&2
            exit 2
            ;;
        esac
      done
      ;;
    *)
      set -- "$@" "$arg"
      ;;
  esac
done
if [ "$#" -gt 1 ]; then
  echo "xxd: too many files" >&2
  exit 2
fi
file=
if [ "$#" -eq 1 ]; then
  file=$1
fi
if [ "$plain" -eq 1 ]; then
  set -- -An -tx1 -v
else
  set -- -Ax -tx1z -v
fi
if [ -n "$limit" ]; then
  set -- "$@" -N "$limit"
fi
if [ -n "$skip" ]; then
  set -- "$@" -j "$skip"
fi
if [ -n "$file" ]; then
  set -- "$@" "$file"
fi
if [ "$plain" -eq 1 ]; then
  if (set -o pipefail) 2>/dev/null; then
    set -o pipefail
  fi
  od "$@" | tr -d ' \\n'
  exit $?
fi
exec od "$@"
`;

const MAKE_SCRIPT = `#!/bin/sh
if command -v mingw32-make >/dev/null 2>&1; then
  exec mingw32-make "$@"
fi
echo "make: not installed in the MSYS2 payload; use the project build tool (npm/pnpm/cargo/go/mvn) or install make" >&2
exit 127
`;

const CMP_SHIM_MJS = `#!/usr/bin/env node
import { closeSync, openSync, readSync } from "node:fs";

const CHUNK_SIZE = 64 * 1024;
const USAGE = "usage: cmp [-s] [-l] [-n N] file1 file2";

function fail(message) {
  console.error("cmp: " + message);
  process.exit(2);
}

function isDigits(value) {
  if (value.length === 0) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function octal(byte) {
  return byte.toString(8).padStart(3, "0");
}

function readChunk(fd, buffer, length) {
  let total = 0;
  while (total < length) {
    const count = readSync(fd, buffer, total, length - total, null);
    if (count === 0) break;
    total += count;
  }
  return total;
}

function openFile(path) {
  try {
    return openSync(path, "r");
  } catch (error) {
    fail("cannot open " + path + ": " + (error && error.message ? error.message : String(error)));
  }
}

function compare(fd1, fd2, files, silent, list, limit) {
  const buffer1 = Buffer.allocUnsafe(CHUNK_SIZE);
  const buffer2 = Buffer.allocUnsafe(CHUNK_SIZE);
  let position = 0;
  let foundDifference = false;
  while (true) {
    if (limit !== null && position >= limit) break;
    let want = CHUNK_SIZE;
    if (limit !== null && limit - position < want) want = limit - position;
    const read1 = readChunk(fd1, buffer1, want);
    const read2 = readChunk(fd2, buffer2, want);
    const common = Math.min(read1, read2);
    if (common > 0 && buffer1.subarray(0, common).compare(buffer2.subarray(0, common)) !== 0) {
      for (let offset = 0; offset < common; offset++) {
        const byte1 = buffer1[offset];
        const byte2 = buffer2[offset];
        if (byte1 === byte2) continue;
        foundDifference = true;
        if (silent) return 1;
        const byteNumber = position + offset + 1;
        if (list) {
          console.log(byteNumber + " " + octal(byte1) + " " + octal(byte2));
          continue;
        }
        console.log(
          files[0] + " " + files[1] + " differ: byte " + byteNumber + ", " + octal(byte1) + " " + octal(byte2),
        );
        return 1;
      }
    }
    if (read1 !== read2) {
      foundDifference = true;
      if (silent) return 1;
      const shorter = read1 < read2 ? files[0] : files[1];
      const length = position + common;
      console.error("cmp: EOF on " + shorter + (length === 0 ? " which is empty" : " after byte " + length));
      return 1;
    }
    if (read1 === 0) break;
    position += read1;
    if (read1 < want) break;
  }
  return foundDifference ? 1 : 0;
}

let silent = false;
let list = false;
let limit = null;
let endOpts = false;
const files = [];
const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index++) {
  const arg = argv[index];
  if (endOpts || arg === "-" || !arg.startsWith("-")) {
    files.push(arg);
    continue;
  }
  if (arg === "--") {
    endOpts = true;
    continue;
  }
  if (arg.startsWith("--")) fail("unsupported option " + arg);
  let pos = 1;
  while (pos < arg.length) {
    const ch = arg[pos];
    pos++;
    if (ch === "s") {
      silent = true;
      continue;
    }
    if (ch === "l") {
      list = true;
      continue;
    }
    if (ch === "n") {
      let value = "";
      if (pos < arg.length) {
        value = arg.slice(pos);
        pos = arg.length;
      } else if (index + 1 < argv.length) {
        index++;
        value = argv[index];
      } else {
        fail("option -n requires a byte count");
      }
      if (!isDigits(value)) fail("invalid byte count for -n: " + value);
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) fail("byte count out of range: " + value);
      limit = parsed;
      continue;
    }
    fail("unsupported option -" + ch);
  }
}

if (files.length !== 2) fail(USAGE);
if (silent) list = false;

const fd1 = openFile(files[0]);
const fd2 = openFile(files[1]);
let exitCode = 2;
try {
  exitCode = compare(fd1, fd2, files, silent, list, limit);
} catch (error) {
  console.error("cmp: read failed: " + (error && error.message ? error.message : String(error)));
  exitCode = 2;
} finally {
  try {
    closeSync(fd1);
  } catch {
    // WHY: the descriptor is already unusable; closing is best-effort cleanup.
  }
  try {
    closeSync(fd2);
  } catch {
    // WHY: the descriptor is already unusable; closing is best-effort cleanup.
  }
}
process.exit(exitCode);
`;

function buildShimFiles(dir: string): readonly ShimFile[] {
  return [
    { name: "python3", content: PYTHON3_SCRIPT, executable: true },
    { name: "python3.cmd", content: PYTHON3_CMD, executable: false },
    { name: "unzip", content: UNZIP_SCRIPT, executable: true },
    { name: "diff", content: DIFF_SCRIPT, executable: true },
    { name: "cmp", content: buildCmpScript(dir), executable: true },
    { name: "cmp-shim.mjs", content: CMP_SHIM_MJS, executable: true },
    { name: "xxd", content: XXD_SCRIPT, executable: true },
    { name: "make", content: MAKE_SCRIPT, executable: true },
  ];
}

function writeAtomic(file: string, content: string): void {
  const temp = join(
    dirname(file),
    "." + basename(file) + "." + process.pid + "." + Math.random().toString(36).slice(2) + ".tmp",
  );
  try {
    writeFileSync(temp, content, "utf8");
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // WHY: best-effort cleanup; the write or rename failure is the error that matters.
    }
    throw error;
  }
}

function chmodBestEffort(file: string): void {
  try {
    chmodSync(file, 0o755);
  } catch {
    // WHY: MSYS runs shebang scripts without the NTFS execute bit; chmod is advisory.
  }
}

function materialise(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  for (const file of buildShimFiles(dir)) {
    const target = join(dir, file.name);
    writeAtomic(target, file.content);
    if (file.executable) chmodBestEffort(target);
  }
  writeAtomic(join(dir, ".shim-version"), version);
}

/**
 * Ensure the versioned shim directory exists and return its path.
 *
 * Returns undefined when dshHome is not a non-empty string, or when the shim
 * directory cannot be materialised; shims are an optimisation and must never
 * break the shell invocation that requested them.
 */
export function ensureShimDir(options: ShimOptions): string | undefined {
  const home: unknown = options?.dshHome;
  if (typeof home !== "string" || home.trim() === "") return undefined;
  const dir = join(home, "dsh-compact-batching", "msys-shims", `v${SHIM_SET_VERSION}`);
  const marker = join(dir, ".shim-version");
  const version = String(SHIM_SET_VERSION);
  try {
    if (readFileSync(marker, "utf8") === version) return dir;
  } catch {
    // WHY: a missing or unreadable marker means the shim set must be materialised.
  }
  try {
    materialise(dir, version);
  } catch {
    // WHY: shims are an optimisation; an unwritable cache must not break msys_bash.
    return undefined;
  }
  return dir;
}
