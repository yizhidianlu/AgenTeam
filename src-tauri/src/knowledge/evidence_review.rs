//! Deterministic evidence change audit & configurable periodic review schedule (Wave 3).
//!
//! Safety invariants:
//! - Zero LLM guessing, zero automatic rewriting of existing memory text.
//! - Distinguishes four factual states: `original_missing`, `evidence_changed`,
//!   `review_due`, and `source_removed`.
//! - Confirming `keep_valid` refreshes the `KbEvidenceLink` snapshot baseline and
//!   advances `nextReviewAtMs` while leaving the memory text byte-for-byte unchanged.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::*;
use crate::knowledge::kb_bridge::{
    evaluate_memory_evidence_status, load_evidence_links, KB_EVIDENCE_LINKS_FILE,
};
use crate::knowledge::types::KnowledgeErrorCode::{KbInvalidInput, KbNotFound};
use crate::workspace_files::path_safety::metadata_is_link_like;

const REVIEW_SCHEDULE_FILE: &str = "memory/review-schedule.json";
const MAX_INTERVAL_DAYS: u32 = 3650;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MemoryReviewEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_days: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_reviewed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_review_at_ms: Option<i64>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReviewSchedule {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_review_interval_days: Option<u32>,
    #[serde(default)]
    pub items: BTreeMap<String, MemoryReviewEntry>,
}

fn load_schedule(f: &StoreFiles) -> StoreResult<ReviewSchedule> {
    Ok(f.read_json(REVIEW_SCHEDULE_FILE)?.unwrap_or_default())
}

fn compute_next_review(
    base_ms: i64,
    entry_interval: Option<u32>,
    global_interval: Option<u32>,
) -> Option<i64> {
    let days = entry_interval.or(global_interval)?;
    Some(base_ms.saturating_add((days as i64).saturating_mul(DAY_MS)))
}

/// Lightweight summary for `bootstrap` (reads ONLY `review-schedule.json`, zero heavy scans).
pub(in crate::knowledge::store) fn review_summary(f: &StoreFiles) -> StoreResult<Value> {
    let schedule = load_schedule(f)?;
    let now = Utc::now().timestamp_millis();
    let due_scheduled = schedule
        .items
        .values()
        .filter(|e| e.next_review_at_ms.is_some_and(|next| now >= next))
        .count();
    Ok(json!({
        "globalReviewIntervalDays": schedule.global_review_interval_days,
        "scheduledItemCount": schedule.items.len(),
        "dueScheduledCount": due_scheduled,
    }))
}

impl KnowledgeStore {
    pub(crate) fn get_review_schedule(&self) -> StoreResult<Value> {
        self.locked(|f, _| {
            let schedule = load_schedule(f)?;
            serde_json::to_value(schedule).map_err(|_| KbInvalidInput)
        })
    }

    pub(crate) fn set_review_schedule(&self, req: &Value) -> StoreResult<Value> {
        self.locked(|f, _| {
            let mut schedule = load_schedule(f)?;
            let now = Utc::now().timestamp_millis();

            if let Some(global_val) = req.get("globalReviewIntervalDays") {
                if global_val.is_null() {
                    schedule.global_review_interval_days = None;
                } else {
                    let days = global_val
                        .as_u64()
                        .and_then(|n| u32::try_from(n).ok())
                        .filter(|&d| (1..=MAX_INTERVAL_DAYS).contains(&d))
                        .ok_or(KbInvalidInput)?;
                    schedule.global_review_interval_days = Some(days);
                }
            }

            if let Some(entry_id) = req["entryId"]
                .as_str()
                .or_else(|| req["id"].as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let item = schedule.items.entry(entry_id.to_owned()).or_default();
                if let Some(iv) = req.get("intervalDays") {
                    if iv.is_null() {
                        item.interval_days = None;
                    } else {
                        let days = iv
                            .as_u64()
                            .and_then(|n| u32::try_from(n).ok())
                            .filter(|&d| (1..=MAX_INTERVAL_DAYS).contains(&d))
                            .ok_or(KbInvalidInput)?;
                        item.interval_days = Some(days);
                    }
                }
                if let Some(explicit_next) = req["nextReviewAtMs"].as_i64() {
                    item.next_review_at_ms = Some(explicit_next);
                } else {
                    let base = item.last_reviewed_at_ms.unwrap_or(now);
                    item.next_review_at_ms = compute_next_review(
                        base,
                        item.interval_days,
                        schedule.global_review_interval_days,
                    );
                }
            }

            f.write_json(REVIEW_SCHEDULE_FILE, &schedule)?;
            serde_json::to_value(schedule).map_err(|_| KbInvalidInput)
        })
    }

