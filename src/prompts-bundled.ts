/**
 * GENERATED FILE — do not edit by hand.
 *
 * Source of truth: `prompts/*.md`. Regenerate with `node scripts/gen-prompts.mjs`
 * (`pnpm run build` runs it first). The prose lives inline so reinstalling the plugin is
 * the only way — and the only needed way — to change what the model reads.
 *
 * @module dsh-hashline-edit/prompts-bundled
 */

/** Every shipped prompt body, keyed by its `prompts/<name>.md` basename. */
export const BUNDLED_PROMPTS: Readonly<Record<string, string>> = {
  "apply-patch-guidelines.md": `- apply_patch: one call = one transaction; batch related changes and split only when an earlier RESULT decides the next.
- apply_patch: an identity hunk is \`@@<anchor>\` or \`@@<from>-<to>\` followed by \`+\` lines; an empty body deletes every row of the span. Minimal shape: \`*** Begin Patch\` / \`*** Update File: <path>\` / \`@@<anchor>\` / \`+<new line>\` / \`*** End Patch\`.
- apply_patch: an identity anchor is the bare \`{{HASH_LEN}}\` characters before \`│\` in a served row — never the whole row, never a line number; syntax is \`@@\` plus the anchor with no space between them.
- apply_patch: served beats text — when this session served the file, an identity hunk is REQUIRED, not preferred; a fragment hunk is limited to a file or region this session never served, and a text match never licenses one.
- apply_patch: anchors in hand mean no re-read — apply the identity hunk to the served rows instead of reading the file again; a rejection already serves the current rows back.
- apply_patch: change only what the task changes — an identity hunk carries \`+\` lines for the edited region and no unchanged rows, so a small edit stays a small patch.
- apply_patch: for a one-line or single-region change to a served file, one identity hunk is the whole call; do not switch to \`write\` because the file content is already in context.
- apply_patch: hunks are validated against the pre-call file in order (overlapping ranges reject the batch); a fragment hunk must match exactly once — \`E_UNIQUE_MATCH\` writes nothing — while a stale or unknown anchor is rejected; both serve the current rows back.
- apply_patch: a rejection writes nothing; retry from the served \`HASH│content\` rows without another \`read\`.
- apply_patch: success returns fresh anchors for the changed lines; a patch carries only the changed rows, so a new file or an every-line rewrite stays with \`write\`.`,
  "apply-patch.md": `Change an existing file with \`apply_patch\`; it is the default for every change to an existing file, including a one-line change. \`write\` is only for a new file or for a rewrite where every line changes; a partial change is never a whole-file replacement. Pass the complete patch as \`input\`. When this session already served the file — through \`read\`, \`grep\`, a \`bash\` view, or a previous \`apply_patch\` result — every hunk MUST be an identity hunk on a served row: reuse the bare anchor before \`│\` (\`@@<anchor>\` to replace that row, \`@@<from>-<to>\` to replace a span whose anchors you hold), and add only the changed \`+\` lines rather than re-emitting rows you are not changing. Anchors already in hand need no re-read: patch them directly instead of calling \`read\` again. A fragment hunk (\`@@\` or \`@@ <context>\` matched by file text) is legal only for a file or region this session never served; if the file was served, a fragment hunk is the wrong tool even when the text matches, because it discards the anchor check that proves you edited the version you actually saw.`,
  "edit-guidelines.md": `- edit: one call = one file and one transaction; N changes in that file are N items in the same call, and a different file is a different call.
- edit: every item carries exactly one payload — \`text\` (literal content; \`""\` deletes the range) or \`text_ref\` (\`mode: "copy"\` or \`"cut"\`); never both, never neither.
- edit: anchors are the bare \`{{HASH_LEN}}\` characters before \`│\` in served output — never the whole row, never a line number.
- edit: both anchors are inclusive; \`at\` is \`in-place\` by default, while \`before\`/\`after\` insert at the boundary and require a single-line resolved target.
- edit: \`text_ref\` copies a served span's bytes; \`"cut"\` also retires the source lines, and \`text_ref.file\` may name another served file as that source.
- edit: anchors already in hand need no re-read — a rejection serves the current rows back, so repair from the \`HASH│content\` rows instead of guessing.
- edit: change only what the task changes — one item per intended range, and unchanged rows stay out of the payload.
- edit: a stale or unknown anchor, an overlapping range, or a payload reproducing served rows in \`general\` mode rejects the whole call and writes nothing; \`mode: "literal"\` declares reproduced rows as intended content.
- edit: \`write\` is the whole-file path — a new file or an every-line rewrite stays with \`write\`, never an edit item.`,
  "edit.md": `Change a range of lines in one text file with hash anchors: pass \`file\` plus \`edits\`, one item per change. Each item names two inclusive bare anchors from served rows (\`anchor_from\`, \`anchor_to\`), exactly one payload — \`text\` for the replacement content (\`""\` deletes the range) or \`text_ref\` for a served span (\`mode: "copy"\` re-inserts its bytes, \`"cut"\` also retires them) — and optional \`at\` (\`in-place\` by default, \`before\`/\`after\` for a single-line target). One call edits one file; \`text_ref.file\` may name another served file as the copy/cut source. Anchors are the bare \`{{HASH_LEN}}\` characters before \`│\` in served output. A rejected call writes nothing.`,
  "read-guidelines.md": `- read: call it for content the tool has never served you; a bash view or an auto-read already served the file, so \`apply_patch\` can use those rows.
- read: batch several disjoint ranges in ONE call with \`windows\` — an offset/limit range, or \`around_anchor\` plus \`radius\` around a line this session served.
- read: pass \`mode: "verbatim"\` when you will not \`apply_patch\` the file (config, docs, a README, skill files); otherwise omit it so the rows carry anchors.
- read: a window of 61 lines or fewer may widen to its enclosing block; widened rows carry a \`[widened …]\` note. Caps are 80 lines for code/Markdown and 40 for plain text.
- read: read several files with parallel \`read\` calls, one file per call.
- read: PNG/JPG/GIF/WebP files return as an image attachment for multimodal models; binary files and directories are refused.`,
  "read.md": `Reads a UTF-8 file as \`HASH│content\` rows in served mode; each row's anchor is the \`apply_patch\` identity anchor for that line, and only the \`{{HASH_LEN}}\` characters before \`│\` are the anchor. Pass \`mode: "verbatim"\` for plain text with no anchors when you will not apply_patch; verbatim is not capped by line budget. Batch disjoint ranges in one call with \`windows\` (offset/limit or \`around_anchor\`).`,
  "write-guidelines.md": `- write: the content is the complete file; a partial change stays an \`apply_patch\` identity hunk, even when the whole file is already in context.
- write: never paste served \`HASH│\` rows into the content; a line that reproduces a served row is refused as a served hash echo.`,
  "write.md": `Read a file before overwriting it with \`write\`. \`write\` replaces the whole file: use it for a new file, or for a rewrite where every line changes. For a change to part of an existing file, use \`apply_patch\` identity hunks on the served rows instead.`,
};
