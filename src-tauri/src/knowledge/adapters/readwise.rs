//! Readwise official export adapter (`.csv`, `.json`, `.md`, `.zip`).
//! Aggregates highlights by book/document with stable external IDs for idempotent updates.

use std::collections::BTreeMap;

use chrono::Utc;
use serde_json::Value;

use super::{
    extract_zip_files, parse_csv_rows, sha256_hex, AdaptedItem, AdapterBatch, AdapterDiagnostic,
};
use crate::knowledge::store::StoreResult;

#[derive(Default)]
struct ReadwiseBook {
    external_id: String,
    title: String,
    author: String,
    url: String,
    highlights: Vec<ReadwiseHighlight>,
    latest_ms: i64,
}

struct ReadwiseHighlight {
    text: String,
    note: String,
    location: String,
    highlighted_at: String,
}

fn parse_ts(raw: &str) -> i64 {
    let trimmed = raw.trim();
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        return dt.timestamp_millis();
    }
    if let Ok(d) = chrono::NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        if let Some(dt) = d.and_hms_opt(0, 0, 0) {
            return dt.and_utc().timestamp_millis();
        }
    }
    0
}

fn book_to_item(book: ReadwiseBook) -> AdaptedItem {
    let mut md = format!("# {}\n\n", book.title);
    if !book.author.is_empty() {
        md.push_str(&format!("- Author: {}\n", book.author));
    }
    if !book.url.is_empty() {
        md.push_str(&format!("- URL: {}\n", book.url));
    }
    md.push('\n');
    for hl in &book.highlights {
        md.push_str(&format!("> {}\n", hl.text.replace('\n', "\n> ")));
        let mut meta_parts = Vec::new();
        if !hl.location.is_empty() {
            meta_parts.push(format!("Location: {}", hl.location));
        }
        if !hl.highlighted_at.is_empty() {
            meta_parts.push(hl.highlighted_at.clone());
        }
        if !meta_parts.is_empty() {
            md.push_str(&format!("  ({})", meta_parts.join(" · ")));
            md.push('\n');
        }
        if !hl.note.is_empty() {
            md.push_str(&format!("Note: {}\n", hl.note));
        }
        md.push('\n');
    }
    AdaptedItem {
        feed: "readwise".into(),
        external_id: book.external_id,
        revision: 1,
        title: book.title.chars().take(120).collect(),
        markdown: md,
        occurred_at_ms: if book.latest_ms > 0 {
            book.latest_ms
        } else {
            Utc::now().timestamp_millis()
        },
    }
}

