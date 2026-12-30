//! Mirror a Drive folder into a local directory that OAKe then tracks like any other folder.
//!
//! Layout: `<OAKE_HOME>/drive/<account>/<folder-id>/<Folder name>/` with sync state in
//! `<mirror>/.oake/drive-mirror.json` (`.oake` is never tracked).

use super::api::{self, DriveItem, FOLDER_MIME, NATIVE_PREFIX};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct MirrorResult {
    pub path: String,
    pub files: usize,
    pub skipped_native: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
struct FileEntry {
    path: String,
    md5: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct State {
    folder_id: String,
    start_page_token: String,
    export_native: bool,
    /// Drive folder id -> path relative to the mirror root.
    dirs: BTreeMap<String, String>,
    files: BTreeMap<String, FileEntry>,
    #[serde(skip)]
    taken: HashSet<String>,
}

const STATE_FILE: &str = ".oake/drive-mirror.json";

fn is_ignorable(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x034F | 0x061C | 0x115F | 0x1160 | 0x17B4 | 0x17B5 | 0x180B..=0x180F
        | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x206F | 0x3164
        | 0xFE00..=0xFE0F | 0xFEFF | 0xFFA0 | 0xE0000..=0xE0FFF)
}

/// The key file systems effectively compare names by: default-ignorable code points removed,
/// NFKC-normalised, case-folded. Used for reserved-name checks and collision detection.
fn fold(s: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    s.chars().filter(|c| !is_ignorable(*c)).nfkc().collect::<String>().to_lowercase()
}

/// Make a Drive name safe as one path component: no separators, no reserved characters,
/// never empty, `.` or `..`, and never colliding with OAKe's internal `.oake` / `.git` names.
pub fn safe_component(name: &str) -> String {
    let mut s: String = name
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    s = s.trim_matches(' ').trim_end_matches('.').to_string();
    if s.is_empty() {
        return "_".to_string();
    }
    let lower = fold(&s);
    if matches!(lower.as_str(), ".git" | ".hg" | ".svn") || lower.starts_with(".oake") {
        s = format!("_{s}");
    }
    s
}

impl State {
    fn rebuild_taken(&mut self) {
        self.taken = self
            .dirs
            .values()
            .chain(self.files.values().map(|f| &f.path))
            .map(|p| fold(p))
            .collect();
    }

    /// Reserve a unique (case-insensitive) relative path for `name` inside `rel_dir`. `may_use`
    /// says whether a path no other mirrored item has can be used, by what is on disk there.
    fn place(&mut self, rel_dir: &str, name: &str, may_use: impl Fn(&str) -> bool) -> String {
        let base = safe_component(name);
        let join = |n: &str| if rel_dir.is_empty() { n.to_string() } else { format!("{rel_dir}/{n}") };
        let mut candidate = join(&base);
        let mut n = 2;
        while self.taken.contains(&fold(&candidate)) || !may_use(&candidate) {
            let (stem, ext) = match base.rfind('.') {
                Some(i) if i > 0 => (&base[..i], &base[i..]),
                _ => (base.as_str(), ""),
            };
            candidate = join(&format!("{stem} ({n}){ext}"));
            n += 1;
        }
        self.taken.insert(fold(&candidate));
        candidate
    }

    /// Moves a mirrored folder, with everything in it, to `rel`.
    fn move_dir(&mut self, root: &Path, id: &str, rel: &str) -> Result<(), String> {
        let Some(old) = self.dirs.get(id).cloned() else { return Ok(()) };
        if old != rel {
            let (from, to) = (abs(root, &old), abs(root, rel));
            if from.exists() {
                fs::rename(&from, &to)
            } else {
                fs::create_dir_all(&to)
            }
            .map_err(|e| format!("Could not rename the folder {old} to {rel}: {e}"))?;
            let prefix = format!("{old}/");
            for p in self.dirs.values_mut().chain(self.files.values_mut().map(|f| &mut f.path)) {
                if *p == old {
                    *p = rel.to_string();
                } else if let Some(rest) = p.strip_prefix(&prefix) {
                    *p = format!("{rel}/{rest}");
                }
            }
        }
        self.rebuild_taken();
        Ok(())
    }

    /// Forgets a mirrored folder and deletes what came from Drive. Files the user added stay.
    fn drop_dir(&mut self, root: &Path, id: &str) {
        let Some(d) = self.dirs.remove(id) else { return };
        let prefix = format!("{d}/");
        self.files.retain(|_, f| {
            let inside = f.path.starts_with(&prefix);
            if inside {
                let _ = fs::remove_file(abs(root, &f.path));
            }
            !inside
        });
        let mut emptied = vec![d];
        self.dirs.retain(|_, p| {
            let inside = p.starts_with(&prefix);
            if inside {
                emptied.push(p.clone());
            }
            !inside
        });
        // Deepest first. A folder that still holds something isn't removed.
        emptied.sort_by_key(|p| std::cmp::Reverse(p.matches('/').count()));
        for p in &emptied {
            let _ = fs::remove_dir(abs(root, p));
        }
        self.rebuild_taken();
    }

    /// Creates, renames or moves a folder to match Drive. False if it has to wait because its
    /// new parent is still inside it.
    fn put_dir(
        &mut self,
        token: &str,
        root: &Path,
        item: &DriveItem,
        parent: &str,
        skipped: &mut Vec<String>,
    ) -> Result<bool, String> {
        let Some(old) = self.dirs.get(&item.id).cloned() else {
            let rel = self.add_dir(root, parent, item)?;
            // Drive reports only the folder, not what was already in it.
            let copied = Walk { token, root, st: self, skipped }.walk(&item.id, &rel);
            if copied.is_err() {
                // The next re-sync has to copy it whole.
                self.drop_dir(root, &item.id);
            }
            return copied.map(|_| true);
        };
        if parent == old || parent.starts_with(&format!("{old}/")) {
            return Ok(false);
        }
        self.taken.remove(&fold(&old));
        let rel = self.place(parent, &item.name, |p| fold(p) == fold(&old) || !on_disk(root, p));
        self.move_dir(root, &item.id, &rel)?;
        Ok(true)
    }

    /// Creates a folder that isn't mirrored yet. It joins a local one with the same name.
    fn add_dir(&mut self, root: &Path, parent: &str, item: &DriveItem) -> Result<String, String> {
        let rel = self.place(parent, &item.name, |p| {
            fs::symlink_metadata(abs(root, p)).map_or(true, |m| m.is_dir())
        });
        fs::create_dir_all(abs(root, &rel)).map_err(|e| e.to_string())?;
        self.dirs.insert(item.id.clone(), rel.clone());
        Ok(rel)
    }

    fn save(&self, root: &Path) -> Result<(), String> {
        let p = root.join(STATE_FILE);
        fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        let tmp = p.with_extension("json.tmp");
        fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        fs::rename(&tmp, &p).map_err(|e| e.to_string())
    }

    fn load(root: &Path) -> Result<State, String> {
        let raw = fs::read(root.join(STATE_FILE))
            .map_err(|_| "This folder is not a Google Drive mirror".to_string())?;
        let mut st: State = serde_json::from_slice(&raw)
            .map_err(|_| "This folder is not a Google Drive mirror".to_string())?;
        // The state file lives in a folder a user could have copied from anywhere; never trust
        // its paths. Every path must be a plain relative path of safe components.
        let all_valid = st.dirs.values().chain(st.files.values().map(|f| &f.path)).all(|p| valid_rel(p));
        if !all_valid {
            return Err("The Google Drive mirror's saved state is damaged; add the folder again".to_string());
        }
        st.rebuild_taken();
        Ok(st)
    }
}

/// A relative path made only of components `safe_component` could have produced.
fn valid_rel(p: &str) -> bool {
    !p.is_empty()
        && p.split('/').all(|c| {
            !c.is_empty()
                && c != "."
                && c != ".."
                && safe_component(c) == c
                && !c.contains(['/', '\\', ':'])
        })
}

fn abs(root: &Path, rel: &str) -> PathBuf {
    rel.split('/').fold(root.to_path_buf(), |p, c| p.join(c))
}

fn on_disk(root: &Path, rel: &str) -> bool {
    fs::symlink_metadata(abs(root, rel)).is_ok()
}

fn is_native(item: &DriveItem) -> bool {
    item.mime_type.starts_with(NATIVE_PREFIX) && item.mime_type != FOLDER_MIME
}

fn exported_name(name: &str, ext: &str) -> String {
    format!("{name} (exported copy).{ext}")
}

struct Walk<'a> {
    token: &'a str,
    root: &'a Path,
    st: &'a mut State,
    skipped: &'a mut Vec<String>,
}

