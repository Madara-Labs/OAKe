//! Unified ignore engine for OAKe workspace scanning and snapshotting.
//!
//! Precedence (lowest to highest):
//! 1. Built-in default build/dependency/cache directories and OS/editor temp files.
//! 2. `.gitignore` rules (root and nested subdirectories), when `respect_gitignore` is enabled.
//! 3. `.oakeignore` rules (root and nested subdirectories), always applied — supports `!negation`
//!    to force-include files or directories that defaults or `.gitignore` would skip.
//! 4. Hard internal directories (`.git`, `.hg`, `.svn`, `.oake`) are ALWAYS ignored and cannot
//!    be negated.

use std::fs;
use std::path::Path;

/// Maximum size of a single `.gitignore` or `.oakeignore` file we will read (1 MiB).
pub(crate) const MAX_IGNORE_FILE_BYTES: u64 = 1024 * 1024;

/// VCS and OAKe internal directories that must never be snapshotted or negated.
pub fn is_always_ignored_dir(name: &str) -> bool {
    matches!(name, ".git" | ".hg" | ".svn" | ".oake")
}

/// Common build, dependency, virtualenv, and cache directories skipped by default.
pub fn is_default_ignored_dir(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | "target"
            | "dist"
            | "build"
            | "out"
            | "obj"
            | ".next"
            | ".nuxt"
            | ".svelte-kit"
            | ".output"
            | ".astro"
            | "DerivedData"
            | "Pods"
            | ".gradle"
            | "CMakeFiles"
            | "_build"
            | "zig-out"
            | "zig-cache"
            | "__pycache__"
            | ".pytest_cache"
            | ".mypy_cache"
            | ".ruff_cache"
            | ".venv"
            | "venv"
            | ".tox"
            | ".turbo"
            | ".parcel-cache"
            | ".vite"
            | ".cache"
            | ".eslintcache"
            | ".sass-cache"
            | "vendor"
            | ".bundle"
            | "bower_components"
            | "coverage"
            | ".nyc_output"
            | ".idea"
            | ".vs"
    )
}

