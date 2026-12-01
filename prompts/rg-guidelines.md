# rg guidelines

- `rg` is the file-content search tool: call it instead of a shell `grep`/`rg` command, and instead of the built-in `grep`, which this profile hides while `rg` is on.
- Prefer one `rg` call over a search-then-read loop: with `read` on, every matched line comes back served and leased — as `HASH│content` rows (each prefixed by a display-only line-number gutter, `12{{GUTTER}}`) on a direct call's page, and as each match's `hash` (the anchor of that same served row) inside `run_code` — so `edit`/`apply_patch` can target those anchors with no separate `read`.
- The default is ripgrep's smart case (insensitive only when the pattern has no uppercase); pass `ignoreCase` to force `-i`, `fixedStrings` for literal text, `wordMatch` for whole words.
- `hidden` adds dotfiles and directories, `noIgnore` drops `.gitignore`/`.ignore` filtering: use them to reach a file the default search skipped, not by default.
- Narrow instead of enlarging: `include` takes ONE positive glob (`*.ts`, `*.{js,jsx}`) and `path` scopes the search to a file or directory. Past 250 matches the result is reported as a count and passes through unserved.
- A result that reports no `rg` on PATH, a pattern ripgrep rejected or the time budget is guidance, not a failure: fix `rgPath`, simplify the pattern, or narrow the path rather than repeating the call.