fn parse_readwise_csv(file_name: &str, text: &str, batch: &mut AdapterBatch) {
    let rows = parse_csv_rows(text);
    if rows.len() < 2 {
        return;
    }
    let headers: Vec<String> = rows[0]
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .collect();
    let col = |names: &[&str]| -> Option<usize> {
        headers
            .iter()
            .position(|h| names.iter().any(|n| h == n))
    };

    let idx_hl = col(&["highlight", "text", "content"]);
    let idx_title = col(&["book title", "title"]);
    let idx_author = col(&["book author", "author"]);
    let idx_book_id = col(&["amazon book id", "book id", "document id"]);
    let idx_note = col(&["note"]);
    let idx_loc = col(&["location"]);
    let idx_at = col(&["highlighted at", "date", "created at"]);
    let idx_url = col(&["url", "source url"]);

    let Some(hl_col) = idx_hl else {
        batch.diagnostics.push(AdapterDiagnostic {
            code: "missing_highlight_column".into(),
            file_name: file_name.to_owned(),
            reason: "csv header lacks Highlight column".into(),
        });
        return;
    };

    let mut books: BTreeMap<String, ReadwiseBook> = BTreeMap::new();
    for row in rows.iter().skip(1) {
        let hl_text = row.get(hl_col).map(|s| s.trim()).unwrap_or("");
        if hl_text.is_empty() {
            continue;
        }
        let title = idx_title
            .and_then(|i| row.get(i))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .unwrap_or("Readwise Highlights");
        let author = idx_author
            .and_then(|i| row.get(i))
            .map(|s| s.trim())
            .unwrap_or("");
        let raw_book_id = idx_book_id
            .and_then(|i| row.get(i))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty());
        let key = match raw_book_id {
            Some(id) => format!("rw_{}", &sha256_hex(id.as_bytes())[..32]),
            None => format!(
                "rw_{}",
                &sha256_hex(format!("{}|{}", title.to_lowercase(), author.to_lowercase()).as_bytes())[..32]
            ),
        };
        let at_str = idx_at
            .and_then(|i| row.get(i))
            .map(|s| s.trim())
            .unwrap_or("");
        let at_ms = parse_ts(at_str);

        let entry = books.entry(key.clone()).or_insert_with(|| ReadwiseBook {
            external_id: key,
            title: title.to_owned(),
            author: author.to_owned(),
            url: idx_url
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_owned())
                .unwrap_or_default(),
            highlights: Vec::new(),
            latest_ms: at_ms,
        });
        if at_ms > entry.latest_ms {
            entry.latest_ms = at_ms;
        }
        entry.highlights.push(ReadwiseHighlight {
            text: hl_text.to_owned(),
            note: idx_note
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_owned())
                .unwrap_or_default(),
            location: idx_loc
                .and_then(|i| row.get(i))
                .map(|s| s.trim().to_owned())
                .unwrap_or_default(),
            highlighted_at: at_str.to_owned(),
        });
    }

    for (_, book) in books {
        batch.items.push(book_to_item(book));
    }
}