/// OS metadata and editor swap/lock/temp files skipped by default.
pub fn is_default_ignored_file(name: &str) -> bool {
    name == ".DS_Store"
        || name == "Thumbs.db"
        || name == "Desktop.ini"
        || name.starts_with("~$")
        || name.starts_with(".~lock.")
        || name.ends_with(".tmp")
        || name.ends_with(".swp")
        || name.ends_with(".swo")
        || name.ends_with(".pyc")
        || name.ends_with(".pyo")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum RuleLayer {
    GitIgnore = 1,
    OakeIgnore = 2,
}

#[derive(Debug, Clone)]
struct IgnoreRule {
    layer: RuleLayer,
    negated: bool,
    dir_only: bool,
    anchored: bool,
    pattern: String,
    /// Relative directory where the ignore file lives (`""` for workspace root).
    base_prefix: String,
}

/// Hierarchical ignore rule matcher for a single workspace traversal.
#[derive(Debug, Clone)]
pub struct IgnoreMatcher {
    respect_gitignore: bool,
    rules: Vec<IgnoreRule>,
}

impl IgnoreMatcher {
    pub fn new(root: &Path, respect_gitignore: bool) -> Self {
        let mut matcher = Self::without_rules(respect_gitignore);
        matcher.load_dir(root, "");
        matcher
    }

    /// Starts with the built-in defaults only. Add rules with `load_text`.
    pub(crate) fn without_rules(respect_gitignore: bool) -> Self {
        Self {
            respect_gitignore,
            rules: Vec::new(),
        }
    }

    /// Loads `.gitignore` (if enabled) and `.oakeignore` from `dir` scoped to `rel_dir`.
    /// Refuses symlinks and oversized files.
    pub fn load_dir(&mut self, dir: &Path, rel_dir: &str) {
        if self.respect_gitignore {
            self.load_file(&dir.join(".gitignore"), rel_dir, RuleLayer::GitIgnore);
        }
        self.load_file(&dir.join(".oakeignore"), rel_dir, RuleLayer::OakeIgnore);
    }

    fn load_file(&mut self, path: &Path, base_prefix: &str, layer: RuleLayer) {
        let Ok(meta) = fs::symlink_metadata(path) else {
            return;
        };
        if !meta.file_type().is_file() || meta.len() > MAX_IGNORE_FILE_BYTES {
            return;
        }
        let Ok(raw) = fs::read_to_string(path) else {
            return;
        };
        self.add_rules(&raw, base_prefix, layer);
    }

    /// Adds the rules of a `.gitignore` or `.oakeignore` (`name`) that isn't read from disk.
    pub(crate) fn load_text(&mut self, name: &str, raw: &str, rel_dir: &str) {
        match name {
            ".gitignore" if self.respect_gitignore => self.add_rules(raw, rel_dir, RuleLayer::GitIgnore),
            ".oakeignore" => self.add_rules(raw, rel_dir, RuleLayer::OakeIgnore),
            _ => {}
        }
    }

    fn add_rules(&mut self, raw: &str, base_prefix: &str, layer: RuleLayer) {
        for raw_line in raw.lines() {
            if let Some(rule) = parse_ignore_line(raw_line, base_prefix, layer) {
                self.rules.push(rule);
            }
        }
    }

    /// Evaluates whether a path (`rel`, normalized with `/`) is ignored.
    /// `ancestor_ignored` indicates whether a parent directory was ignored (only possible
    /// when we descended into an ignored directory because a `!negation` rule might match inside).
    pub fn is_ignored(&self, rel: &str, name: &str, is_dir: bool, ancestor_ignored: bool) -> bool {
        if is_dir && is_always_ignored_dir(name) {
            return true;
        }

        let mut ignored = ancestor_ignored
            || if is_dir {
                is_default_ignored_dir(name)
            } else {
                is_default_ignored_file(name)
            };

        // Evaluate `.gitignore` layer first, then `.oakeignore` layer so `.oakeignore`
        // always takes precedence over both defaults and `.gitignore`.
        for layer in [RuleLayer::GitIgnore, RuleLayer::OakeIgnore] {
            for rule in self.rules.iter().filter(|r| r.layer == layer) {
                if rule.dir_only && !is_dir {
                    continue;
                }
                let Some(rel_in_base) = strip_base(rel, &rule.base_prefix) else {
                    continue;
                };
                if rule_matches(rule, rel_in_base, name) {
                    ignored = !rule.negated;
                }
            }
        }

        ignored
    }

    /// Returns true if we can safely skip descending into an ignored directory `rel`
    /// (i.e. no `!negation` rule could possibly re-include anything inside `rel/`).
    pub fn can_prune_dir(&self, rel: &str, name: &str) -> bool {
        if is_always_ignored_dir(name) {
            return true;
        }
        !self.has_negation_for_dir(rel)
    }

    fn has_negation_for_dir(&self, dir_rel: &str) -> bool {
        for rule in &self.rules {
            if !rule.negated {
                continue;
            }
            let Some(rel_in_base) = strip_base(dir_rel, &rule.base_prefix) else {
                // Rule is in a different subtree; could it be inside `dir_rel`?
                // (No — nested files aren't loaded until we descend into `dir_rel`.)
                continue;
            };
            if !rule.anchored {
                // An unanchored negation (e.g. `!paper.pdf`) re-includes matches inside
                // non-ignored directories without forcing traversal into pruned build/vendor
                // trees like `target/` or `node_modules/`. To re-include a file inside an
                // ignored directory, use an explicit path such as `!dist/release.zip`.
                continue;
            }
            // Anchored negation: check if its pattern explicitly enters `rel_in_base/...`
            let pat = rule.pattern.as_str();
            if pat == rel_in_base
                || pat.starts_with(&format!("{}/", rel_in_base))
                || dir_pattern_prefix_could_match(pat, rel_in_base)
            {
                return true;
            }
        }
        false
    }
}

fn strip_base<'a>(rel: &'a str, base_prefix: &str) -> Option<&'a str> {
    if base_prefix.is_empty() {
        Some(rel)
    } else if rel == base_prefix {
        Some("")
    } else {
        rel.strip_prefix(base_prefix)?.strip_prefix('/')
    }
}

fn parse_ignore_line(raw_line: &str, base_prefix: &str, layer: RuleLayer) -> Option<IgnoreRule> {
    let line = raw_line.trim_end_matches('\r');
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }

    // Handle escaped leading `#` or `!`
    let (negated, rest) = if let Some(r) = trimmed.strip_prefix("\\#") {
        (false, format!("#{}", r))
    } else if let Some(r) = trimmed.strip_prefix("\\!") {
        (false, format!("!{}", r))
    } else if let Some(r) = trimmed.strip_prefix('!') {
        (true, r.to_string())
    } else {
        (false, trimmed.to_string())
    };

    let (dir_only, rest) = if let Some(r) = rest.strip_suffix('/') {
        (true, r)
    } else {
        (false, rest.as_str())
    };

    // Leading `/` anchors to the ignore file's directory; any internal `/` also anchors
    // (per gitignore spec).
    let (anchored, pat) = if let Some(r) = rest.strip_prefix('/') {
        (true, r)
    } else if rest.contains('/') {
        (true, rest)
    } else {
        (false, rest)
    };

    if pat.is_empty() {
        return None;
    }

    Some(IgnoreRule {
        layer,
        negated,
        dir_only,
        anchored,
        pattern: pat.to_string(),
        base_prefix: base_prefix.to_string(),
    })
}

