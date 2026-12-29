//! Compliant, zero-blackbox extension source adapters (Wave 3):
//! - `calendar`: RFC 5545 `.ics` parser (line unfolding, unescaping, UID dedup & SEQUENCE update)
//! - `readwise`: official CSV (RFC 4180) / JSON / Markdown / ZIP export packages
//! - `notion`: official Markdown & CSV export packages (including 1-level nested ZIP, 32-hex Page ID)
//! - `local_folder`: plain `.md` / `.txt` / `.json` / `.csv` files (including manual WeChat Favorites exports)

pub(crate) mod calendar;
pub(crate) mod notion;
pub(crate) mod readwise;

use std::collections::BTreeMap;
use std::fs;
use std::io::{Cursor, Read};
use std::path::Path;

use base64::Engine;
use chrono::Utc;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::knowledge::store::pool::{clamp_projected_markdown, MemoryIngestGateway};
use crate::knowledge::store::{KnowledgeStore, SourceOwner, StoreResult};
use crate::knowledge::types::KnowledgeErrorCode::{
    KbAccessDenied, KbInvalidInput, KbLimitExceeded, KbStoreUnavailable,
};
use crate::workspace_files::path_safety::{metadata_is_link_like, open_regular_file_no_follow};

pub(crate) const MAX_ADAPTER_FILE_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_ADAPTER_TOTAL_BYTES: usize = 128 * 1024 * 1024;
pub(crate) const MAX_ADAPTER_ZIP_ENTRIES: usize = 2048;
pub(crate) const MAX_ADAPTER_COMPRESSION_RATIO: usize = 100;

#[derive(Debug, Clone)]
pub(crate) struct AdaptedItem {
    pub feed: String,
    pub external_id: String,
    pub revision: u64,
    pub title: String,
    pub markdown: String,
    pub occurred_at_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AdapterDiagnostic {
    pub code: String,
    pub file_name: String,
    pub reason: String,
}

#[derive(Debug, Default)]
pub(crate) struct AdapterBatch {
    pub items: Vec<AdaptedItem>,
    pub diagnostics: Vec<AdapterDiagnostic>,
}

pub(crate) fn sha256_hex(input: &[u8]) -> String {
    format!("{:x}", Sha256::digest(input))
}

pub(crate) fn safe_owner_id(raw: &str) -> String {
    let trimmed = raw.trim();
    if !trimmed.is_empty()
        && trimmed.len() <= 96
        && trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return trimmed.to_owned();
    }
    format!("h_{}", &sha256_hex(trimmed.as_bytes())[..32])
}

/// Validate a ZIP entry path against traversal, absolute paths, drive prefixes, and NUL bytes.
pub(crate) fn is_safe_zip_entry_name(name: &str) -> bool {
    if name.is_empty() || name.contains('\0') || name.starts_with('/') || name.starts_with('\\') {
        return false;
    }
    if name.len() >= 2 && name.as_bytes()[1] == b':' {
        return false;
    }
    for seg in name.split(['/', '\\']) {
        if seg == ".." {
            return false;
        }
    }
    true
}

/// Safely extract regular files from a ZIP archive (optionally expanding 1 level of nested ZIP).
/// Rejects path traversal, symlinks, excessive entry counts, oversized files, and zip bombs.
pub(crate) fn extract_zip_files(
    bytes: &[u8],
    allow_nested_zip: bool,
) -> StoreResult<Vec<(String, Vec<u8>)>> {
    let mut out = Vec::new();
    let mut total_bytes = 0usize;
    let mut total_entries = 0usize;
    extract_zip_inner(
        bytes,
        allow_nested_zip,
        0,
        &mut total_bytes,
        &mut total_entries,
        &mut out,
    )?;
    Ok(out)
}