impl Walk<'_> {
    fn walk(&mut self, drive_folder: &str, rel_dir: &str) -> Result<(), String> {
        for item in api::list_children(self.token, drive_folder)? {
            // Moved here from elsewhere in the mirror. Drive reports that as its own change.
            if self.st.dirs.contains_key(&item.id) || self.st.files.contains_key(&item.id) {
                continue;
            }
            if item.mime_type == FOLDER_MIME {
                let rel = self.st.add_dir(self.root, rel_dir, &item)?;
                self.walk(&item.id, &rel)?;
                continue;
            }
            let root = self.root;
            let free = |p: &str| !on_disk(root, p);
            let (rel, md5, copied) = if is_native(&item) {
                let Some((ext, _)) = api::export_format(&item.mime_type).filter(|_| self.st.export_native) else {
                    self.skipped.push(item.name.clone());
                    continue;
                };
                let rel = self.st.place(rel_dir, &exported_name(&item.name, ext), free);
                let copied = api::export(self.token, &item.id, &item.mime_type, &abs(root, &rel)).map(|_| ());
                (rel, None, copied)
            } else {
                let rel = self.st.place(rel_dir, &item.name, free);
                let copied = api::download(self.token, &item.id, item.md5.as_deref(), &abs(root, &rel));
                (rel, item.md5.clone(), copied)
            };
            if let Err(e) = copied {
                let _ = fs::remove_file(abs(root, &rel));
                self.st.rebuild_taken();
                if e == api::TOO_LARGE_TO_EXPORT {
                    self.skipped.push(item.name.clone());
                    continue;
                }
                return Err(e);
            }
            self.st.files.insert(item.id.clone(), FileEntry { path: rel, md5 });
        }
        Ok(())
    }
}

