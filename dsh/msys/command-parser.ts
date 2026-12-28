/**
 * Bash-lite command parser for the msys_bash command adapter.
 *
 * The parser is deliberately not a full bash interpreter: it recovers simple
 * commands, their words (with source spans and quote style), assignments,
 * redirections, heredoc bodies and nested command substitutions so the adapter
 * can rewrite only the arguments of Windows-native tools. Any syntax it cannot
 * prove safe fails open: the caller leaves the original command untouched.
 *
 * @module dsh-hashline-edit/msys/command-parser
 */

/** How one word was quoted in the source command. */
type QuoteStyle = "none" | "single" | "double" | "ansi-c" | "mixed";

/** One shell word with its source span and best-effort unquoted value. */
export interface ParsedWord {
  readonly raw: string;
  readonly value: string;
  readonly dynamic: boolean;
  readonly start: number;
  readonly end: number;
  readonly quote: QuoteStyle;
}

/** One NAME=value assignment prefix of a simple command. */
interface ParsedAssignment {
  readonly name: string;
  readonly value: ParsedWord;
  readonly start: number;
  readonly end: number;
}

/** One redirection operator with its optional target word. */
interface ParsedRedirect {
  readonly operator: string;
  readonly target?: ParsedWord;
}

/** One simple command: its words, leading assignments and redirections. */
export interface ParsedSimpleCommand {
  readonly words: readonly ParsedWord[];
  readonly assignments: readonly ParsedAssignment[];
  readonly redirects: readonly ParsedRedirect[];
  readonly start: number;
  readonly end: number;
}

/** The parse result for one command string. */
export interface ParsedCommand {
  readonly ok: boolean;
  readonly commands: readonly ParsedSimpleCommand[];
  readonly nested: readonly ParsedCommand[];
  readonly reason?: string;
}

const BACKTICK = String.fromCharCode(96);
const REDIRECT_OPERATORS = [
  "&>>",
  "<<<",
  "<<-",
  ">>",
  ">|",
  ">&",
  "<&",
  "<>",
  "<<",
  ">",
  "<",
  "&>",
];
const ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

function isHexDigits(value: string, length: number): boolean {
  if (value.length !== length) return false;
  for (const character of value) {
    if (!/^[0-9a-fA-F]$/u.test(character)) return false;
  }
  return true;
}

function isSpace(character: string | undefined): boolean {
  return character === " " || character === "\t";
}

function isNewline(character: string | undefined): boolean {
  return character === "\n" || character === "\r";
}

function isOperatorStart(character: string | undefined): boolean {
  return (
    character === "|" ||
    character === "&" ||
    character === ";" ||
    character === "<" ||
    character === ">" ||
    character === "(" ||
    character === ")" ||
    isNewline(character)
  );
}

function unescapeAnsiC(source: string): string {
  let value = "";
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    if (character !== "\\") {
      value += character;
      index += 1;
      continue;
    }
    const next = source[index + 1] ?? "";
    index += 2;
    switch (next) {
      case "n":
        value += "\n";
        break;
      case "r":
        value += "\r";
        break;
      case "t":
        value += "\t";
        break;
      case "a":
        value += "\u0007";
        break;
      case "b":
        value += "\b";
        break;
      case "f":
        value += "\f";
        break;
      case "v":
        value += "\v";
        break;
      case "\\":
        value += "\\";
        break;
      case "'":
        value += "'";
        break;
      case '"':
        value += '"';
        break;
      case "x": {
        const hex = source.slice(index, index + 2);
        if (isHexDigits(hex, 2)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 2;
        } else {
          value += "x";
        }
        break;
      }
      case "u": {
        const hex = source.slice(index, index + 4);
        if (isHexDigits(hex, 4)) {
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
        } else {
          value += "u";
        }
        break;
      }
      case "U": {
        const hex = source.slice(index, index + 8);
        if (isHexDigits(hex, 8)) {
          value += String.fromCodePoint(Number.parseInt(hex, 16));
          index += 8;
        } else {
          value += "U";
        }
        break;
      }
      default:
        value += next;
        break;
    }
  }
  return value;
}

/**
 * Best-effort value and dynamic flag for one raw word slice. Used for
 * assignment values where nested command substitution is only a dynamic marker.
 */