fn extract_zip_inner(
    bytes: &[u8],
    allow_nested_zip: bool,
    depth: usize,
    total_bytes: &mut usize,
    total_entries: &mut usize,
    out: &mut Vec<(String, Vec<u8>)>,
) -> StoreResult<()> {
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| KbInvalidInput)?;
    if archive.len() > MAX_ADAPTER_ZIP_ENTRIES {
        return Err(KbLimitExceeded);
    }
    for i in 0..archive.len() {
        *total_entries += 1;
        if *total_entries > MAX_ADAPTER_ZIP_ENTRIES {
            return Err(KbLimitExceeded);
        }
        let mut entry = archive.by_index(i).map_err(|_| KbInvalidInput)?;
        let raw_name = entry.name().to_owned();
        if !is_safe_zip_entry_name(&raw_name) {
            return Err(KbInvalidInput);
        }
        // Reject symlinks stored in UNIX mode bits (0o120000)
        if let Some(mode) = entry.unix_mode() {
            if (mode & 0o170000) == 0o120000 {
                return Err(KbInvalidInput);
            }
        }
        if entry.is_dir() {
            continue;
        }
        let uncompressed_hint = entry.size() as usize;
        let compressed_size = entry.compressed_size() as usize;
        if uncompressed_hint > MAX_ADAPTER_FILE_BYTES {
            return Err(KbLimitExceeded);
        }
        if compressed_size > 0
            && uncompressed_hint > 64 * 1024
            && uncompressed_hint / compressed_size > MAX_ADAPTER_COMPRESSION_RATIO
        {
            return Err(KbLimitExceeded);
        }
        let mut buf = Vec::new();
        entry
            .by_ref()
            .take((MAX_ADAPTER_FILE_BYTES + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|_| KbInvalidInput)?;
        if buf.len() > MAX_ADAPTER_FILE_BYTES {
            return Err(KbLimitExceeded);
        }
        if compressed_size > 0
            && buf.len() > 64 * 1024
            && buf.len() / compressed_size > MAX_ADAPTER_COMPRESSION_RATIO
        {
            return Err(KbLimitExceeded);
        }
        *total_bytes = total_bytes.saturating_add(buf.len());
        if *total_bytes > MAX_ADAPTER_TOTAL_BYTES {
            return Err(KbLimitExceeded);
        }

        let norm_name = raw_name.replace('\\', "/");
        if allow_nested_zip && depth == 0 && norm_name.to_ascii_lowercase().ends_with(".zip") {
            extract_zip_inner(
                &buf,
                false,
                depth + 1,
                total_bytes,
                total_entries,
                out,
            )?;
        } else {
            out.push((norm_name, buf));
        }
    }
    Ok(())
}

/// Read an explicit local file safely (no symlink follow, bounded size).
pub(crate) fn read_local_import_file(path: &Path) -> StoreResult<Vec<u8>> {
    if !path.is_absolute() {
        return Err(KbInvalidInput);
    }
    let meta = fs::symlink_metadata(path).map_err(|_| KbInvalidInput)?;
    if metadata_is_link_like(&meta) || !meta.is_file() {
        return Err(KbInvalidInput);
    }
    if meta.len() > MAX_ADAPTER_TOTAL_BYTES as u64 {
        return Err(KbLimitExceeded);
    }
    let file = open_regular_file_no_follow(path, "source adapter import")
        .map_err(|_| KbInvalidInput)?;
    let mut data = Vec::new();
    file.take((MAX_ADAPTER_TOTAL_BYTES + 1) as u64)
        .read_to_end(&mut data)
        .map_err(|_| KbStoreUnavailable)?;
    if data.len() > MAX_ADAPTER_TOTAL_BYTES {
        return Err(KbLimitExceeded);
    }
    Ok(data)
}

/// RFC 4180 CSV parser supporting quoted fields, embedded newlines, and escaped `""`.
pub(crate) fn parse_csv_rows(input: &str) -> Vec<Vec<String>> {
    let text = input.trim_start_matches('\u{feff}');
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(c);
            }
        } else {
            match c {
                '"' if field.is_empty() => {
                    in_quotes = true;
                }
                ',' => {
                    row.push(std::mem::take(&mut field));
                }
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    row.push(std::mem::take(&mut field));
                    if row.iter().any(|cell| !cell.trim().is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                '\n' => {
                    row.push(std::mem::take(&mut field));
                    if row.iter().any(|cell| !cell.trim().is_empty()) {
                        rows.push(std::mem::take(&mut row));
                    } else {
                        row.clear();
                    }
                }
                _ => field.push(c),
            }
        }
    }
    if !field.is_empty() || !row.is_empty() {
        row.push(field);
        if row.iter().any(|cell| !cell.trim().is_empty()) {
            rows.push(row);
        }
    }
    rows
}