    /// Deterministic full evidence audit over active catalog memories.
    /// Never calls an LLM and never modifies memory text.
    pub(crate) fn memory_evidence_audit(&self, req: &Value) -> StoreResult<Value> {
        let owner_filter = req["owner"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all");
        let reason_filter = req["reason"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all");

        self.locked(|f, registry| {
            let catalog = f.snapshot()?;
            let links_map = load_evidence_links(f)?;
            let schedule = load_schedule(f)?;
            let now = Utc::now().timestamp_millis();

            let mut items = Vec::new();
            let mut total_scanned = 0usize;
            let mut count_missing = 0usize;
            let mut count_changed = 0usize;
            let mut count_due = 0usize;
            let mut count_removed = 0usize;

            for (id, e) in &catalog.entries {
                if !e.live() {
                    continue;
                }
                let owner = e
                    .scopes
                    .iter()
                    .next()
                    .map(|s| s.replacen("project:", "team:", 1))
                    .unwrap_or_else(|| "unassigned".into());
                if let Some(filter) = owner_filter {
                    if owner != filter {
                        continue;
                    }
                }

                let (title, removed_flag, created_at_ms) = if let Some(d) = catalog.derived.get(id)
                {
                    if !d.valid(f, &catalog)? {
                        continue;
                    }
                    (d.text.chars().take(60).collect::<String>(), d.evidence_removed, d.at)
                } else {
                    let Ok(src) = f.require_source(&e.home, id) else {
                        continue;
                    };
                    let at = src.provenance.as_ref().map_or(0, |p| p.occurred_at_ms);
                    (src.display_title().to_owned(), false, at)
                };

                total_scanned += 1;

                let (evidence_refs, base_status) =
                    evaluate_memory_evidence_status(f, registry, id, removed_flag, &links_map);

                let mut reasons: Vec<&'static str> = Vec::new();
                match base_status.as_str() {
                    "original_missing" => reasons.push("original_missing"),
                    "evidence_changed" => reasons.push("evidence_changed"),
                    "source_removed" => reasons.push("source_removed"),
                    _ => {}
                }

                // Check periodic review schedule
                let sched_entry = schedule.items.get(id);
                let last_reviewed = sched_entry.and_then(|s| s.last_reviewed_at_ms);
                let next_review = sched_entry.and_then(|s| s.next_review_at_ms).or_else(|| {
                    let base = last_reviewed.unwrap_or(created_at_ms);
                    if base > 0 {
                        compute_next_review(
                            base,
                            sched_entry.and_then(|s| s.interval_days),
                            schedule.global_review_interval_days,
                        )
                    } else {
                        None
                    }
                });
                if let Some(due_at) = next_review {
                    if now >= due_at {
                        reasons.push("review_due");
                    }
                }

                if reasons.is_empty() {
                    continue;
                }

                let primary_status = reasons[0];
                if reasons.contains(&"original_missing") {
                    count_missing += 1;
                }
                if reasons.contains(&"evidence_changed") {
                    count_changed += 1;
                }
                if reasons.contains(&"review_due") {
                    count_due += 1;
                }
                if reasons.contains(&"source_removed") {
                    count_removed += 1;
                }

                if let Some(rf) = reason_filter {
                    if !reasons.contains(&rf) {
                        continue;
                    }
                }

                items.push(json!({
                    "id": id,
                    "title": title,
                    "owner": owner,
                    "status": primary_status,
                    "reasons": reasons,
                    "evidenceRefs": evidence_refs,
                    "lastReviewedAtMs": last_reviewed,
                    "nextReviewAtMs": next_review,
                }));
            }

            Ok(json!({
                "items": items,
                "counts": {
                    "totalScanned": total_scanned,
                    "needsAttention": items.len(),
                    "originalMissing": count_missing,
                    "evidenceChanged": count_changed,
                    "reviewDue": count_due,
                    "sourceRemoved": count_removed,
                }
            }))
        })
    }

    /// Confirm an evidence review for one memory entry (`decision: "keep_valid"`).
    /// Refreshes `KbEvidenceLink` baseline & `nextReviewAtMs` while keeping memory text untouched.
    pub(crate) fn memory_confirm_evidence_review(&self, req: &Value) -> StoreResult<Value> {
        let entry_id = req["id"]
            .as_str()
            .or_else(|| req["entryId"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(KbInvalidInput)?;
        let decision = req["decision"].as_str().unwrap_or("keep_valid");
        if decision != "keep_valid" {
            return Err(KbInvalidInput);
        }

        self.locked(|f, registry| {
            let catalog = f.snapshot()?;
            if !catalog.entries.contains_key(entry_id) {
                return Err(KbNotFound);
            }

            let now = Utc::now().timestamp_millis();

            // 1. Refresh KbEvidenceLink snapshots (and linked source stored fingerprint if needed)
            //    WITHOUT touching memory text.
            let mut links_map = load_evidence_links(f)?;
            if let Some(links) = links_map.get_mut(entry_id) {
                for link in links.iter_mut() {
                    if !registry.contains(&link.kb_id) {
                        continue;
                    }
                    let Ok(kb) = f.read_kb(&link.kb_id) else {
                        continue;
                    };
                    let home_kb = if f.read_record(&link.kb_id, &link.source_id)?.is_some() {
                        link.kb_id.clone()
                    } else if let Some(pool) = f.pool_in(registry)? {
                        if f.read_record(&pool.id, &link.source_id)?
                            .is_some_and(|r| kb.scope.includes(&r.source))
                        {
                            pool.id
                        } else {
                            continue;
                        }
                    } else {
                        continue;
                    };

                    if let Some(mut rec) = f.read_record(&home_kb, &link.source_id)? {
                        // If linked file exists on disk with an updated mtime/size, align its
                        // stored fingerprint so freshness returns to "ready" after user confirmation.
                        if let Some(ref cur_path) = rec.source.facts.current_path {
                            let p = Path::new(cur_path);
                            if let Ok(meta) = fs::symlink_metadata(p) {
                                if !metadata_is_link_like(&meta) && meta.is_file() {
                                    let mtime_ms = meta
                                        .modified()
                                        .ok()
                                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                        .map_or(0, |d| d.as_millis() as i64);
                                    rec.source.facts.file_fingerprint =
                                        Some(crate::knowledge::store::SourceFingerprint {
                                            size: meta.len(),
                                            mtime_ms,
                                        });
                                    let _ = f.write_json(
                                        &format!("{home_kb}/sources/{}/source.json", link.source_id),
                                        &rec,
                                    );
                                }
                            }
                        }
                        link.source_content_hash = rec.source.facts.content_hash.clone();
                        link.source_original_sha256 =
                            rec.linked.as_ref().map(|l| l.original_sha256.clone());
                        link.source_fingerprint = rec
                            .source
                            .facts
                            .file_fingerprint
                            .as_ref()
                            .map(|fp| format!("{}:{}", fp.size, fp.mtime_ms));
                        link.captured_at_ms = now;
                    }
                }
                f.write_json(KB_EVIDENCE_LINKS_FILE, &links_map)?;
            }

            // 2. Update review schedule entry
            let mut schedule = load_schedule(f)?;
            let sched_item = schedule.items.entry(entry_id.to_owned()).or_default();
            sched_item.last_reviewed_at_ms = Some(now);
            sched_item.next_review_at_ms = compute_next_review(
                now,
                sched_item.interval_days,
                schedule.global_review_interval_days,
            );
            let next_review_at_ms = sched_item.next_review_at_ms;
            f.write_json(REVIEW_SCHEDULE_FILE, &schedule)?;

            let removed_flag = catalog
                .derived
                .get(entry_id)
                .is_some_and(|d| d.evidence_removed);
            let (evidence_refs, status) =
                evaluate_memory_evidence_status(f, registry, entry_id, removed_flag, &links_map);

            Ok(json!({
                "id": entry_id,
                "decision": decision,
                "status": status,
                "evidenceRefs": evidence_refs,
                "lastReviewedAtMs": now,
                "nextReviewAtMs": next_review_at_ms,
            }))
        })
    }
}
