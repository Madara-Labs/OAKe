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

    /// Reserve a unique (case-insensitive) relative path for `name` inside `rel_dir`.
    fn place(&mut self, rel_dir: &str, name: &str) -> String {
        let base = safe_component(name);
        let join = |n: &str| if rel_dir.is_empty() { n.to_string() } else { format!("{rel_dir}/{n}") };
        let mut candidate = join(&base);
        let mut n = 2;
        while self.taken.contains(&fold(&candidate)) {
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

fn is_native(item: &DriveItem) -> bool {
    item.mime_type.starts_with(NATIVE_PREFIX) && item.mime_type != FOLDER_MIME
}

struct Walk<'a> {
    token: &'a str,
    root: &'a Path,
    st: State,
    skipped: Vec<String>,
}

impl Walk<'_> {
    fn walk(&mut self, drive_folder: &str, rel_dir: &str) -> Result<(), String> {
        for item in api::list_children(self.token, drive_folder)? {
            if item.mime_type == FOLDER_MIME {
                let rel = self.st.place(rel_dir, &item.name);
                fs::create_dir_all(abs(self.root, &rel)).map_err(|e| e.to_string())?;
                self.st.dirs.insert(item.id.clone(), rel.clone());
                self.walk(&item.id, &rel)?;
            } else if is_native(&item) {
                let exportable = self.st.export_native && api::export_format(&item.mime_type).is_some();
                if !exportable {
                    self.skipped.push(item.name.clone());
                    continue;
                }
                let (ext, _) = api::export_format(&item.mime_type).unwrap();
                let rel = self.st.place(rel_dir, &format!("{} (exported copy).{ext}", item.name));
                api::export(self.token, &item.id, &item.mime_type, &abs(self.root, &rel))?;
                self.st.files.insert(item.id.clone(), FileEntry { path: rel, md5: None });
            } else {
                let rel = self.st.place(rel_dir, &item.name);
                api::download(self.token, &item.id, item.md5.as_deref(), &abs(self.root, &rel))?;
                self.st.files.insert(item.id.clone(), FileEntry { path: rel, md5: item.md5.clone() });
            }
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
        let mut w = Walk {
            token,
            root: &build,
            st: State {
                folder_id: folder_id.to_string(),
                start_page_token: api::start_page_token(token)?,
                export_native,
                ..State::default()
            },
            skipped: vec![],
        };
        w.walk(folder_id, "")?;
        w.st.save(&build)?;
        Ok((w.st, w.skipped))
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
    for id in &cs.removed {
        if let Some(f) = st.files.remove(id) {
            let _ = fs::remove_file(abs(root, &f.path));
        } else if let Some(d) = st.dirs.remove(id) {
            let _ = fs::remove_dir_all(abs(root, &d));
            let prefix = format!("{d}/");
            st.dirs.retain(|_, p| !p.starts_with(&prefix));
            st.files.retain(|_, f| !f.path.starts_with(&prefix));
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

    // Folders first, repeating so a folder can arrive before its parent.
    let mut pending: Vec<&DriveItem> = cs.changed.iter().filter(|i| i.mime_type == FOLDER_MIME).collect();
    loop {
        let before = pending.len();
        pending.retain(|item| {
            if st.dirs.contains_key(&item.id) {
                return false;
            }
            match parent_rel(st, item) {
                Some(dir) => {
                    let rel = st.place(&dir, &item.name);
                    if fs::create_dir_all(abs(root, &rel)).is_ok() {
                        st.dirs.insert(item.id.clone(), rel);
                    }
                    false
                }
                None => true,
            }
        });
        if pending.is_empty() || pending.len() == before {
            break;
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
        if is_native(item) {
            skipped.push(item.name.clone());
            continue;
        }
        let old = st.files.get(&item.id).cloned();
        let desired = fold(&safe_component(&item.name));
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
            st.place(&dir, &item.name)
        };
        let dest = abs(root, &target);
        let tmp = dest.with_file_name(format!(
            ".{}.oake-dl",
            dest.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
        ));
        api::download(token, &item.id, item.md5.as_deref(), &tmp)?;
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