/// Parse plain local files (`.md`, `.txt`, `.json`, `.csv`, e.g., manual WeChat Favorites exports).
pub(crate) fn parse_local_folder_file(
    rel_path: &str,
    bytes: &[u8],
    mtime_ms: i64,
) -> AdapterBatch {
    let mut batch = AdapterBatch::default();
    let Ok(raw_text) = std::str::from_utf8(bytes) else {
        batch.diagnostics.push(AdapterDiagnostic {
            code: "invalid_utf8".into(),
            file_name: rel_path.to_owned(),
            reason: "file is not valid utf-8 text".into(),
        });
        return batch;
    };
    let text = raw_text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return batch;
    }
    let file_name = Path::new(rel_path)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(rel_path);
    let title = text
        .lines()
        .find_map(|l| l.trim().strip_prefix("# ").map(str::trim))
        .filter(|s| !s.is_empty())
        .unwrap_or(file_name)
        .chars()
        .take(120)
        .collect::<String>();

    let markdown = if rel_path.to_ascii_lowercase().ends_with(".csv") {
        let rows = parse_csv_rows(text);
        csv_rows_to_markdown(&title, &rows)
    } else {
        format!("# {title}\n\n{text}")
    };

    batch.items.push(AdaptedItem {
        feed: "local_folder".into(),
        external_id: safe_owner_id(&format!("file_{}", sha256_hex(rel_path.as_bytes()))),
        revision: 1,
        title,
        markdown,
        occurred_at_ms: if mtime_ms > 0 {
            mtime_ms
        } else {
            Utc::now().timestamp_millis()
        },
    });
    batch
}

pub(crate) fn csv_rows_to_markdown(title: &str, rows: &[Vec<String>]) -> String {
    if rows.is_empty() {
        return format!("# {title}\n");
    }
    let header = &rows[0];
    let cols = header.len().max(1);
    let mut out = format!("# {title}\n\n| ");
    for c in 0..cols {
        let cell = header.get(c).map(String::as_str).unwrap_or("").replace('|', "\\|").replace('\n', " ");
        out.push_str(cell.trim());
        out.push_str(" | ");
    }
    out.push_str("\n| ");
    for _ in 0..cols {
        out.push_str("--- | ");
    }
    out.push('\n');
    for r in rows.iter().skip(1) {
        out.push_str("| ");
        for c in 0..cols {
            let cell = r.get(c).map(String::as_str).unwrap_or("").replace('|', "\\|").replace('\n', " ");
            out.push_str(cell.trim());
            out.push_str(" | ");
        }
        out.push('\n');
    }
    out
}