fn parse_readwise_json(file_name: &str, text: &str, batch: &mut AdapterBatch) {
    let Ok(val) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) else {
        batch.diagnostics.push(AdapterDiagnostic {
            code: "corrupt_json".into(),
            file_name: file_name.to_owned(),
            reason: "failed to parse readwise json".into(),
        });
        return;
    };

    let list: Vec<&Value> = if let Some(arr) = val.as_array() {
        arr.iter().collect()
    } else if let Some(arr) = val
        .get("results")
        .or_else(|| val.get("books"))
        .or_else(|| val.get("highlights"))
        .and_then(Value::as_array)
    {
        arr.iter().collect()
    } else {
        vec![&val]
    };

    let mut books: BTreeMap<String, ReadwiseBook> = BTreeMap::new();
    for item in list {
        if let Some(hls) = item.get("highlights").and_then(Value::as_array) {
            let title = item["title"]
                .as_str()
                .or_else(|| item["book_title"].as_str())
                .unwrap_or("Readwise Book");
            let author = item["author"].as_str().unwrap_or("");
            let id_seed = item["user_book_id"]
                .as_i64()
                .map(|n| n.to_string())
                .or_else(|| item["id"].as_str().map(str::to_owned))
                .unwrap_or_else(|| format!("{}|{}", title.to_lowercase(), author.to_lowercase()));
            let key = format!("rw_{}", &sha256_hex(id_seed.as_bytes())[..32]);
            let entry = books.entry(key.clone()).or_insert_with(|| ReadwiseBook {
                external_id: key,
                title: title.to_owned(),
                author: author.to_owned(),
                url: item["source_url"].as_str().unwrap_or("").to_owned(),
                highlights: Vec::new(),
                latest_ms: 0,
            });
            for h in hls {
                let Some(t) = h["text"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let at_str = h["highlighted_at"].as_str().unwrap_or("");
                let at_ms = parse_ts(at_str);
                if at_ms > entry.latest_ms {
                    entry.latest_ms = at_ms;
                }
                entry.highlights.push(ReadwiseHighlight {
                    text: t.to_owned(),
                    note: h["note"].as_str().unwrap_or("").trim().to_owned(),
                    location: h["location"]
                        .as_i64()
                        .map(|n| n.to_string())
                        .or_else(|| h["location"].as_str().map(str::to_owned))
                        .unwrap_or_default(),
                    highlighted_at: at_str.to_owned(),
                });
            }
        } else if let Some(t) = item["text"]
            .as_str()
            .or_else(|| item["highlight"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let title = item["book_title"]
                .as_str()
                .or_else(|| item["title"].as_str())
                .unwrap_or("Readwise Highlights");
            let author = item["author"].as_str().unwrap_or("");
            let key = format!(
                "rw_{}",
                &sha256_hex(format!("{}|{}", title.to_lowercase(), author.to_lowercase()).as_bytes())[..32]
            );
            let at_str = item["highlighted_at"].as_str().unwrap_or("");
            let at_ms = parse_ts(at_str);
            let entry = books.entry(key.clone()).or_insert_with(|| ReadwiseBook {
                external_id: key,
                title: title.to_owned(),
                author: author.to_owned(),
                url: item["url"].as_str().unwrap_or("").to_owned(),
                highlights: Vec::new(),
                latest_ms: at_ms,
            });
            if at_ms > entry.latest_ms {
                entry.latest_ms = at_ms;
            }
            entry.highlights.push(ReadwiseHighlight {
                text: t.to_owned(),
                note: item["note"].as_str().unwrap_or("").trim().to_owned(),
                location: item["location"]
                    .as_i64()
                    .map(|n| n.to_string())
                    .or_else(|| item["location"].as_str().map(str::to_owned))
                    .unwrap_or_default(),
                highlighted_at: at_str.to_owned(),
            });
        }
    }

    for (_, book) in books {
        if !book.highlights.is_empty() {
            batch.items.push(book_to_item(book));
        }
    }
}

fn parse_readwise_md(file_name: &str, text: &str, batch: &mut AdapterBatch) {
    let trimmed = text.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return;
    }
    let title = trimmed
        .lines()
        .find_map(|l| l.trim().strip_prefix("# ").map(str::trim))
        .filter(|s| !s.is_empty())
        .unwrap_or(file_name)
        .to_owned();
    let key = format!(
        "rw_{}",
        &sha256_hex(format!("md|{}", title.to_lowercase()).as_bytes())[..32]
    );
    batch.items.push(AdaptedItem {
        feed: "readwise".into(),
        external_id: key,
        revision: 1,
        title: title.chars().take(120).collect(),
        markdown: trimmed.to_owned(),
        occurred_at_ms: Utc::now().timestamp_millis(),
    });
}

pub(crate) fn parse_readwise_bytes(file_name: &str, bytes: &[u8]) -> StoreResult<AdapterBatch> {
    let mut batch = AdapterBatch::default();
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".zip") {
        let files = extract_zip_files(bytes, true)?;
        for (name, data) in files {
            let sub = parse_readwise_single(&name, &data);
            batch.items.extend(sub.items);
            batch.diagnostics.extend(sub.diagnostics);
        }
        return Ok(batch);
    }
    Ok(parse_readwise_single(file_name, bytes))
}

fn parse_readwise_single(file_name: &str, bytes: &[u8]) -> AdapterBatch {
    let mut batch = AdapterBatch::default();
    let Ok(text) = std::str::from_utf8(bytes) else {
        batch.diagnostics.push(AdapterDiagnostic {
            code: "invalid_utf8".into(),
            file_name: file_name.to_owned(),
            reason: "readwise file is not valid utf-8".into(),
        });
        return batch;
    };
    let lower = file_name.to_ascii_lowercase();
    if lower.ends_with(".csv") {
        parse_readwise_csv(file_name, text, &mut batch);
    } else if lower.ends_with(".json") {
        parse_readwise_json(file_name, text, &mut batch);
    } else if lower.ends_with(".md") || lower.ends_with(".txt") {
        parse_readwise_md(file_name, text, &mut batch);
    }
    batch
}