function parseSimpleWord(raw: string, start: number): ParsedWord {
  let value = "";
  let dynamic = false;
  let sawSingle = false;
  let sawDouble = false;
  let sawAnsi = false;
  let sawOther = false;
  let index = 0;
  while (index < raw.length) {
    const character = raw[index] ?? "";
    if (character === "'") {
      sawSingle = true;
      const close = raw.indexOf("'", index + 1);
      if (close === -1) {
        dynamic = true;
        value += raw.slice(index + 1);
        break;
      }
      value += raw.slice(index + 1, close);
      index = close + 1;
      continue;
    }
    if (character === '"') {
      sawDouble = true;
      index += 1;
      while (index < raw.length && raw[index] !== '"') {
        const inner = raw[index] ?? "";
        if (inner === "\\" && index + 1 < raw.length) {
          value += raw[index + 1] ?? "";
          index += 2;
          continue;
        }
        if (inner === "$" || inner === BACKTICK) dynamic = true;
        value += inner;
        index += 1;
      }
      if (raw[index] === '"') index += 1;
      continue;
    }
    if (character === "$" && raw[index + 1] === "'") {
      sawAnsi = true;
      const close = raw.indexOf("'", index + 2);
      if (close === -1) {
        dynamic = true;
        value += raw.slice(index + 2);
        break;
      }
      value += unescapeAnsiC(raw.slice(index + 2, close));
      index = close + 1;
      continue;
    }
    if (character === "$" || character === BACKTICK) {
      dynamic = true;
      value += character;
      index += 1;
      continue;
    }
    if (character === "\\" && index + 1 < raw.length) {
      sawOther = true;
      value += raw[index + 1] ?? "";
      index += 2;
      continue;
    }
    if (character === "'" || character === '"') sawOther = true;
    value += character;
    index += 1;
  }
  const quoteCount = Number(sawSingle) + Number(sawDouble) + Number(sawAnsi);
  const quote: QuoteStyle =
    quoteCount > 1 || (quoteCount === 1 && sawOther)
      ? "mixed"
      : sawSingle
        ? "single"
        : sawDouble
          ? "double"
          : sawAnsi
            ? "ansi-c"
            : "none";
  return { raw, value, dynamic, start, end: start + raw.length, quote };
}

class Parser {
  private readonly source: string;
  private readonly base: number;
  private index = 0;
  private readonly commands: ParsedSimpleCommand[] = [];
  private readonly nested: ParsedCommand[] = [];
  private words: ParsedWord[] = [];
  private assignments: ParsedAssignment[] = [];
  private redirects: ParsedRedirect[] = [];
  private commandStart = -1;
  private lastEnd = -1;
  private pendingHeredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  private failure: string | undefined;

  constructor(source: string, base: number) {
    this.source = source;
    this.base = base;
  }

  parse(): ParsedCommand {
    while (this.index < this.source.length && this.failure === undefined) {
      this.skipHorizontalSpace();
      if (this.index >= this.source.length) break;
      const character = this.source[this.index] ?? "";
      if (character === "#") {
        while (this.index < this.source.length && !isNewline(this.source[this.index]))
          this.index += 1;
        continue;
      }
      if (isNewline(character)) {
        this.consumeNewline();
        this.finishCommand();
        this.skipHeredocBodies();
        continue;
      }
      if (character === "(" || character === ")") {
        this.index += 1;
        this.finishCommand();
        continue;
      }
      if (character === "&" && this.source[this.index + 1] === ">") {
        this.readRedirect("");
        continue;
      }
      if (character === ";" || character === "&" || character === "|") {
        this.consumeSeparator();
        this.finishCommand();
        continue;
      }
      if ((character === "<" || character === ">") && this.source[this.index + 1] !== "(") {
        this.readRedirect("");
        continue;
      }
      if (/[0-9]/.test(character)) {
        const digitMatch = /^[0-9]+/.exec(this.source.slice(this.index))?.[0] ?? "";
        const after = this.source[this.index + digitMatch.length];
        if (after === "<" || after === ">") {
          this.readRedirect(digitMatch);
          continue;
        }
      }
      const word = this.readWord();
      if (word === undefined) continue;
      if (
        this.words.length === 0 &&
        this.assignments.length === 0 &&
        ASSIGNMENT_PREFIX.test(word.raw)
      ) {
        const equalIndex = word.raw.indexOf("=");
        const name = word.raw.slice(0, equalIndex);
        const valueRaw = word.raw.slice(equalIndex + 1);
        const value = parseSimpleWord(valueRaw, word.start + equalIndex + 1);
        this.assignments.push({ name, value, start: word.start, end: word.end });
        this.noteCommandStart(word.start);
        this.lastEnd = word.end;
        continue;
      }
      this.words.push(word);
      this.noteCommandStart(word.start);
      this.lastEnd = word.end;
    }
    if (this.failure === undefined && this.pendingHeredocs.length > 0) {
      this.skipHeredocBodies();
      if (this.pendingHeredocs.length > 0) this.failure = "unterminated heredoc";
    }
    this.finishCommand();
    return this.result();
  }

