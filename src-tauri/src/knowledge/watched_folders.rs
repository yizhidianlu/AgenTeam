//! Managed user-selected local folders with continuous debounced watching & idempotent incremental import.
//!
//! Safety invariants:
//! - Strict `folderId` validation (`^wdir_[0-9a-f]{16}$`) before locks or disk I/O.
//! - Rejects relative paths, system-blacklisted paths, and any overlap with `<app_data_dir>`
//!   (never self-ingests `knowledge/` or `records/`).
//! - Rejects symlinks, Windows junctions, and reparse points at every traversal step.
//! - Skips hidden entries, `.git`/`node_modules`, and credential-like files (`.env`, `.pem`, `.key`, `id_rsa`, etc.).
//! - Leaf files opened with `open_workspace_regular_file_no_follow_classified` + bounded read + TOCTOU re-check.
//! - NEVER deletes or modifies any file in the user's original folder.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use notify_debouncer_full::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{new_debouncer, DebounceEventResult, Debouncer, RecommendedCache};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::{KnowledgeStore, StoreFiles, StoreResult};
use crate::commands::validate_file_path as system_blacklist_check;
use crate::knowledge::adapters::{parse_for_source, persist_adapted_items, sha256_hex};
use crate::knowledge::store::linked::{normalize_linked_path, platform_path_key};
use crate::knowledge::types::KnowledgeErrorCode::{
    KbAccessDenied, KbInvalidInput, KbLimitExceeded, KbNotFound,
};
use crate::search::FILE_INDEX_SKIP_DIRS as SKIP_DIRS;
use crate::workspace_files::path_safety::{
    metadata_is_link_like, open_workspace_regular_file_no_follow_classified, validate_workspace_root,
};
use crate::{ulog_info, ulog_warn};

const WATCHED_FOLDERS_FILE: &str = "memory/watched-folders.json";
const WATCHED_STATE_DIR: &str = "memory/watched-folder-state";
const MAX_WATCHED_FOLDERS: usize = 32;
const MAX_SCAN_DEPTH: usize = 24;
const MAX_SCAN_ENTRIES: usize = 20_000;
const MAX_WATCHED_FILE_BYTES: u64 = 16 * 1024 * 1024;
const DEBOUNCE_WINDOW: Duration = Duration::from_secs(2);

const CREDENTIAL_EXTENSIONS: &[&str] = &[
    "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "crt", "cer", "der", "ovpn", "ppk",
    "netrc", "pgpass", "npmrc", "pypirc", "htpasswd", "env",
];

const CREDENTIAL_FILENAMES: &[&str] = &[
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    "credentials",
    "credentials.json",
    "credentials.yaml",
    "credentials.yml",
    "secrets.json",
    "secrets.yaml",
    "secrets.yml",
    "service-account.json",
    "service_account.json",
    "master.key",
    "private.key",
    "token.json",
    "kubeconfig",
    "shadow",
    "passwd",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WatchedFolderConfig {
    pub folder_id: String,
    pub path: String,
    pub path_key: String,
    pub label: String,
    pub source_kind: String,
    pub enabled: bool,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_scan_at_ms: Option<i64>,
    #[serde(default)]
    pub file_count: usize,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchedFoldersFile {
    #[serde(default = "default_version")]
    version: u8,
    #[serde(default)]
    folders: BTreeMap<String, WatchedFolderConfig>,
}

fn default_version() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchedFileState {
    relative_path: String,
    size: u64,
    mtime_ms: i64,
    content_hash: String,
    source_feed: String,
    #[serde(default)]
    pool_source_ids: Vec<String>,
    #[serde(default)]
    removed: bool,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WatchedFolderStateFile {
    #[serde(default = "default_version")]
    version: u8,
    #[serde(default)]
    files: BTreeMap<String, WatchedFileState>,
}

/// Strict format validator: `^wdir_[0-9a-f]{16}$`.
pub(crate) fn is_valid_watched_folder_id(id: &str) -> bool {
    id.len() == 21
        && id.starts_with("wdir_")
        && id.as_bytes()[5..]
            .iter()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn should_skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || SKIP_DIRS
            .iter()
            .any(|skip| name.eq_ignore_ascii_case(skip))
}

fn is_credential_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.starts_with('.')
        || lower.starts_with(".env")
        || CREDENTIAL_FILENAMES.contains(&lower.as_str())
    {
        return true;
    }
    Path::new(&lower)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| CREDENTIAL_EXTENSIONS.contains(&ext))
}

fn validate_watched_folder_path(app_data_dir: &Path, raw_path: &str) -> StoreResult<(PathBuf, String)> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(KbInvalidInput);
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err(KbInvalidInput);
    }
    if system_blacklist_check(trimmed).is_err() {
        return Err(KbInvalidInput);
    }
    let validated = validate_workspace_root(trimmed).map_err(|_| KbInvalidInput)?;
    let canonical = normalize_linked_path(&validated);

    // Must not overlap with app_data_dir (neither inside it nor an ancestor containing it)
    let app_canon = normalize_linked_path(
        &fs::canonicalize(app_data_dir).unwrap_or_else(|_| app_data_dir.to_path_buf()),
    );
    let canon_key = platform_path_key(&canonical);
    let app_key = platform_path_key(&app_canon);
    if canon_key == app_key
        || canonical.starts_with(&app_canon)
        || app_canon.starts_with(&canonical)
    {
        return Err(KbInvalidInput);
    }

    let meta = fs::symlink_metadata(&canonical).map_err(|_| KbInvalidInput)?;
    if metadata_is_link_like(&meta) || !meta.is_dir() {
        return Err(KbInvalidInput);
    }

    Ok((canonical, canon_key))
}

