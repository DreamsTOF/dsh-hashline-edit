/**
 * Pure preprocessing for the one regex-lookaround shape ripgrep cannot execute.
 *
 * ripgrep's Rust regex engine rejects lookaround, so a model's `prefix(?!suffix)` search would
 * come back as a regex error. For the narrow word-character shape this module recognizes, the
 * search is translated into a plain prefix search (a superset of the original matches) followed
 * by a line filter that keeps a line when at least one prefix occurrence is not directly followed
 * by any suffix. Every other pattern is left untouched for ripgrep to handle or reject.
 *
 * @module dsh-hashline-edit/rg/lookahead
 */
import type { RgInput } from "./command.js";

/** The parsed literal parts of a negative-lookahead pattern. */
export interface NegativeLookahead {
  /** Literal prefix to search for; only `[A-Za-z0-9_]` characters, so it is regex-safe. */
  readonly prefix: string;
  /** Literal suffixes that must NOT directly follow an occurrence of the prefix. */
  readonly suffixes: readonly string[];
}

/**
 * The one lookahead shape this seam translates: a word-character prefix followed by a negative
 * lookahead of one to sixteen word-character alternatives, with no other regex syntax.
 * WHY so narrow: the translation is only sound when every part is a literal word string; any
 * other lookaround, anchor, quantifier or backreference stays untouched for ripgrep to reject.
 */
const NEGATIVE_LOOKAHEAD =
  /^([A-Za-z0-9_]{1,128})\(\?!([A-Za-z0-9_]{1,64}(?:\|[A-Za-z0-9_]{1,64}){0,15})\)$/;

/** Parse `prefix(?!suffix1|suffix2…)`, or `undefined` for any other pattern. */
export function parseNegativeLookahead(pattern: string): NegativeLookahead | undefined {
  const match = NEGATIVE_LOOKAHEAD.exec(pattern);
  if (match === null) return undefined;
  const prefix = match[1];
  const alternatives = match[2];
  if (prefix === undefined || alternatives === undefined) return undefined;
  return { prefix, suffixes: alternatives.split("|") };
}

/** What a translated lookahead hands the rg call: the search pattern and the line filter. */
export interface LookaheadPlan {
  /** The pattern ripgrep runs: the literal prefix, a superset of the original matches. */
  readonly searchPattern: string;
  /** Whether one candidate line satisfies the original negative-lookahead pattern. */
  accepts(line: string): boolean;
}

/**
 * Translate the supported negative-lookahead pattern into a prefix search plus a line filter.
 * Returns `undefined` — leave the call untouched — for any other pattern and when the caller
 * asked for literal (`fixedStrings`) or whole-word (`wordMatch`) matching: those change what
 * an occurrence means, so the prefix search and the filter would not agree with rg's own.
 * Case folding follows ripgrep's own case mode: explicit `ignoreCase` wins; when it is omitted
 * (`undefined`), ripgrep's smart-case searches case-insensitively unless the pattern carries an
 * uppercase letter. Explicit `ignoreCase: false` stays case-sensitive. The prefix and every
 * suffix compare under that same folded or sensitive mode.
 */
export function planNegativeLookahead(
  input: Pick<RgInput, "pattern" | "ignoreCase" | "fixedStrings" | "wordMatch">,
): LookaheadPlan | undefined {
  if (input.fixedStrings === true || input.wordMatch === true) return undefined;
  const parsed = parseNegativeLookahead(input.pattern);
  if (parsed === undefined) return undefined;
  const fold =
    input.ignoreCase === true || (input.ignoreCase === undefined && !/[A-Z]/.test(input.pattern));
  const prefix = fold ? parsed.prefix.toLowerCase() : parsed.prefix;
  const suffixes = fold ? parsed.suffixes.map((suffix) => suffix.toLowerCase()) : parsed.suffixes;
  return {
    searchPattern: parsed.prefix,
    accepts(line: string): boolean {
      const haystack = fold ? line.toLowerCase() : line;
      for (let at = haystack.indexOf(prefix); at >= 0; at = haystack.indexOf(prefix, at + 1)) {
        if (!suffixes.some((suffix) => haystack.startsWith(suffix, at + prefix.length)))
          return true;
      }
      return false;
    },
  };
}

/**
 * Filter matches by a lookahead plan, keeping every surviving match object verbatim (path, line
 * number, line and any field a later seam attached). An `undefined` plan leaves the list intact.
 */
export function filterLookaheadMatches<T extends { readonly line: string }>(
  matches: readonly T[],
  plan: LookaheadPlan | undefined,
): T[] {
  if (plan === undefined) return [...matches];
  return matches.filter((match) => plan.accepts(match.line));
}