pub fn mirror_folder(
    token: &str,
    account_id: &str,
    folder_id: &str,
    folder_name: &str,
    export_native: bool,
) -> Result<MirrorResult, String> {
    let drive_root = crate::oake_core::get_oake_home()?.join("drive");
    let final_parent = drive_root
        .join(safe_component(account_id))
        .join(safe_component(folder_id));
    if final_parent.exists() {
        return Err("This Google Drive folder is already added".to_string());
    }
    let name = safe_component(folder_name);
    let tmp = drive_root.join(format!(".tmp-{:016x}", rand::random::<u64>()));
    let build = tmp.join(&name);
    let outcome = (|| -> Result<(State, Vec<String>), String> {
        fs::create_dir_all(&build).map_err(|e| e.to_string())?;
        let mut st = State {
            folder_id: folder_id.to_string(),
            start_page_token: api::start_page_token(token)?,
            export_native,
            ..State::default()
        };
        let mut skipped = vec![];
        Walk { token, root: &build, st: &mut st, skipped: &mut skipped }.walk(folder_id, "")?;
        st.save(&build)?;
        Ok((st, skipped))
    })();
    let (st, skipped) = match outcome {
        Ok(v) => v,
        Err(e) => {
            let _ = fs::remove_dir_all(&tmp);
            return Err(e);
        }
    };
    let final_path = final_parent.join(&name);
    let moved = fs::create_dir_all(&final_parent).and_then(|_| fs::rename(&build, &final_path));
    let _ = fs::remove_dir_all(&tmp);
    if let Err(e) = moved {
        let _ = fs::remove_dir_all(&final_parent);
        return Err(format!("Could not save the Drive mirror: {e}"));
    }
    Ok(MirrorResult {
        path: final_path.to_string_lossy().to_string(),
        files: st.files.len(),
        skipped_native: skipped,
    })
}

pub fn resync(token: &str, mirror_path: &Path) -> Result<MirrorResult, String> {
    // Only folders OAKe itself created under <OAKE_HOME>/drive may be resynced.
    let not_a_mirror = || "This folder is not a Google Drive mirror".to_string();
    let drive_root = fs::canonicalize(crate::oake_core::get_oake_home()?.join("drive"))
        .map_err(|_| not_a_mirror())?;
    let canonical = fs::canonicalize(mirror_path).map_err(|_| not_a_mirror())?;
    if !canonical.starts_with(&drive_root) || canonical == drive_root {
        return Err(not_a_mirror());
    }
    let mirror_path = canonical.as_path();
    let mut st = State::load(mirror_path)?;
    // Fetch first: a revoked token fails here, before anything on disk is touched.
    let cs = api::changes(token, &st.start_page_token)?;
    let mut skipped = Vec::new();
    let applied = apply_changes(token, mirror_path, &mut st, &cs, &mut skipped);
    if applied.is_ok() {
        st.start_page_token = cs.new_start_token.clone();
    }
    st.save(mirror_path)?;
    applied?;
    Ok(MirrorResult {
        path: mirror_path.to_string_lossy().to_string(),
        files: st.files.len(),
        skipped_native: skipped,
    })
}