fn detect_source_feed(source_kind: &str, rel_path: &str, bytes: &[u8]) -> Option<&'static str> {
    let lower = rel_path.to_ascii_lowercase();
    let ext = Path::new(&lower).extension().and_then(|e| e.to_str())?;
    match source_kind {
        "calendar" => (ext == "ics").then_some("calendar"),
        "readwise" => matches!(ext, "csv" | "json" | "md" | "zip").then_some("readwise"),
        "notion" => matches!(ext, "md" | "csv" | "zip").then_some("notion"),
        "local_folder" => matches!(ext, "md" | "txt" | "json" | "csv").then_some("local_folder"),
        "auto" => match ext {
            "ics" => Some("calendar"),
            "zip" => {
                if lower.contains("readwise") {
                    Some("readwise")
                } else {
                    Some("notion")
                }
            }
            "csv" => {
                if lower.contains("readwise")
                    || std::str::from_utf8(bytes)
                        .ok()
                        .and_then(|t| t.lines().next())
                        .is_some_and(|h| h.to_ascii_lowercase().contains("highlight"))
                {
                    Some("readwise")
                } else {
                    Some("local_folder")
                }
            }
            "md" | "txt" | "json" => {
                if lower.contains("readwise") {
                    Some("readwise")
                } else {
                    Some("local_folder")
                }
            }
            _ => None,
        },
        _ => None,
    }
}

fn state_rel_path(folder_id: &str) -> String {
    format!("{WATCHED_STATE_DIR}/{folder_id}.json")
}

/// Lightweight summary for `bootstrap` (reads ONLY `watched-folders.json`, zero external disk scan).
pub(in crate::knowledge::store) fn watched_folders_summary(f: &StoreFiles) -> StoreResult<Value> {
    let cfg: WatchedFoldersFile = f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
    let total = cfg.folders.len();
    let enabled = cfg.folders.values().filter(|w| w.enabled).count();
    Ok(json!({
        "totalFolders": total,
        "enabledFolders": enabled,
    }))
}

impl KnowledgeStore {
    pub(crate) fn watched_folder_list(&self) -> StoreResult<Value> {
        self.locked(|f, _| {
            let cfg: WatchedFoldersFile = f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
            let folders: Vec<WatchedFolderConfig> = cfg.folders.into_values().collect();
            Ok(json!({
                "folders": folders,
                "total": folders.len(),
            }))
        })
    }

    pub(crate) fn watched_folder_add(&self, req: &Value) -> StoreResult<Value> {
        let raw_path = req["path"].as_str().ok_or(KbInvalidInput)?;
        let source_kind = req["sourceKind"]
            .as_str()
            .unwrap_or("auto")
            .trim()
            .to_owned();
        if !matches!(
            source_kind.as_str(),
            "auto" | "local_folder" | "calendar" | "readwise" | "notion"
        ) {
            return Err(KbInvalidInput);
        }
        let scan_immediately = req["scanImmediately"].as_bool().unwrap_or(true);
        let (canonical, path_key) = validate_watched_folder_path(&self.app_data_dir, raw_path)?;
        let default_label = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("导入目录")
            .to_owned();
        let label = req["label"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 120)
            .unwrap_or(&default_label)
            .to_owned();

        let folder_id = format!("wdir_{}", &sha256_hex(path_key.as_bytes())[..16]);

        let folder = self.locked(|f, _| {
            let mut cfg: WatchedFoldersFile =
                f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
            if let Some(existing) = cfg.folders.get(&folder_id) {
                return Ok(existing.clone());
            }
            if cfg.folders.len() >= MAX_WATCHED_FOLDERS {
                return Err(KbLimitExceeded);
            }
            let entry = WatchedFolderConfig {
                folder_id: folder_id.clone(),
                path: canonical.to_string_lossy().into_owned(),
                path_key,
                label,
                source_kind,
                enabled: true,
                created_at_ms: Utc::now().timestamp_millis(),
                last_scan_at_ms: None,
                file_count: 0,
            };
            cfg.folders.insert(folder_id.clone(), entry.clone());
            f.write_json(WATCHED_FOLDERS_FILE, &cfg)?;
            Ok(entry)
        })?;

        let scan = if scan_immediately {
            Some(self.watched_folder_scan(Some(&folder.folder_id))?)
        } else {
            None
        };

        Ok(json!({
            "folder": folder,
            "scan": scan,
        }))
    }