  private result(): ParsedCommand {
    const result: ParsedCommand = {
      ok: this.failure === undefined,
      commands: this.commands,
      nested: this.nested,
      ...(this.failure === undefined ? {} : { reason: this.failure }),
    };
    return result;
  }

  private noteCommandStart(position: number): void {
    if (this.commandStart === -1) this.commandStart = position;
  }

  private skipHorizontalSpace(): void {
    while (this.index < this.source.length) {
      const character = this.source[this.index] ?? "";
      if (isSpace(character)) {
        this.index += 1;
        continue;
      }
      if (character === "\\" && this.source[this.index + 1] === "\n") {
        this.index += 2;
        continue;
      }
      if (
        character === "\\" &&
        this.source[this.index + 1] === "\r" &&
        this.source[this.index + 2] === "\n"
      ) {
        this.index += 3;
        continue;
      }
      break;
    }
  }

  private consumeNewline(): void {
    const character = this.source[this.index] ?? "";
    this.index += character === "\r" && this.source[this.index + 1] === "\n" ? 2 : 1;
  }

  private consumeSeparator(): void {
    const two = this.source.slice(this.index, this.index + 2);
    if (two === "&&" || two === "||" || two === "|&" || two === ";;" || two === ";&") {
      this.index += 2;
      return;
    }
    this.index += 1;
  }

  private finishCommand(): void {
    if (this.words.length === 0 && this.assignments.length === 0 && this.redirects.length === 0) {
      this.commandStart = -1;
      this.lastEnd = -1;
      return;
    }
    const start =
      this.commandStart === -1
        ? (this.assignments[0]?.start ?? this.redirects[0]?.target?.start ?? 0)
        : this.commandStart;
    const end = this.lastEnd === -1 ? start : this.lastEnd;
    this.commands.push({
      words: this.words,
      assignments: this.assignments,
      redirects: this.redirects,
      start,
      end,
    });
    this.words = [];
    this.assignments = [];
    this.redirects = [];
    this.commandStart = -1;
    this.lastEnd = -1;
  }

  private readRedirect(fdPrefix: string): void {
    this.noteCommandStart(this.index);
    const start = this.index;
    this.index += fdPrefix.length;
    let operator = "";
    for (const candidate of REDIRECT_OPERATORS) {
      if (this.source.startsWith(candidate, this.index)) {
        operator = candidate;
        break;
      }
    }
    if (operator === "") {
      this.failure = "unknown redirection operator";
      this.index += 1;
      return;
    }
    this.index += operator.length;
    const fullOperator = fdPrefix + operator;
    if (operator === "<<" || operator === "<<-") {
      this.skipHorizontalSpace();
      const delimiterWord = this.readWord();
      if (delimiterWord === undefined) {
        this.failure = "missing heredoc delimiter";
        return;
      }
      this.pendingHeredocs.push({ delimiter: delimiterWord.value, stripTabs: operator === "<<-" });
      this.redirects.push({ operator: fullOperator, target: delimiterWord });
      this.lastEnd = delimiterWord.end;
      return;
    }
    if (operator === ">&" || operator === "<&") {
      const next = this.source[this.index] ?? "";
      if (next === "-" || /[0-9]/.test(next)) {
        while (this.index < this.source.length && /[0-9-]/.test(this.source[this.index] ?? ""))
          this.index += 1;
        this.redirects.push({
          operator:
            fullOperator + this.source.slice(start + fdPrefix.length + operator.length, this.index),
        });
        this.lastEnd = this.base + this.index;
        return;
      }
    }
    this.skipHorizontalSpace();
    const target = this.readWord();
    if (target === undefined) {
      this.failure = "missing redirection target";
      return;
    }
    this.redirects.push({ operator: fullOperator, target });
    this.lastEnd = target.end;
  }