fn apply_changes(
    token: &str,
    root: &Path,
    st: &mut State,
    cs: &api::ChangeSet,
    skipped: &mut Vec<String>,
) -> Result<(), String> {
    // Each with the path it had.
    let mut removed_dirs: Vec<(&String, String)> =
        cs.removed.iter().filter_map(|id| Some((id, st.dirs.get(id)?.clone()))).collect();
    removed_dirs.sort_by(|a, b| a.1.cmp(&b.1));
    removed_dirs.dedup();
    for id in &cs.removed {
        if let Some(f) = st.files.remove(id) {
            let _ = fs::remove_file(abs(root, &f.path));
        } else if st.dirs.contains_key(id) {
            // Set aside, not deleted yet: a folder inside it may have been moved elsewhere.
            let aside = st.place("", &format!("removed-{:016x}", rand::random::<u64>()), |p| !on_disk(root, p));
            st.move_dir(root, id, &aside)?;
        }
    }
    st.rebuild_taken();

    let parent_rel = |st: &State, item: &DriveItem| -> Option<String> {
        let p = item.parents.first()?;
        if *p == st.folder_id {
            Some(String::new())
        } else {
            st.dirs.get(p).cloned()
        }
    };

    // Folders first, repeating so a folder can arrive before its parent. The mirrored folder
    // itself has no place inside the mirror.
    let mut pending: Vec<&DriveItem> = cs
        .changed
        .iter()
        .filter(|i| i.mime_type == FOLDER_MIME && i.id != st.folder_id)
        .collect();
    loop {
        let before = pending.len();
        let mut waiting = Vec::new();
        for item in pending {
            let done = match parent_rel(st, item) {
                Some(dir) => st.put_dir(token, root, item, &dir, skipped)?,
                None => false,
            };
            if !done {
                waiting.push(item);
            }
        }
        pending = waiting;
        if pending.is_empty() || pending.len() == before {
            break;
        }
    }
    for item in pending {
        // Moved out of the mirrored tree. Without any parent, Drive didn't say where it is.
        if !item.parents.is_empty() && parent_rel(st, item).is_none() {
            st.drop_dir(root, &item.id);
        }
    }
    for (id, was) in removed_dirs {
        let Some(aside) = st.dirs.get(id).cloned() else { continue };
        st.drop_dir(root, id);
        // Still there: it holds files the user added, so it goes back where it was.
        if on_disk(root, &aside) {
            let (parent, name) = was.rsplit_once('/').unwrap_or(("", was.as_str()));
            let back = st.place(parent, name, |p| !on_disk(root, p));
            fs::create_dir_all(abs(root, parent))
                .and_then(|_| fs::rename(abs(root, &aside), abs(root, &back)))
                .map_err(|e| format!("Could not keep the files in the folder {was}: {e}"))?;
            st.rebuild_taken();
        }
    }

    for item in cs.changed.iter().filter(|i| i.mime_type != FOLDER_MIME) {
        let Some(dir) = parent_rel(st, item) else {
            // Moved out of the mirrored tree.
            if let Some(f) = st.files.remove(&item.id) {
                let _ = fs::remove_file(abs(root, &f.path));
            }
            continue;
        };
        let native = is_native(item);
        let name = if native {
            match api::export_format(&item.mime_type).filter(|_| st.export_native) {
                Some((ext, _)) => exported_name(&item.name, ext),
                None => {
                    skipped.push(item.name.clone());
                    continue;
                }
            }
        } else {
            item.name.clone()
        };
        let old = st.files.get(&item.id).cloned();
        let desired = fold(&safe_component(&name));
        let in_place = old.as_ref().is_some_and(|o| {
            let (od, on) = o.path.rsplit_once('/').unwrap_or(("", o.path.as_str()));
            od == dir && fold(on) == desired
        });
        if in_place && old.as_ref().unwrap().md5 == item.md5 && item.md5.is_some() {
            continue;
        }
        let target = if in_place {
            old.as_ref().unwrap().path.clone()
        } else {
            let own = old.as_ref().map(|o| fold(&o.path));
            if let Some(own) = &own {
                st.taken.remove(own);
            }
            st.place(&dir, &name, |p| own.as_ref() == Some(&fold(p)) || !on_disk(root, p))
        };
        let dest = abs(root, &target);
        let tmp = dest.with_file_name(format!(
            ".{}.oake-dl",
            dest.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
        ));
        if native {
            match api::export(token, &item.id, &item.mime_type, &tmp) {
                // Failing here would stop every later re-sync too. The last copy stays.
                Err(e) if e == api::TOO_LARGE_TO_EXPORT => {
                    skipped.push(item.name.clone());
                    st.rebuild_taken();
                    continue;
                }
                exported => exported?,
            };
        } else {
            api::download(token, &item.id, item.md5.as_deref(), &tmp)?;
        }
        fs::rename(&tmp, &dest).map_err(|e| e.to_string())?;
        if let Some(o) = &old {
            if o.path != target {
                let _ = fs::remove_file(abs(root, &o.path));
            }
        }
        st.files.insert(item.id.clone(), FileEntry { path: target, md5: item.md5.clone() });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::drive::testutil::*;
    use std::fs;
    use std::path::PathBuf;

    struct Env {
        home: PathBuf,
        _server: FakeServer,
        drive: FakeDrive,
    }

    fn setup(nodes: Vec<FakeNode>) -> (EnvGuard, Env) {
        let g = env_guard();
        let (server, drive) = fake_drive(nodes);
        let home = std::env::temp_dir().join(format!("oake-mirror-{}", rand::random::<u64>()));
        fs::create_dir_all(&home).unwrap();
        std::env::set_var("OAKE_HOME", &home);
        std::env::set_var("OAKE_GOOGLE_API_BASE", &server.base);
        crate::drive::api::RETRY_BASE_MS.store(1, std::sync::atomic::Ordering::Relaxed);
        (g, Env { home, _server: server, drive })
    }

    fn teardown() {
        std::env::remove_var("OAKE_HOME");
        std::env::remove_var("OAKE_GOOGLE_API_BASE");
    }

    #[test]
    fn mirror_downloads_nested_tree() {
        let (_g, env) = setup(vec![
            file("f1", "a.txt", "ROOT", "alpha"),
            folder("d1", "sub", "ROOT"),
            file("f2", "b.txt", "d1", "beta"),
        ]);
        let r = mirror_folder("tok", "me@x.io", "ROOT", "Thesis", false).unwrap();
        let root = Path::new(&r.path);
        assert!(root.starts_with(env.home.join("drive")));
        assert_eq!(root.file_name().unwrap(), "Thesis");
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "alpha");
        assert_eq!(fs::read_to_string(root.join("sub/b.txt")).unwrap(), "beta");
        assert_eq!(r.files, 2);
        assert!(root.join(".oake/drive-mirror.json").exists());
        teardown();
    }

    #[test]
    fn mirror_skips_google_native_and_reports_them() {
        let mut doc = file("g1", "Notes", "ROOT", "");
        doc.mime = "application/vnd.google-apps.document".into();
        let (_g, _env) = setup(vec![file("f1", "a.txt", "ROOT", "alpha"), doc]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        assert_eq!(r.files, 1);
        assert_eq!(r.skipped_native, vec!["Notes".to_string()]);
        assert!(!Path::new(&r.path).join("Notes").exists());
        teardown();
    }

    #[test]
    fn export_native_saves_exported_copy() {
        let mut doc = file("g1", "Notes", "ROOT", "");
        doc.mime = "application/vnd.google-apps.document".into();
        let (_g, _env) = setup(vec![doc]);
        let r = mirror_folder("tok", "me", "ROOT", "T", true).unwrap();
        let p = Path::new(&r.path).join("Notes (exported copy).docx");
        assert_eq!(fs::read(p).unwrap(), b"EXPORTED");
        assert!(r.skipped_native.is_empty());
        teardown();
    }

    #[test]
    fn hostile_names_cannot_escape_mirror_root() {
        let (_g, env) = setup(vec![
            file("f1", "../../evil", "ROOT", "x"),
            file("f2", "/etc/passwd", "ROOT", "y"),
            file("f3", "a/b", "ROOT", "z"),
            folder("d1", "..", "ROOT"),
            file("f4", "in-dotdot.txt", "d1", "w"),
            file("f5", ".oake", "ROOT", "v"),
        ]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = fs::canonicalize(&r.path).unwrap();
        let mut count = 0;
        fn walk(dir: &Path, root: &Path, count: &mut usize) {
            for e in fs::read_dir(dir).unwrap() {
                let p = fs::canonicalize(e.unwrap().path()).unwrap();
                assert!(p.starts_with(root), "{p:?} escaped {root:?}");
                if p.is_dir() {
                    walk(&p, root, count);
                } else {
                    *count += 1;
                }
            }
        }
        walk(&root, &root, &mut count);
        assert_eq!(count, 6, "5 files + state file"); // f1..f5 plus .oake/drive-mirror.json
        assert!(!env.home.join("evil").exists());
        assert_ne!(safe_component(".oake"), ".oake");
        assert_ne!(safe_component(".GIT"), ".GIT");
        teardown();
    }

    #[test]
    fn reserved_names_cannot_be_disguised_with_unicode() {
        for evil in [
            ".g\u{200b}it",        // zero-width space inside
            ".O\u{200d}AKE",       // zero-width joiner, upper case
            ".\u{ff47}it",         // fullwidth g (NFKC folds to g)
            ".oa\u{feff}ke",       // BOM
            ".git\u{00ad}",        // soft hyphen
            ".OAKE",
        ] {
            let got = safe_component(evil);
            assert!(got.starts_with('_'), "{evil:?} -> {got:?}");
        }
        assert_eq!(safe_component("report.docx"), "report.docx");
        assert_eq!(safe_component(".hidden"), ".hidden");
    }

    #[test]
    fn canonically_equivalent_names_are_both_kept() {
        let (_g, _env) = setup(vec![
            file("f1", "caf\u{e9}.txt", "ROOT", "composed"),
            file("f2", "cafe\u{301}.txt", "ROOT", "decomposed"),
        ]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let n = fs::read_dir(&r.path)
            .unwrap()
            .filter(|e| !e.as_ref().unwrap().file_name().to_string_lossy().starts_with('.'))
            .count();
        assert_eq!(n, 2);
        teardown();
    }

    #[test]
    fn duplicate_names_are_both_kept() {
        let (_g, _env) = setup(vec![
            file("f1", "same.txt", "ROOT", "one"),
            file("f2", "same.txt", "ROOT", "two"),
            file("f3", "SAME.txt", "ROOT", "three"),
        ]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let mut names: Vec<_> = fs::read_dir(&r.path)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| !n.starts_with('.'))
            .collect();
        names.sort();
        assert_eq!(names.len(), 3, "{names:?}");
        teardown();
    }

    #[test]
    fn failed_download_leaves_no_mirror_directory() {
        let mut bad = file("f2", "bad.txt", "ROOT", "data");
        bad.corrupt = true;
        let (_g, env) = setup(vec![file("f1", "ok.txt", "ROOT", "fine"), bad]);
        assert!(mirror_folder("tok", "me", "ROOT", "T", false).is_err());
        let account = env.home.join("drive/me");
        assert!(!account.join("ROOT").exists());
        let leftovers: Vec<_> = fs::read_dir(env.home.join("drive"))
            .map(|d| d.map(|e| e.unwrap().file_name()).collect())
            .unwrap_or_default();
        assert!(leftovers.iter().all(|n: &std::ffi::OsString| !n.to_string_lossy().starts_with(".tmp")), "{leftovers:?}");
        teardown();
    }

    #[test]
    fn resync_applies_changed_and_removed_files() {
        let (_g, env) = setup(vec![
            file("f1", "a.txt", "ROOT", "alpha"),
            file("f2", "gone.txt", "ROOT", "bye"),
        ]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = Path::new(&r.path);
        {
            let mut nodes = env.drive.nodes.lock().unwrap();
            nodes.retain(|n| n.id != "f2");
            nodes.iter_mut().find(|n| n.id == "f1").unwrap().content = b"alpha v2".to_vec();
            nodes.push(file("f3", "new.txt", "ROOT", "fresh"));
        }
        *env.drive.changes.lock().unwrap() = (
            200,
            r#"{"newStartPageToken":"s9","changes":[
              {"fileId":"f1","removed":false,"file":{"id":"f1","name":"a.txt","mimeType":"text/plain","parents":["ROOT"],"md5Checksum":"__A__","size":"8"}},
              {"fileId":"f2","removed":true},
              {"fileId":"f3","removed":false,"file":{"id":"f3","name":"new.txt","mimeType":"text/plain","parents":["ROOT"],"md5Checksum":"__N__","size":"5"}}]}"#
                .replace("__A__", &md5_hex(b"alpha v2"))
                .replace("__N__", &md5_hex(b"fresh")),
        );
        let r2 = resync("tok", root).unwrap();
        assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "alpha v2");
        assert_eq!(fs::read_to_string(root.join("new.txt")).unwrap(), "fresh");
        assert!(!root.join("gone.txt").exists());
        assert_eq!(r2.files, 2);
        teardown();
    }

    fn doc(id: &str, name: &str, parent: &str, content: &str) -> FakeNode {
        FakeNode { mime: "application/vnd.google-apps.document".into(), ..file(id, name, parent, content) }
    }

    /// Replaces the Drive's content and reports `ids` as changed. Unknown ids are reported as removed.
    fn change(env: &Env, nodes: Vec<FakeNode>, ids: &[&str]) {
        let changes: Vec<serde_json::Value> = ids
            .iter()
            .map(|id| match nodes.iter().find(|n| n.id == *id) {
                None => serde_json::json!({ "fileId": id, "removed": true }),
                Some(n) => {
                    let mut f = serde_json::json!({ "id": n.id, "name": n.name, "mimeType": n.mime, "parents": [n.parent] });
                    if !n.mime.starts_with(NATIVE_PREFIX) {
                        f["md5Checksum"] = md5_hex(&n.content).into();
                    }
                    serde_json::json!({ "fileId": id, "removed": false, "file": f })
                }
            })
            .collect();
        *env.drive.changes.lock().unwrap() =
            (200, serde_json::json!({ "newStartPageToken": "s9", "changes": changes }).to_string());
        *env.drive.nodes.lock().unwrap() = nodes;
    }

    /// Every file in the mirror as `path=content`.
    fn listing(root: &Path) -> Vec<String> {
        fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
            for e in fs::read_dir(dir).unwrap().flatten() {
                let p = e.path();
                if e.file_name() == ".oake" {
                    continue;
                } else if p.is_dir() {
                    walk(root, &p, out);
                } else {
                    let rel = crate::oake_core::normalize_rel_path(p.strip_prefix(root).unwrap());
                    out.push(format!("{rel}={}", fs::read_to_string(&p).unwrap()));
                }
            }
        }
        let mut out = Vec::new();
        walk(root, root, &mut out);
        out.sort();
        out
    }

    #[test]
    fn resync_brings_back_the_files_of_a_folder_that_returns() {
        let inside = |parent: &str| vec![folder("a", "A", parent), folder("d", "Deep", "a"), file("f", "x.txt", "a", "1"), file("g", "y.txt", "d", "2")];
        let (_g, env) = setup(inside("ROOT"));
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = Path::new(&r.path);
        change(&env, inside("elsewhere"), &["a"]);
        resync("tok", root).unwrap();
        assert!(listing(root).is_empty());
        assert!(!root.join("A").exists());
        change(&env, inside("ROOT"), &["a"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root), ["A/Deep/y.txt=2", "A/x.txt=1"]);
    }

    #[test]
    fn resync_keeps_files_the_user_added_to_a_folder_that_leaves() {
        for gone in [false, true] {
            let nodes = |parent: &str| vec![folder("a", "A", parent), file("f", "x.txt", "a", "1")];
            let (_g, env) = setup(nodes("ROOT"));
            let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
            let root = Path::new(&r.path);
            fs::write(root.join("A/mine.txt"), "mine").unwrap();
            change(&env, if gone { vec![] } else { nodes("elsewhere") }, &["a"]);
            resync("tok", root).unwrap();
            assert_eq!(listing(root), ["A/mine.txt=mine"], "deleted in Drive: {gone}");
            // Coming back, the folder joins what is still there.
            change(&env, nodes("ROOT"), &["a"]);
            resync("tok", root).unwrap();
            assert_eq!(listing(root), ["A/mine.txt=mine", "A/x.txt=1"]);
        }
    }

    #[test]
    fn resync_goes_around_local_files_with_the_same_name() {
        let nodes = |name: &str| vec![folder("a", name, "ROOT"), file("f", "x.txt", "a", "1")];
        let (_g, env) = setup(nodes("A"));
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = Path::new(&r.path);
        fs::create_dir(root.join("B")).unwrap();
        fs::write(root.join("B/mine.txt"), "mine").unwrap();
        fs::write(root.join("new.txt"), "mine too").unwrap();
        let mut now = nodes("B");
        now.push(file("n", "new.txt", "ROOT", "2"));
        change(&env, now.clone(), &["a", "n"]);
        // Again, to see that the names stay as they are.
        for _ in 0..2 {
            resync("tok", root).unwrap();
            assert_eq!(listing(root), ["B (2)/x.txt=1", "B/mine.txt=mine", "new (2).txt=2", "new.txt=mine too"]);
        }
        now[2] = file("n", "new.txt", "ROOT", "3");
        change(&env, now, &["n"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root)[2], "new (2).txt=3");
    }

    #[test]
    fn resync_refreshes_exported_google_documents() {
        let (_g, env) = setup(vec![doc("g1", "Notes", "ROOT", "v1")]);
        let r = mirror_folder("tok", "me", "ROOT", "T", true).unwrap();
        let root = Path::new(&r.path);
        assert_eq!(listing(root), ["Notes (exported copy).docx=v1"]);

        change(&env, vec![doc("g1", "Notes", "ROOT", "v2"), doc("g2", "New", "ROOT", "n")], &["g1", "g2"]);
        let r = resync("tok", root).unwrap();
        assert!(r.skipped_native.is_empty());
        assert_eq!(listing(root), ["New (exported copy).docx=n", "Notes (exported copy).docx=v2"]);

        change(&env, vec![doc("g1", "Renamed", "ROOT", "v3")], &["g1", "g2"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root), ["Renamed (exported copy).docx=v3"]);
        teardown();
    }

    #[test]
    fn resync_goes_on_past_a_google_document_too_large_to_export() {
        let (_g, env) = setup(vec![doc("g1", "Big", "ROOT", "v1")]);
        let r = mirror_folder("tok", "me", "ROOT", "T", true).unwrap();
        let root = Path::new(&r.path);
        let big = FakeNode { corrupt: true, ..doc("g1", "Big", "ROOT", "v2") };
        change(&env, vec![big, file("f", "x.txt", "ROOT", "1")], &["g1", "f"]);
        assert_eq!(resync("tok", root).unwrap().skipped_native, ["Big"]);
        assert_eq!(listing(root), ["Big (exported copy).docx=v1", "x.txt=1"]);
        teardown();
    }

    #[test]
    fn resync_still_skips_google_documents_when_export_is_off() {
        let (_g, env) = setup(vec![]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        change(&env, vec![doc("g1", "Notes", "ROOT", "v1")], &["g1"]);
        assert_eq!(resync("tok", Path::new(&r.path)).unwrap().skipped_native, ["Notes"]);
        assert!(listing(Path::new(&r.path)).is_empty());
        teardown();
    }

    #[test]
    fn resync_follows_renamed_and_moved_folders() {
        let tree = |a: (&str, &str), b: (&str, &str), text: &str| {
            vec![folder("a", a.0, a.1), folder("b", b.0, b.1), file("f", "x.txt", "b", text), file("g", "y.txt", "a", "y")]
        };
        let (_g, env) = setup(tree(("A", "ROOT"), ("B", "a"), "1"));
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = Path::new(&r.path);
        assert_eq!(listing(root), ["A/B/x.txt=1", "A/y.txt=y"]);

        change(&env, tree(("A2", "ROOT"), ("B2", "a"), "2"), &["b", "a", "f"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root), ["A2/B2/x.txt=2", "A2/y.txt=y"]);

        // The inner folder moves out and the outer one moves into it, reported outer first.
        change(&env, tree(("A2", "b"), ("B2", "ROOT"), "2"), &["a", "b"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root), ["B2/A2/y.txt=y", "B2/x.txt=2"]);

        // Later changes land in the folder's current place.
        change(&env, tree(("A2", "b"), ("B2", "ROOT"), "3"), &["f"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root), ["B2/A2/y.txt=y", "B2/x.txt=3"]);
        teardown();
    }

    #[test]
    fn resync_drops_a_folder_moved_out_but_never_the_mirrored_folder_itself() {
        let nodes = |parent: &str| vec![folder("a", "A", parent), file("f", "x.txt", "a", "1"), file("k", "k.txt", "ROOT", "k")];
        let (_g, env) = setup(nodes("ROOT"));
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = Path::new(&r.path);

        // The mirrored folder is renamed in Drive. Its own parent is outside the mirror.
        let mut with_root = nodes("ROOT");
        with_root.push(folder("ROOT", "New name", "elsewhere"));
        change(&env, with_root, &["ROOT"]);
        resync("tok", root).unwrap();
        assert_eq!(listing(root), ["A/x.txt=1", "k.txt=k"]);

        change(&env, nodes("elsewhere"), &["a"]);
        assert_eq!(resync("tok", root).unwrap().files, 1);
        assert_eq!(listing(root), ["k.txt=k"]);
        teardown();
    }

    #[test]
    fn resync_refuses_folders_outside_the_drive_directory() {
        let (_g, env) = setup(vec![]);
        let outside = env.home.join("not-a-mirror");
        fs::create_dir_all(outside.join(".oake")).unwrap();
        fs::write(outside.join("keep.txt"), "mine").unwrap();
        fs::write(
            outside.join(".oake/drive-mirror.json"),
            r#"{"folder_id":"ROOT","start_page_token":"s1","export_native":false,"dirs":{},"files":{"x":{"path":"keep.txt","md5":null}}}"#,
        )
        .unwrap();
        *env.drive.changes.lock().unwrap() =
            (200, r#"{"newStartPageToken":"s2","changes":[{"fileId":"x","removed":true}]}"#.into());
        let e = resync("tok", &outside).unwrap_err();
        assert!(e.contains("not a Google Drive mirror"), "{e}");
        assert!(outside.join("keep.txt").exists());
        teardown();
    }

    #[test]
    fn resync_rejects_forged_state_paths() {
        let (_g, env) = setup(vec![file("f1", "a.txt", "ROOT", "alpha")]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        let root = Path::new(&r.path);
        let victim = env.home.join("victim.txt");
        fs::write(&victim, "precious").unwrap();
        for bad in ["../../../../victim.txt", "/etc/hosts", ".oake/drive-mirror.json", "a//b", ""] {
            let state = format!(
                r#"{{"folder_id":"ROOT","start_page_token":"s1","export_native":false,"dirs":{{}},"files":{{"x":{{"path":{},"md5":null}}}}}}"#,
                serde_json::to_string(bad).unwrap()
            );
            fs::write(root.join(".oake/drive-mirror.json"), state).unwrap();
            *env.drive.changes.lock().unwrap() =
                (200, r#"{"newStartPageToken":"s2","changes":[{"fileId":"x","removed":true}]}"#.into());
            assert!(resync("tok", root).is_err(), "accepted forged path {bad:?}");
            assert!(victim.exists());
            // Windows has no /etc/hosts to lose.
            #[cfg(unix)]
            assert!(Path::new("/etc/hosts").exists());
        }
        teardown();
    }

    #[test]
    fn resync_with_revoked_token_keeps_existing_files() {
        let (_g, env) = setup(vec![file("f1", "a.txt", "ROOT", "alpha")]);
        let r = mirror_folder("tok", "me", "ROOT", "T", false).unwrap();
        *env.drive.changes.lock().unwrap() = (401, "{}".to_string());
        assert_eq!(resync("tok", Path::new(&r.path)).unwrap_err(), "reconnect_google");
        assert_eq!(fs::read_to_string(Path::new(&r.path).join("a.txt")).unwrap(), "alpha");
        teardown();
    }
}