    pub(crate) fn watched_folder_set_enabled(
        &self,
        folder_id: &str,
        enabled: bool,
    ) -> StoreResult<Value> {
        if !is_valid_watched_folder_id(folder_id) {
            return Err(KbInvalidInput);
        }
        self.locked(|f, _| {
            let mut cfg: WatchedFoldersFile =
                f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
            let entry = cfg.folders.get_mut(folder_id).ok_or(KbNotFound)?;
            entry.enabled = enabled;
            let updated = entry.clone();
            f.write_json(WATCHED_FOLDERS_FILE, &cfg)?;
            Ok(json!({
                "folder": updated,
            }))
        })
    }

    pub(crate) fn watched_folder_scan(&self, folder_id: Option<&str>) -> StoreResult<Value> {
        if let Some(fid) = folder_id {
            if !is_valid_watched_folder_id(fid) {
                return Err(KbInvalidInput);
            }
        }
        let (protected, locked, _) = crate::privacy::vault_status();
        if protected && locked {
            return Err(KbAccessDenied);
        }

        let targets: Vec<WatchedFolderConfig> = self.locked(|f, _| {
            let cfg: WatchedFoldersFile = f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
            if let Some(fid) = folder_id {
                let entry = cfg.folders.get(fid).ok_or(KbNotFound)?;
                Ok(vec![entry.clone()])
            } else {
                Ok(cfg.folders.into_values().filter(|w| w.enabled).collect())
            }
        })?;

        let mut total_added = 0usize;
        let mut total_updated = 0usize;
        let mut total_unchanged = 0usize;
        let mut total_skipped = 0usize;
        let mut total_removed = 0usize;
        let mut folder_reports = Vec::new();

        for target in targets {
            if !target.enabled {
                folder_reports.push(json!({
                    "folderId": target.folder_id,
                    "paused": true,
                    "added": 0,
                    "updated": 0,
                    "unchanged": 0,
                    "skipped": 0,
                    "removed": 0,
                }));
                continue;
            }
            let report = self.scan_one_watched_folder(&target)?;
            total_added += report.added;
            total_updated += report.updated;
            total_unchanged += report.unchanged;
            total_skipped += report.skipped;
            total_removed += report.removed;
            folder_reports.push(json!({
                "folderId": target.folder_id,
                "paused": false,
                "added": report.added,
                "updated": report.updated,
                "unchanged": report.unchanged,
                "skipped": report.skipped,
                "removed": report.removed,
            }));
        }

        Ok(json!({
            "added": total_added,
            "updated": total_updated,
            "unchanged": total_unchanged,
            "skipped": total_skipped,
            "removed": total_removed,
            "folders": folder_reports,
        }))
    }

    fn scan_one_watched_folder(&self, cfg: &WatchedFolderConfig) -> StoreResult<ScanReport> {
        let (canonical_root, _) = validate_watched_folder_path(&self.app_data_dir, &cfg.path)?;
        let mut state: WatchedFolderStateFile = self.locked(|f, _| {
            Ok(f.read_json(&state_rel_path(&cfg.folder_id))?.unwrap_or_default())
        })?;

        let mut report = ScanReport::default();
        let mut seen_rel_paths = BTreeSet::new();
        let mut visited_entries = 0usize;
        let mut stack: Vec<(PathBuf, String, usize)> = vec![(canonical_root.clone(), String::new(), 0)];

        while let Some((dir, rel_prefix, depth)) = stack.pop() {
            if depth > MAX_SCAN_DEPTH {
                report.skipped += 1;
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                report.skipped += 1;
                continue;
            };
            let mut children: Vec<fs::DirEntry> = entries.flatten().collect();
            children.sort_by_key(|e| e.file_name());

            for entry in children {
                visited_entries += 1;
                if visited_entries > MAX_SCAN_ENTRIES {
                    report.skipped += 1;
                    break;
                }
                let entry_path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&entry_path) else {
                    report.skipped += 1;
                    continue;
                };
                if metadata_is_link_like(&meta) {
                    report.skipped += 1;
                    continue;
                }
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    report.skipped += 1;
                    continue;
                };
                let rel_path = if rel_prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{rel_prefix}/{name}")
                };

