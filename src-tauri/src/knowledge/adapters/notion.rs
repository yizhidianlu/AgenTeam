//! Notion official export adapter (Markdown & CSV `.zip`, 1-level nested `.zip`, or single files).
//! - Extracts and strips trailing 32-char lowercase hex Page/Database IDs for stable idempotent identity
//! - Converts `.csv` database exports into readable Markdown tables
//! - Strictly ignores `.html` files (never renders or executes)

use std::path::Path;

use chrono::Utc;

use super::{
    csv_rows_to_markdown, extract_zip_files, parse_csv_rows, sha256_hex, AdaptedItem, AdapterBatch,
    AdapterDiagnostic,
};
use crate::knowledge::store::StoreResult;

/// Extract `(clean_title, Option<32-hex page_id>)` from a Notion export file stem.
/// Example: `"产品路线图 a1b2c3d4e5f60123456789abcdef0123"` -> `("产品路线图", Some("a1b2c3d4e5f60123456789abcdef0123"))`.
fn extract_notion_id_and_title(stem: &str) -> (String, Option<String>) {
    let trimmed = stem.trim();
    if let Some((prefix, suffix)) = trimmed.rsplit_once(' ') {
        if suffix.len() == 32
            && suffix
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        {
            let clean = prefix.trim();
            let title = if clean.is_empty() { suffix } else { clean };
            return (title.to_owned(), Some(suffix.to_owned()));
        }
    }
    (trimmed.to_owned(), None)
}

fn parse_notion_single(rel_path: &str, bytes: &[u8]) -> AdapterBatch {
    let mut batch = AdapterBatch::default();
    let lower = rel_path.to_ascii_lowercase();
    // Explicitly ignore HTML exports (never render or execute) and binary assets
    if lower.ends_with(".html") || lower.ends_with(".htm") {
        return batch;
    }
    if !(lower.ends_with(".md") || lower.ends_with(".csv")) {
        return batch;
    }
    let Ok(raw_text) = std::str::from_utf8(bytes) else {
        batch.diagnostics.push(AdapterDiagnostic {
            code: "invalid_utf8".into(),
            file_name: rel_path.to_owned(),
            reason: "notion file is not valid utf-8".into(),
        });
        return batch;
    };
    let text = raw_text.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return batch;
    }

    let stem = Path::new(rel_path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Notion Page");
    let (clean_title, page_id) = extract_notion_id_and_title(stem);
    let external_id = match page_id {
        Some(pid) => format!("notion_{pid}"),
        None => format!("notion_{}", &sha256_hex(rel_path.to_lowercase().as_bytes())[..32]),
    };

    let markdown = if lower.ends_with(".csv") {
        let rows = parse_csv_rows(text);
        csv_rows_to_markdown(&clean_title, &rows)
    } else if text.starts_with("# ") {
        text.to_owned()
    } else {
        format!("# {clean_title}\n\n{text}")
    };

    batch.items.push(AdaptedItem {
        feed: "notion".into(),
        external_id,
        revision: 1,
        title: clean_title.chars().take(120).collect(),
        markdown,
        occurred_at_ms: Utc::now().timestamp_millis(),
    });
    batch
}

pub(crate) fn parse_notion_bytes(file_name: &str, bytes: &[u8]) -> StoreResult<AdapterBatch> {
    let mut batch = AdapterBatch::default();
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".zip") {
        let files = extract_zip_files(bytes, true)?;
        for (name, data) in files {
            let sub = parse_notion_single(&name, &data);
            batch.items.extend(sub.items);
            batch.diagnostics.extend(sub.diagnostics);
        }
        return Ok(batch);
    }
    Ok(parse_notion_single(file_name, bytes))
}