/// Persist adapted items idempotently into the Pool via `MemoryIngestGateway::submit_source_item`.
/// Returns `(added, updated, unchanged, source_ids)`.
pub(crate) fn persist_adapted_items(
    store: &KnowledgeStore,
    items: &[AdaptedItem],
) -> StoreResult<(usize, usize, usize, Vec<String>)> {
    let (protected, locked, _) = crate::privacy::vault_status();
    if protected && locked {
        return Err(KbAccessDenied);
    }
    store.ensure_pool()?;

    let mut by_feed: BTreeMap<String, BTreeMap<String, crate::knowledge::store::pool::ProjectedEntry>> =
        BTreeMap::new();
    let mut added = 0usize;
    let mut updated = 0usize;
    let mut unchanged = 0usize;
    let mut source_ids = Vec::new();

    for item in items {
        let existing_map = match by_feed.get(&item.feed) {
            Some(m) => m,
            None => {
                let m = store.projected_entries(&item.feed)?;
                by_feed.insert(item.feed.clone(), m);
                by_feed.get(&item.feed).expect("just inserted")
            }
        };

        let clamped = clamp_projected_markdown(&item.markdown, "[truncated]");
        let projected = crate::privacy::project(&clamped);
        let projected_hash = sha256_hex(projected.as_bytes());
        let owner_id = safe_owner_id(&item.external_id);

        if let Some(prev) = existing_map.get(&owner_id) {
            if prev.content_hash.as_deref() == Some(projected_hash.as_str()) {
                unchanged += 1;
                source_ids.push(prev.source_id.clone());
                continue;
            }
            let next_rev = prev.revision.max(item.revision).saturating_add(1);
            let owner = SourceOwner {
                kind: item.feed.clone(),
                id: owner_id.clone(),
                revision: next_rev,
            };
            if let Some(src) = MemoryIngestGateway::submit_source_item(
                store,
                &item.feed,
                Some(&prev.source_id),
                owner,
                &item.title,
                &clamped,
                item.occurred_at_ms,
            )? {
                updated += 1;
                source_ids.push(src.id.clone());
                if let Some(map) = by_feed.get_mut(&item.feed) {
                    map.insert(
                        owner_id,
                        crate::knowledge::store::pool::ProjectedEntry {
                            source_id: src.id,
                            revision: next_rev,
                            content_hash: src.facts.content_hash,
                        },
                    );
                }
            }
        } else {
            let owner = SourceOwner {
                kind: item.feed.clone(),
                id: owner_id.clone(),
                revision: item.revision.max(1),
            };
            if let Some(src) = MemoryIngestGateway::submit_source_item(
                store,
                &item.feed,
                None,
                owner,
                &item.title,
                &clamped,
                item.occurred_at_ms,
            )? {
                added += 1;
                source_ids.push(src.id.clone());
                if let Some(map) = by_feed.get_mut(&item.feed) {
                    map.insert(
                        owner_id,
                        crate::knowledge::store::pool::ProjectedEntry {
                            source_id: src.id,
                            revision: item.revision.max(1),
                            content_hash: src.facts.content_hash,
                        },
                    );
                }
            }
        }
    }

    Ok((added, updated, unchanged, source_ids))
}

/// Unified entry point for `cmd_memory_source_import` / `memory_center("source_import")`.
pub(crate) fn import_source(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    let source_id = req["sourceId"]
        .as_str()
        .filter(|s| matches!(*s, "calendar" | "readwise" | "notion" | "local_folder"))
        .ok_or(KbInvalidInput)?;

    let (file_name, bytes) = if let Some(fp) = req["filePath"].as_str().filter(|s| !s.is_empty()) {
        let p = Path::new(fp);
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("import.bin")
            .to_owned();
        (name, read_local_import_file(p)?)
    } else if let Some(b64) = req["zipBase64"].as_str().filter(|s| !s.is_empty()) {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|_| KbInvalidInput)?;
        if decoded.len() > MAX_ADAPTER_TOTAL_BYTES {
            return Err(KbLimitExceeded);
        }
        let name = req["fileName"]
            .as_str()
            .unwrap_or("export.zip")
            .to_owned();
        (name, decoded)
    } else if let Some(text) = req["text"].as_str().filter(|s| !s.trim().is_empty()) {
        if text.len() > MAX_ADAPTER_FILE_BYTES {
            return Err(KbLimitExceeded);
        }
        let default_name = match source_id {
            "calendar" => "calendar.ics",
            "readwise" => "readwise.csv",
            "notion" => "notion.md",
            _ => "note.md",
        };
        let name = req["fileName"].as_str().unwrap_or(default_name).to_owned();
        (name, text.as_bytes().to_vec())
    } else {
        return Err(KbInvalidInput);
    };

    let batch = parse_for_source(source_id, &file_name, &bytes, Utc::now().timestamp_millis())?;
    let (added, updated, unchanged, source_ids) = persist_adapted_items(store, &batch.items)?;

    Ok(json!({
        "sourceId": source_id,
        "added": added,
        "updated": updated,
        "unchanged": unchanged,
        "total": batch.items.len(),
        "sourceIds": source_ids,
        "diagnostics": batch.diagnostics,
    }))
}

pub(crate) fn parse_for_source(
    source_id: &str,
    file_name: &str,
    bytes: &[u8],
    mtime_ms: i64,
) -> StoreResult<AdapterBatch> {
    match source_id {
        "calendar" => calendar::parse_ics_bytes(file_name, bytes),
        "readwise" => readwise::parse_readwise_bytes(file_name, bytes),
        "notion" => notion::parse_notion_bytes(file_name, bytes),
        "local_folder" => Ok(parse_local_folder_file(file_name, bytes, mtime_ms)),
        _ => Err(KbInvalidInput),
    }
}