                if meta.is_dir() {
                    if should_skip_dir(&name)
                        || entry_path
                            .to_str()
                            .is_some_and(|s| system_blacklist_check(s).is_err())
                    {
                        report.skipped += 1;
                        continue;
                    }
                    stack.push((entry_path, rel_path, depth + 1));
                    continue;
                }

                if !meta.is_file() || is_credential_file(&name) || meta.len() > MAX_WATCHED_FILE_BYTES
                {
                    report.skipped += 1;
                    continue;
                }

                let mtime_ms = meta
                    .modified()
                    .ok()
                    .map(|t| DateTime::<Utc>::from(t).timestamp_millis())
                    .unwrap_or(0);
                let size = meta.len();
                seen_rel_paths.insert(rel_path.clone());

                // Fast path: (size, mtimeMs) unchanged -> zero file re-read
                if let Some(prev) = state.files.get(&rel_path) {
                    if !prev.removed && prev.size == size && prev.mtime_ms == mtime_ms {
                        report.unchanged += 1;
                        continue;
                    }
                }

                // Safe no-follow bounded read + TOCTOU re-check
                let Ok((_, file)) = open_workspace_regular_file_no_follow_classified(
                    &canonical_root,
                    &rel_path,
                    "watched folder scan",
                ) else {
                    report.skipped += 1;
                    continue;
                };
                let mut bytes = Vec::new();
                if file
                    .take(MAX_WATCHED_FILE_BYTES + 1)
                    .read_to_end(&mut bytes)
                    .is_err()
                    || bytes.len() as u64 > MAX_WATCHED_FILE_BYTES
                {
                    report.skipped += 1;
                    continue;
                }
                let Ok(post_meta) = fs::symlink_metadata(&entry_path) else {
                    report.skipped += 1;
                    continue;
                };
                if metadata_is_link_like(&post_meta) || !post_meta.is_file() || post_meta.len() != size {
                    report.skipped += 1;
                    continue;
                }

                let content_hash = sha256_hex(&bytes);
                if let Some(prev) = state.files.get_mut(&rel_path) {
                    if !prev.removed && prev.content_hash == content_hash {
                        prev.size = size;
                        prev.mtime_ms = mtime_ms;
                        report.unchanged += 1;
                        continue;
                    }
                }

                let Some(feed) = detect_source_feed(&cfg.source_kind, &rel_path, &bytes) else {
                    report.skipped += 1;
                    continue;
                };
                let Ok(batch) = parse_for_source(feed, &rel_path, &bytes, mtime_ms) else {
                    report.skipped += 1;
                    continue;
                };
                if batch.items.is_empty() {
                    report.skipped += 1;
                    continue;
                }
                let (added, updated, unchanged, source_ids) =
                    persist_adapted_items(self, &batch.items)?;
                report.added += added;
                report.updated += updated;
                report.unchanged += unchanged;