  private skipHeredocBodies(): void {
    while (this.pendingHeredocs.length > 0 && this.index < this.source.length) {
      const pending = this.pendingHeredocs.shift();
      if (pending === undefined) break;
      let found = false;
      while (this.index < this.source.length) {
        let lineEnd = this.source.indexOf("\n", this.index);
        if (lineEnd === -1) lineEnd = this.source.length;
        const rawLine = this.source.slice(this.index, lineEnd);
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        this.index = lineEnd < this.source.length ? lineEnd + 1 : lineEnd;
        const comparable = pending.stripTabs ? line.replace(/^\t+/, "") : line;
        if (comparable === pending.delimiter) {
          found = true;
          break;
        }
      }
      if (!found) {
        this.failure = "unterminated heredoc";
        return;
      }
    }
  }

  private readWord(): ParsedWord | undefined {
    const startIndex = this.index;
    const startAbsolute = this.base + startIndex;
    let value = "";
    let dynamic = false;
    let sawSingle = false;
    let sawDouble = false;
    let sawAnsi = false;
    let sawOther = false;
    let consumed = false;
    while (this.index < this.source.length) {
      const character = this.source[this.index] ?? "";
      if ((character === "<" || character === ">") && this.source[this.index + 1] === "(") {
        dynamic = true;
        consumed = true;
        this.index += 2;
        this.readCommandSubstitution(true);
        continue;
      }
      if (isSpace(character) || isOperatorStart(character)) break;
      if (character === "\\") {
        const next = this.source[this.index + 1];
        if (next === "\n") {
          this.index += 2;
          consumed = true;
          continue;
        }
        if (next === "\r" && this.source[this.index + 2] === "\n") {
          this.index += 3;
          consumed = true;
          continue;
        }
        sawOther = true;
        consumed = true;
        if (next === undefined) {
          value += "\\";
          this.index += 1;
          continue;
        }
        value += next;
        this.index += 2;
        continue;
      }
      if (character === "'") {
        sawSingle = true;
        consumed = true;
        const close = this.source.indexOf("'", this.index + 1);
        if (close === -1) {
          this.failure = "unterminated single quote";
          this.index = this.source.length;
          break;
        }
        value += this.source.slice(this.index + 1, close);
        this.index = close + 1;
        continue;
      }
      if (character === '"') {
        sawDouble = true;
        consumed = true;
        this.index += 1;
        let closed = false;
        while (this.index < this.source.length) {
          const inner = this.source[this.index] ?? "";
          if (inner === '"') {
            this.index += 1;
            closed = true;
            break;
          }
          if (inner === "\\" && this.index + 1 < this.source.length) {
            const escaped = this.source[this.index + 1] ?? "";
            if (escaped === "\n") {
              this.index += 2;
              continue;
            }
            if (escaped === "\r" && this.source[this.index + 2] === "\n") {
              this.index += 3;
              continue;
            }
            if (escaped === '"' || escaped === "\\" || escaped === "$" || escaped === BACKTICK) {
              value += escaped;
              this.index += 2;
              continue;
            }
            value += escaped;
            this.index += 2;
            continue;
          }
          if (inner === "$" || inner === BACKTICK) {
            dynamic = true;
            if (inner === "$" && this.source[this.index + 1] === "(") {
              this.index += 2;
              this.readCommandSubstitution(false);
              continue;
            }
            if (inner === BACKTICK) {
              this.readBacktickSubstitution();
              continue;
            }
            value += inner;
            this.index += 1;
            continue;
          }
          value += inner;
          this.index += 1;
        }
        if (!closed) {
          this.failure = "unterminated double quote";
          break;
        }
        continue;
      }
      if (character === "$" && this.source[this.index + 1] === "'") {
        sawAnsi = true;
        consumed = true;
        const close = this.source.indexOf("'", this.index + 2);
        if (close === -1) {
          this.failure = "unterminated ANSI-C quote";
          this.index = this.source.length;
          break;
        }
        value += unescapeAnsiC(this.source.slice(this.index + 2, close));
        this.index = close + 1;
        continue;
      }
      if (character === "$" && this.source[this.index + 1] === "(") {
        dynamic = true;
        consumed = true;
        this.index += 2;
        this.readCommandSubstitution(false);
        continue;
      }
      if ((character === "<" || character === ">") && this.source[this.index + 1] === "(") {
        dynamic = true;
        consumed = true;
        this.index += 2;
        this.readCommandSubstitution(true);
        continue;
      }
      if (character === BACKTICK) {
        dynamic = true;
        consumed = true;
        this.readBacktickSubstitution();
        continue;
      }
      if (character === "$") {
        dynamic = true;
        consumed = true;
        this.index += 1;
        const rest = this.source.slice(this.index);
        if (rest.startsWith("{")) {
          const close = this.source.indexOf("}", this.index);
          this.index = close === -1 ? this.source.length : close + 1;
          value += "$";
          continue;
        }
        const name = VARIABLE_NAME.exec(rest)?.[0] ?? "";
        if (name !== "") {
          this.index += name.length;
          value += "$";
          continue;
        }
        if (/[0-9@*#?$!-]/.test(this.source[this.index] ?? "")) {
          this.index += 1;
          value += "$";
          continue;
        }
        value += "$";
        continue;
      }
      consumed = true;
      value += character;
      this.index += 1;
    }
    if (!consumed && this.index === startIndex) return undefined;
    const raw = this.source.slice(startIndex, this.index);
    const quoteCount = Number(sawSingle) + Number(sawDouble) + Number(sawAnsi);
    const quote: QuoteStyle =
      quoteCount > 1 || (quoteCount === 1 && sawOther)
        ? "mixed"
        : sawSingle
          ? "single"
          : sawDouble
            ? "double"
            : sawAnsi
              ? "ansi-c"
              : "none";
    return {
      raw,
      value,
      dynamic,
      start: startAbsolute,
      end: startAbsolute + raw.length,
      quote,
    };
  }

  private readCommandSubstitution(_processSubstitution: boolean): void {
    const innerStart = this.index;
    let depth = 1;
    while (this.index < this.source.length && depth > 0) {
      const character = this.source[this.index] ?? "";
      if (character === "'") {
        const close = this.source.indexOf("'", this.index + 1);
        if (close === -1) {
          this.failure = "unterminated single quote in substitution";
          this.index = this.source.length;
          return;
        }
        this.index = close + 1;
        continue;
      }
      if (character === '"') {
        this.index += 1;
        while (this.index < this.source.length && this.source[this.index] !== '"') {
          if (this.source[this.index] === "\\" && this.index + 1 < this.source.length) {
            this.index += 2;
            continue;
          }
          this.index += 1;
        }
        if (this.index < this.source.length) this.index += 1;
        continue;
      }
      if (character === "\\" && this.index + 1 < this.source.length) {
        this.index += 2;
        continue;
      }
      if (character === "(") {
        depth += 1;
        this.index += 1;
        continue;
      }
      if (character === ")") {
        depth -= 1;
        if (depth === 0) {
          const innerEnd = this.index;
          const inner = this.source.slice(innerStart, innerEnd);
          this.nested.push(parseShellCommand(inner, this.base + innerStart));
          this.index += 1;
          return;
        }
        this.index += 1;
        continue;
      }
      this.index += 1;
    }
    this.failure = "unterminated command substitution";
  }

  private readBacktickSubstitution(): void {
    const innerStart = this.index + 1;
    let index = innerStart;
    while (index < this.source.length) {
      const character = this.source[index] ?? "";
      if (character === "\\" && index + 1 < this.source.length) {
        index += 2;
        continue;
      }
      if (character === BACKTICK) {
        const inner = this.source.slice(innerStart, index);
        this.nested.push(parseShellCommand(inner, this.base + innerStart));
        this.index = index + 1;
        return;
      }
      index += 1;
    }
    this.failure = "unterminated backtick substitution";
    this.index = this.source.length;
  }
}

/**
 * Parse one bash command string. Word offsets are absolute when the caller
 * passes the base offset of a nested slice; syntax errors return ok=false with
 * no edits attempted by the caller.
 */
export function parseShellCommand(command: string, base = 0): ParsedCommand {
  return new Parser(command, base).parse();
}