fn rule_matches(rule: &IgnoreRule, rel_in_base: &str, name: &str) -> bool {
    if rel_in_base.is_empty() {
        return false;
    }
    if rule.anchored {
        path_glob_match(&rule.pattern, rel_in_base)
    } else {
        segment_glob_match(&rule.pattern, name) || path_glob_match(&rule.pattern, rel_in_base)
    }
}

/// Checks if an anchored pattern (e.g. `dist/*.zip` or `a/*/b`) could match a descendant of `dir_rel`.
fn dir_pattern_prefix_could_match(pattern: &str, dir_rel: &str) -> bool {
    let pat_segs: Vec<&str> = pattern.split('/').collect();
    let dir_segs: Vec<&str> = dir_rel.split('/').collect();
    for (i, d_seg) in dir_segs.iter().enumerate() {
        let Some(&p_seg) = pat_segs.get(i) else {
            return false;
        };
        if p_seg == "**" {
            return true;
        }
        if !segment_glob_match(p_seg, d_seg) {
            return false;
        }
    }
    true
}

/// Matches a gitignore path pattern (supporting `*`, `?`, and `**` across `/` boundaries).
pub fn path_glob_match(pattern: &str, path: &str) -> bool {
    let p_segs: Vec<&str> = pattern.split('/').collect();
    let t_segs: Vec<&str> = path.split('/').collect();
    match_segments(&p_segs, &t_segs)
}

fn match_segments(p: &[&str], t: &[&str]) -> bool {
    match (p.first(), t.first()) {
        (None, None) => true,
        (Some(&"**"), _) => {
            // `**` matches zero segments OR consumes one segment and keeps matching
            match_segments(&p[1..], t) || (!t.is_empty() && match_segments(p, &t[1..]))
        }
        (Some(&ps), Some(&ts)) => segment_glob_match(ps, ts) && match_segments(&p[1..], &t[1..]),
        _ => false,
    }
}

/// Matches a single path segment (where `*` and `?` do NOT cross `/`).
fn segment_glob_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_pi, mut star_ti) = (None, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_gitignore_and_oakeignore_precedence() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(root.join(".gitignore"), "*.log\nsecret/\nreport.pdf\n").unwrap();
        fs::write(root.join(".oakeignore"), "raw_data/\n!report.pdf\n!dist/release.zip\n").unwrap();

        let m = IgnoreMatcher::new(root, true);

        // Always-ignored internals
        assert!(m.is_ignored(".git", ".git", true, false));
        assert!(m.can_prune_dir(".git", ".git"));
        assert!(m.is_ignored(".oake", ".oake", true, false));

        // Default ignored dir with no negation targeting it -> pruned
        assert!(m.is_ignored("target", "target", true, false));
        assert!(m.can_prune_dir("target", "target"));

        // Default ignored dir WITH `!dist/release.zip` in .oakeignore -> NOT pruned
        assert!(m.is_ignored("dist", "dist", true, false));
        assert!(!m.can_prune_dir("dist", "dist"));
        assert!(!m.is_ignored("dist/release.zip", "release.zip", false, true));
        assert!(m.is_ignored("dist/other.bin", "other.bin", false, true));

        // `.gitignore` rules
        assert!(m.is_ignored("app.log", "app.log", false, false));
        assert!(m.is_ignored("secret", "secret", true, false));
        // `!report.pdf` in `.oakeignore` overrides `.gitignore`
        assert!(!m.is_ignored("report.pdf", "report.pdf", false, false));
        // `.oakeignore` extra ignore
        assert!(m.is_ignored("raw_data", "raw_data", true, false));
        // Regular source file tracked
        assert!(!m.is_ignored("src/main.rs", "main.rs", false, false));
    }

    #[test]
    fn gitignore_can_be_disabled() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::write(root.join(".gitignore"), "paper.pdf\n").unwrap();
        fs::write(root.join(".oakeignore"), "scratch.bin\n").unwrap();

        let m = IgnoreMatcher::new(root, false);
        assert!(!m.is_ignored("paper.pdf", "paper.pdf", false, false));
        assert!(m.is_ignored("scratch.bin", "scratch.bin", false, false));
        // Defaults still apply
        assert!(m.is_ignored("target", "target", true, false));
    }

    #[test]
    fn double_star_and_nested_gitignore_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("a")).unwrap();
        fs::create_dir_all(root.join("b")).unwrap();
        fs::write(root.join(".gitignore"), "**/generated/*.json\n").unwrap();
        fs::write(root.join("a/.gitignore"), "*.dat\n").unwrap();

        let mut m = IgnoreMatcher::new(root, true);
        m.load_dir(&root.join("a"), "a");

        assert!(m.is_ignored("generated/foo.json", "foo.json", false, false));
        assert!(m.is_ignored("x/y/generated/foo.json", "foo.json", false, false));
        assert!(m.is_ignored("a/data.dat", "data.dat", false, false));
        // Nested rule in `a/.gitignore` must not leak into `b/`
        assert!(!m.is_ignored("b/data.dat", "data.dat", false, false));
    }
}