                state.files.insert(
                    rel_path.clone(),
                    WatchedFileState {
                        relative_path: rel_path,
                        size,
                        mtime_ms,
                        content_hash,
                        source_feed: feed.to_owned(),
                        pool_source_ids: source_ids,
                        removed: false,
                    },
                );
            }
        }

        // Mark files no longer present in the user folder as removed (never crashes, never touches disk)
        for (rel, st) in state.files.iter_mut() {
            if !seen_rel_paths.contains(rel) && !st.removed {
                st.removed = true;
                report.removed += 1;
            }
        }

        let active_count = state.files.values().filter(|s| !s.removed).count();
        self.locked(|f, _| {
            f.write_json(&state_rel_path(&cfg.folder_id), &state)?;
            let mut folders_file: WatchedFoldersFile =
                f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
            if let Some(entry) = folders_file.folders.get_mut(&cfg.folder_id) {
                entry.last_scan_at_ms = Some(Utc::now().timestamp_millis());
                entry.file_count = active_count;
                f.write_json(WATCHED_FOLDERS_FILE, &folders_file)?;
            }
            Ok(())
        })?;

        Ok(report)
    }

    pub(crate) fn watched_folder_remove(
        &self,
        folder_id: &str,
        retain_archived: bool,
    ) -> StoreResult<Value> {
        if !is_valid_watched_folder_id(folder_id) {
            return Err(KbInvalidInput);
        }

        let source_ids_to_purge: Vec<String> = self.locked(|f, _| {
            let mut cfg: WatchedFoldersFile =
                f.read_json(WATCHED_FOLDERS_FILE)?.unwrap_or_default();
            if cfg.folders.remove(folder_id).is_none() {
                return Err(KbNotFound);
            }
            f.write_json(WATCHED_FOLDERS_FILE, &cfg)?;

            let state: WatchedFolderStateFile =
                f.read_json(&state_rel_path(folder_id))?.unwrap_or_default();
            let state_parent = f.root.join(WATCHED_STATE_DIR);
            let state_file = state_parent.join(format!("{folder_id}.json"));
            if state_file.parent() == Some(state_parent.as_path()) {
                if let Ok(meta) = fs::symlink_metadata(&state_file) {
                    if !metadata_is_link_like(&meta) && meta.is_file() {
                        let _ = fs::remove_file(&state_file);
                    }
                }
            }

            if retain_archived {
                Ok(Vec::new())
            } else {
                Ok(state
                    .files
                    .into_values()
                    .flat_map(|s| s.pool_source_ids)
                    .collect())
            }
        })?;

        let mut purged_count = 0usize;
        for sid in source_ids_to_purge {
            if self.remove_projected_source(&sid).is_ok() {
                purged_count += 1;
            }
        }

        Ok(json!({
            "folderId": folder_id,
            "removed": true,
            "retainArchived": retain_archived,
            "purgedSources": purged_count,
        }))
    }
}

#[derive(Default)]
struct ScanReport {
    added: usize,
    updated: usize,
    unchanged: usize,
    skipped: usize,
    removed: usize,
}

/// Process-wide debounced filesystem watcher for managed user import folders.
/// Managed lazily via `tauri::State`; never blocks cold start.
pub struct MemoryFolderWatchManager {
    store: Arc<KnowledgeStore>,
    watchers: Mutex<HashMap<String, Debouncer<RecommendedWatcher, RecommendedCache>>>,
}

impl MemoryFolderWatchManager {
    pub fn new(store: Arc<KnowledgeStore>) -> Self {
        Self {
            store,
            watchers: Mutex::new(HashMap::new()),
        }
    }

    pub fn sync_watches(&self) {
        let Ok(list_val) = self.store.watched_folder_list() else {
            return;
        };
        let Some(folders) = list_val["folders"].as_array() else {
            return;
        };
        let mut desired: HashMap<String, PathBuf> = HashMap::new();
        for f in folders {
            if f["enabled"].as_bool() == Some(true) {
                if let (Some(fid), Some(path)) = (f["folderId"].as_str(), f["path"].as_str()) {
                    desired.insert(fid.to_owned(), PathBuf::from(path));
                }
            }
        }
        let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        guard.retain(|fid, _| desired.contains_key(fid));
        for (fid, path) in desired {
            if guard.contains_key(&fid) {
                continue;
            }
            if let Ok(debouncer) = self.build_watcher(fid.clone(), &path) {
                guard.insert(fid, debouncer);
            }
        }
    }

    pub fn watch_folder(&self, folder_id: &str, path: &Path) {
        let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(debouncer) = self.build_watcher(folder_id.to_owned(), path) {
            guard.insert(folder_id.to_owned(), debouncer);
        }
    }

    pub fn unwatch_folder(&self, folder_id: &str) {
        let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        guard.remove(folder_id);
    }

    pub fn shutdown(&self) {
        let mut guard = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
    }

    fn build_watcher(
        &self,
        folder_id: String,
        path: &Path,
    ) -> Result<Debouncer<RecommendedWatcher, RecommendedCache>, ()> {
        let store = Arc::clone(&self.store);
        let fid = folder_id.clone();
        let mut debouncer = new_debouncer(
            DEBOUNCE_WINDOW,
            None,
            move |result: DebounceEventResult| {
                if result.is_ok() {
                    if let Err(err) = store.watched_folder_scan(Some(&fid)) {
                        ulog_warn!("[memory-watched-folders] debounced scan failed for {fid}: {err:?}");
                    }
                }
            },
        )
        .map_err(|_| ())?;
        debouncer
            .watch(path, RecursiveMode::Recursive)
            .map_err(|err| {
                ulog_warn!("[memory-watched-folders] watch failed for {folder_id}: {err}");
            })?;
        ulog_info!("[memory-watched-folders] watching {folder_id}");
        Ok(debouncer)
    }
}
