//! Glob matching for search filters, built on `globset` so the semantics match
//! ripgrep/`globset` (brace expansion, character classes, `**`, `?`, escapes).
//!
//! A pattern list is one or more `!`-prefixed exclusions plus positive globs.
//! Each pattern is normalized once (backslashes become `/`, a leading `./` or
//! `/` is stripped, and a slash-less glob is rooted at any depth like ripgrep)
//! and compiled into a `GlobSet`. `matches` is: (any positive matches, or none
//! were given) AND no negative matches.
use super::*;
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};

pub struct Patterns {
    positive: GlobSet,
    negative: GlobSet,
    has_positive: bool,
}

/// Rewrite one raw pattern into the form `globset` is fed.
fn normalize_pattern(raw: &str) -> String {
    let mut p = raw.replace('\\', "/");
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.to_string();
    }
    let is_drive = {
        let b = p.as_bytes();
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && b[2] == b'/'
    };
    if !is_drive {
        while let Some(rest) = p.strip_prefix('/') {
            p = rest.to_string();
        }
    }
    // ripgrep: a glob with no `/` matches the basename at any depth.
    if !p.is_empty() && p != "**" && !p.contains('/') {
        p = format!("**/{}", p);
    }
    p
}

impl Patterns {
    /// Compiles a pattern list. An invalid glob is an `INVALID_ARGUMENT` failure
    /// rather than a silent non-match.
    pub fn new(patterns: &[String], case_insensitive: bool) -> Result<Self> {
        let mut positive = GlobSetBuilder::new();
        let mut negative = GlobSetBuilder::new();
        let mut has_positive = false;
        for pattern in patterns {
            let (raw, exclude) = match pattern.strip_prefix('!') {
                Some(rest) => (rest, true),
                None => (pattern.as_str(), false),
            };
            let normalized = normalize_pattern(raw);
            let glob = GlobBuilder::new(&normalized)
                .case_insensitive(case_insensitive)
                .literal_separator(true)
                .backslash_escape(false)
                .build()
                .map_err(|error| Failure::new("INVALID_ARGUMENT", format!("invalid glob {pattern:?}: {error}")))?;
            if exclude {
                negative.add(glob);
            } else {
                positive.add(glob);
                has_positive = true;
            }
        }
        let positive = positive.build().map_err(|error| Failure::new("INVALID_ARGUMENT", error.to_string()))?;
        let negative = negative.build().map_err(|error| Failure::new("INVALID_ARGUMENT", error.to_string()))?;
        Ok(Self { positive, negative, has_positive })
    }

    pub fn matches(&self, root: &Path, file: &Path) -> bool {
        if !self.has_positive && self.negative.is_empty() {
            return true;
        }
        let name = relative_display(root, file);
        let included = if self.has_positive { self.positive.is_match(&name) } else { true };
        included && !self.negative.is_match(&name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hit(patterns: &[&str], name: &str) -> bool {
        let owned: Vec<String> = patterns.iter().map(|value| value.to_string()).collect();
        let compiled = Patterns::new(&owned, false).expect("valid globs");
        let root = Path::new("corpus");
        compiled.matches(root, &root.join(name))
    }
    #[test]
    fn brace_expansion_matches_alternatives() {
        assert!(hit(&["**/*.{ts,tsx}"], "a/b.ts"));
        assert!(hit(&["**/*.{ts,tsx}"], "a/b.tsx"));
        assert!(!hit(&["**/*.{ts,tsx}"], "a/b.js"));
    }
    #[test]
    fn character_classes_are_supported() {
        assert!(hit(&["[a-z]*.rs"], "name.rs"));
        assert!(!hit(&["[a-z]*.rs"], "Name.rs"));
    }
    #[test]
    fn slash_less_pattern_matches_any_depth_like_ripgrep() {
        assert!(hit(&["*.md"], "top.md"));
        assert!(hit(&["*.md"], "a/b/c.md"));
        assert!(hit(&["**/*.md"], "top.md"));
    }
    #[test]
    fn matching_is_case_sensitive_by_default_and_case_insensitive_when_asked() {
        assert!(!hit(&["**/*.TS"], "a/b.ts"));
        let owned = vec!["**/*.TS".to_string()];
        let compiled = Patterns::new(&owned, true).expect("valid");
        let root = Path::new("corpus");
        assert!(compiled.matches(root, &root.join("a/b.ts")));
    }
    #[test]
    fn negated_entries_exclude_and_empty_matches_all() {
        assert!(!hit(&["**/*.rs", "!vendor/**"], "vendor/x.rs"));
        assert!(hit(&["**/*.rs", "!vendor/**"], "src/x.rs"));
        let empty = Patterns::new(&[], false).expect("empty");
        assert!(empty.matches(Path::new("corpus"), Path::new("corpus/any")));
    }
    #[test]
    fn backslashes_and_leading_separators_are_normalized() {
        assert!(hit(&["src\\*.rs"], "src/x.rs"));
        assert!(hit(&["/src/*.rs"], "src/x.rs"));
        assert!(hit(&["./src/*.rs"], "src/x.rs"));
    }
}
