import { describe, expect, it } from "vitest";
import { parseShellCommand } from "../../dsh/msys/command-parser.js";

const BT = String.fromCharCode(96);

function slice(command: string, start: number, end: number): string {
  return command.slice(start, end);
}

describe("parseShellCommand", () => {
  it("parses words with exact spans and values", () => {
    const command = "node /d/foo.js --flag=value";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    expect(parsed.commands).toHaveLength(1);
    const words = parsed.commands[0]?.words ?? [];
    expect(words.map((word) => word.value)).toEqual(["node", "/d/foo.js", "--flag=value"]);
    expect(words.map((word) => slice(command, word.start, word.end))).toEqual(
      words.map((word) => word.raw),
    );
    expect(words[1]?.quote).toBe("none");
  });

  it("parses single, double and ANSI-C quotes", () => {
    const command = "echo 'a b' \"c d\" $'e\\nf'";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    const words = parsed.commands[0]?.words ?? [];
    expect(words.map((word) => word.value)).toEqual(["echo", "a b", "c d", "e\nf"]);
    expect(words.map((word) => word.quote)).toEqual(["none", "single", "double", "ansi-c"]);
  });

  it("handles escapes and line continuations", () => {
    const command = "node /d/a\\ b.js \\\n/d/next.js";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    const words = parsed.commands[0]?.words ?? [];
    expect(words.map((word) => word.value)).toEqual(["node", "/d/a b.js", "/d/next.js"]);
    expect(words[1]?.quote).toBe("none");
  });

  it("extracts leading assignments with their value spans", () => {
    const command = "FOO=/d/bar node /d/a.js";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    const simple = parsed.commands[0];
    expect(simple?.assignments.map((item) => [item.name, item.value.value])).toEqual([
      ["FOO", "/d/bar"],
    ]);
    expect(simple?.words.map((word) => word.value)).toEqual(["node", "/d/a.js"]);
    const assignment = simple?.assignments[0];
    expect(
      assignment === undefined ? "" : slice(command, assignment.value.start, assignment.value.end),
    ).toBe("/d/bar");
  });

  it("splits pipelines, &&, ||, ; and newlines into simple commands", () => {
    const command = "a | b && c || d ; e\nf";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    expect(parsed.commands.map((item) => item.words.map((word) => word.value))).toEqual([
      ["a"],
      ["b"],
      ["c"],
      ["d"],
      ["e"],
      ["f"],
    ]);
  });

  it("parses redirections without treating targets as words", () => {
    const command = "node /d/a.js > /d/out.txt 2>&1 < /d/in.txt";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    const simple = parsed.commands[0];
    expect(simple?.words.map((word) => word.value)).toEqual(["node", "/d/a.js"]);
    expect(simple?.redirects.map((item) => [item.operator, item.target?.value])).toEqual([
      [">", "/d/out.txt"],
      ["2>&1", undefined],
      ["<", "/d/in.txt"],
    ]);
  });

  it("handles &> redirects", () => {
    const parsed = parseShellCommand("node /d/a.js &> /d/log.txt");
    expect(parsed.ok).toBe(true);
    const simple = parsed.commands[0];
    expect(simple?.words.map((word) => word.value)).toEqual(["node", "/d/a.js"]);
    expect(simple?.redirects.map((item) => [item.operator, item.target?.value])).toEqual([
      ["&>", "/d/log.txt"],
    ]);
  });

  it("skips heredoc bodies and keeps parsing after the delimiter", () => {
    const command = "cat <<'EOF' > /d/out.txt\nline /d/inside\nEOF\necho /d/after";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    expect(parsed.commands.map((item) => item.words.map((word) => word.value))).toEqual([
      ["cat"],
      ["echo", "/d/after"],
    ]);
    expect(
      parsed.commands[0]?.redirects.map((item) => [item.operator, item.target?.value]),
    ).toEqual([
      ["<<", "EOF"],
      [">", "/d/out.txt"],
    ]);
  });

  it("parses command substitutions and marks the outer word dynamic", () => {
    const command = "echo $(node /d/a.js) /d/other";
    const parsed = parseShellCommand(command);
    expect(parsed.ok).toBe(true);
    const words = parsed.commands[0]?.words ?? [];
    expect(words.map((word) => word.value)).toEqual(["echo", "", "/d/other"]);
    expect(words[1]?.dynamic).toBe(true);
    const nestedWords = parsed.nested[0]?.commands[0]?.words ?? [];
    expect(nestedWords.map((word) => word.value)).toEqual(["node", "/d/a.js"]);
    const inner = nestedWords[1];
    expect(inner === undefined ? "" : slice(command, inner.start, inner.end)).toBe("/d/a.js");
  });

  it("parses backtick substitutions and process substitutions", () => {
    const backtickCommand = "echo " + BT + "node /d/a.js" + BT;
    const backtick = parseShellCommand(backtickCommand);
    expect(backtick.ok).toBe(true);
    expect(backtick.nested[0]?.commands[0]?.words.map((word) => word.value)).toEqual([
      "node",
      "/d/a.js",
    ]);

    const processCommand = "diff <(node /d/a.js) <(node /d/b.js)";
    const process = parseShellCommand(processCommand);
    expect(process.ok).toBe(true);
    expect(process.nested).toHaveLength(2);
    expect(process.nested.map((item) => item.commands[0]?.words.map((word) => word.value))).toEqual(
      [
        ["node", "/d/a.js"],
        ["node", "/d/b.js"],
      ],
    );
  });

  it("marks variable expansions dynamic", () => {
    const parsed = parseShellCommand("node $DIR/a.js ${OTHER}/b.js");
    expect(parsed.ok).toBe(true);
    const words = parsed.commands[0]?.words ?? [];
    expect(words[1]?.dynamic).toBe(true);
    expect(words[2]?.dynamic).toBe(true);
  });

  it("treats # at a word start as a comment", () => {
    const parsed = parseShellCommand("echo hi # /d/not-a-word\nnode /d/a.js");
    expect(parsed.ok).toBe(true);
    expect(parsed.commands.map((item) => item.words.map((word) => word.value))).toEqual([
      ["echo", "hi"],
      ["node", "/d/a.js"],
    ]);
  });

  it("fails open on unterminated quotes, substitutions and heredocs", () => {
    expect(parseShellCommand("node '/d/a.js").ok).toBe(false);
    expect(parseShellCommand('node "/d/a.js').ok).toBe(false);
    expect(parseShellCommand("echo $(node /d/a.js").ok).toBe(false);
    expect(parseShellCommand("cat <<EOF\nbody").ok).toBe(false);
  });

  it("applies a base offset for nested slices", () => {
    const parsed = parseShellCommand("node /d/a.js", 100);
    const word = parsed.commands[0]?.words[1];
    expect(word?.start).toBe(105);
    expect(word?.end).toBe(112);
  });
});
