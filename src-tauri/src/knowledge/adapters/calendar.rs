//! RFC 5545 iCalendar (`.ics`) parser.
//! - Unfolds continuation lines (`CRLF`/`LF` followed by single SPACE or HTAB)
//! - Unescapes `\n`/`\N`, `\,`, `\;`, `\\`
//! - Parses `VEVENT` fields (`UID`, `SUMMARY`, `DTSTART`, `DTEND`, `LOCATION`,
//!   `ORGANIZER`, `ATTENDEE`, `DESCRIPTION`, `SEQUENCE`, `LAST-MODIFIED`)
//! - Stable identity `(calendar, UID)` (fallback `sha256(SUMMARY + DTSTART)`) with `SEQUENCE` revision.

use chrono::{NaiveDate, NaiveDateTime, Utc};

use super::{sha256_hex, AdaptedItem, AdapterBatch, AdapterDiagnostic};
use crate::knowledge::store::StoreResult;

fn unfold_ical_lines(input: &str) -> Vec<String> {
    let normalized = input.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let mut lines: Vec<String> = Vec::new();
    for raw_line in normalized.split('\n') {
        if let Some(rest) = raw_line.strip_prefix(' ').or_else(|| raw_line.strip_prefix('\t')) {
            if let Some(last) = lines.last_mut() {
                last.push_str(rest);
                continue;
            }
        }
        lines.push(raw_line.to_owned());
    }
    lines
}

fn unescape_ical_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n' | 'N') => out.push('\n'),
                Some(',') => out.push(','),
                Some(';') => out.push(';'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn parse_ical_datetime_ms(value: &str) -> Option<i64> {
    let v = value.trim();
    if let Some(utc_str) = v.strip_suffix('Z') {
        if let Ok(dt) = NaiveDateTime::parse_from_str(utc_str, "%Y%m%dT%H%M%S") {
            return Some(dt.and_utc().timestamp_millis());
        }
    }
    if let Ok(dt) = NaiveDateTime::parse_from_str(v, "%Y%m%dT%H%M%S") {
        return Some(dt.and_utc().timestamp_millis());
    }
    if let Ok(d) = NaiveDate::parse_from_str(v, "%Y%m%d") {
        return d.and_hms_opt(0, 0, 0).map(|dt| dt.and_utc().timestamp_millis());
    }
    None
}

#[derive(Default)]
struct VEvent {
    uid: Option<String>,
    summary: Option<String>,
    dtstart_raw: Option<String>,
    dtend_raw: Option<String>,
    location: Option<String>,
    organizer: Option<String>,
    attendees: Vec<String>,
    description: Option<String>,
    sequence: u64,
    last_modified: Option<String>,
}

pub(crate) fn parse_ics_bytes(file_name: &str, bytes: &[u8]) -> StoreResult<AdapterBatch> {
    let mut batch = AdapterBatch::default();
    let Ok(text) = std::str::from_utf8(bytes) else {
        batch.diagnostics.push(AdapterDiagnostic {
            code: "invalid_utf8".into(),
            file_name: file_name.to_owned(),
            reason: "calendar file is not valid utf-8".into(),
        });
        return Ok(batch);
    };

    let lines = unfold_ical_lines(text);
    let mut in_event = false;
    let mut current = VEvent::default();

    for line in lines {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("BEGIN:VEVENT") {
            in_event = true;
            current = VEvent::default();
            continue;
        }
        if trimmed.eq_ignore_ascii_case("END:VEVENT") {
            if in_event {
                if let Some(item) = finalize_event(&current) {
                    batch.items.push(item);
                }
            }
            in_event = false;
            continue;
        }
        if !in_event {
            continue;
        }
        let Some((lhs, rhs)) = line.split_once(':') else {
            continue;
        };
        let prop_name = lhs
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_uppercase();
        let val = rhs.trim();
        match prop_name.as_str() {
            "UID" => current.uid = Some(unescape_ical_text(val)),
            "SUMMARY" => current.summary = Some(unescape_ical_text(val)),
            "DTSTART" => current.dtstart_raw = Some(val.to_owned()),
            "DTEND" => current.dtend_raw = Some(val.to_owned()),
            "LOCATION" => current.location = Some(unescape_ical_text(val)),
            "ORGANIZER" => {
                let clean = val.strip_prefix("mailto:").or_else(|| val.strip_prefix("MAILTO:")).unwrap_or(val);
                current.organizer = Some(unescape_ical_text(clean));
            }
            "ATTENDEE" => {
                let clean = val.strip_prefix("mailto:").or_else(|| val.strip_prefix("MAILTO:")).unwrap_or(val);
                current.attendees.push(unescape_ical_text(clean));
            }
            "DESCRIPTION" => current.description = Some(unescape_ical_text(val)),
            "SEQUENCE" => {
                if let Ok(seq) = val.parse::<u64>() {
                    current.sequence = seq;
                }
            }
            "LAST-MODIFIED" => current.last_modified = Some(val.to_owned()),
            _ => {}
        }
    }

    Ok(batch)
}

fn finalize_event(ev: &VEvent) -> Option<AdaptedItem> {
    let summary = ev
        .summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Untitled Event");

    let dtstart_ms = ev
        .dtstart_raw
        .as_deref()
        .and_then(parse_ical_datetime_ms)
        .unwrap_or_else(|| Utc::now().timestamp_millis());

    let external_id = match ev.uid.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(uid) => format!("ics_{}", &sha256_hex(uid.as_bytes())[..32]),
        None => {
            let fallback = format!(
                "{}|{}",
                summary.to_lowercase(),
                ev.dtstart_raw.as_deref().unwrap_or("")
            );
            format!("ics_{}", &sha256_hex(fallback.as_bytes())[..32])
        }
    };

    let mut md = format!("# {summary}\n\n");
    if let Some(ref start) = ev.dtstart_raw {
        md.push_str(&format!("- Start: {start}\n"));
    }
    if let Some(ref end) = ev.dtend_raw {
        md.push_str(&format!("- End: {end}\n"));
    }
    if let Some(ref loc) = ev.location {
        if !loc.trim().is_empty() {
            md.push_str(&format!("- Location: {loc}\n"));
        }
    }
    if let Some(ref org) = ev.organizer {
        if !org.trim().is_empty() {
            md.push_str(&format!("- Organizer: {org}\n"));
        }
    }
    if !ev.attendees.is_empty() {
        md.push_str(&format!("- Attendees: {}\n", ev.attendees.join(", ")));
    }
    if let Some(ref desc) = ev.description {
        if !desc.trim().is_empty() {
            md.push_str(&format!("\n{desc}\n"));
        }
    }

    Some(AdaptedItem {
        feed: "calendar".into(),
        external_id,
        revision: ev.sequence.saturating_add(1),
        title: summary.chars().take(120).collect(),
        markdown: md,
        occurred_at_ms: dtstart_ms,
    })
}
