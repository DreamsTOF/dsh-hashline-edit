/**
 * The folded read's grammar side: which of a parsed file's nodes are its items, and how deeply each
 * one nests.
 *
 * WHY the walk lives here and not in the read path: the answer is a property of the language's
 * grammar and its decoration tables, exactly like the enclosing-scope seam beside it, so another
 * grammar gains a skeleton by adding a kind table — never by teaching `read` a second tree walk.
 *
 * The walk reuses the enclosing-scope rules: only a node type the language's table owns is an item,
 * and the file root is never one (it is the whole file, not a member of it).
 *
 * @module dsh-hashline-edit/read-expansion/fold-skeleton
 */
import type { SyntaxNodeLike } from "./ast-span.js";
import type { ScopeDecorator } from "./scope-decoration.js";
import type { SkeletonItem } from "./span-expansion.js";
import type { SpanKindTable } from "./span-kind.js";

/**
 * Collect one parsed file's items in file order, each with its nesting level.
 *
 * A node is an item when the language's kind table owns its grammar type; the decorator then widens
 * that node to the declaration's wrappers and leading documentation, so an item's span is the same
 * span an enclosing-scope read would serve. Every other node is walked through unchanged, which is
 * how a declaration wrapped in `export_statement` or reached through a `variable_declarator` is
 * still found at the top level of its file.
 *
 * @param root - the parsed file's root node.
 * @param kinds - the language's grammar-type to note-kind table.
 * @param decorate - the language's scope decorator (wrapper ascent plus leading decoration).
 * @returns every item, in file order, at its 1-based nesting depth.
 */
export function collectSkeletonItems(
  root: SyntaxNodeLike,
  kinds: SpanKindTable,
  decorate: ScopeDecorator,
): SkeletonItem[] {
  const items: SkeletonItem[] = [];

  const visit = (node: SyntaxNodeLike, depth: number): void => {
    for (const child of node.namedChildren) {
      if (!Object.hasOwn(kinds, child.type)) {
        visit(child, depth);
        continue;
      }
      const decorated = decorate(child);
      items.push({ startLine: decorated.startLine, endLine: decorated.endLine, depth });
      // WHY: an item's own subtree is one level deeper, so members are only revealed by a fold depth
      // WHY: that asks for them — the depth of an item is structural, never a line count.
      visit(child, depth + 1);
    }
  };

  visit(root, 1);
  return items;
}
