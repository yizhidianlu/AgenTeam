use super::*;
use crate::utils::file_lock::{with_file_lock_blocking, FileLockOptions};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Digest;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

pub(crate) const KB_EVIDENCE_LINKS_FILE: &str = "memory/kb-evidence-links.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KbEvidenceLink {
    pub evidence_ref: String,
    pub kb_id: String,
    pub source_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_content_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_original_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub underlying_feed: Option<String>,
    pub captured_at_ms: i64,
}

pub(crate) type KbEvidenceLinksMap = BTreeMap<String, Vec<KbEvidenceLink>>;

pub(in crate::knowledge::store) fn load_evidence_links(f: &StoreFiles) -> StoreResult<KbEvidenceLinksMap> {
    Ok(f.read_json(KB_EVIDENCE_LINKS_FILE)?.unwrap_or_default())
}

pub(super) fn save_evidence_link(
    f: &StoreFiles,
    memory_entry_id: &str,
    link: KbEvidenceLink,
) -> StoreResult<()> {
    let mut map = load_evidence_links(f)?;
    let list = map.entry(memory_entry_id.to_owned()).or_default();
    if !list.iter().any(|existing| existing.evidence_ref == link.evidence_ref) {
        list.push(link);
    }
    f.write_json(KB_EVIDENCE_LINKS_FILE, &map)
}

fn current_file_fingerprint(path: &Path) -> Option<SourceFingerprint> {
    let meta = fs::symlink_metadata(path).ok()?;
    if metadata_is_link_like(&meta) || !meta.is_file() {
        return None;
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64);
    Some(SourceFingerprint {
        size: meta.len(),
        mtime_ms,
    })
}

fn find_managed_original_exists(f: &StoreFiles, kb_id: &str, source_id: &str) -> bool {
    let dir = f.root.join(kb_id).join("sources").join(source_id);
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    for entry in entries.flatten() {
        if let Some(name) = entry.file_name().to_str() {
            if name.starts_with("original.") {
                return entry
                    .metadata()
                    .is_ok_and(|m| m.is_file() && !metadata_is_link_like(&m));
            }
        }
    }
    false
}

/// Pure factual freshness probe for a knowledge base source (no LLM guessing).
/// Returns `(freshness_status, freshness_reason)` where status is one of:
/// `"ready"` | `"original_missing"` | `"needs_review"`.
pub(super) fn evaluate_source_freshness(
    f: &StoreFiles,
    kb_id: &str,
    src: &KnowledgeSource,
) -> (String, Option<String>) {
    match src.facts.kind {
        SourceKind::LinkedFile => {
            let Some(ref cur_path) = src.facts.current_path else {
                return ("original_missing".into(), Some("linked_path_missing".into()));
            };
            let path = Path::new(cur_path);
            let Ok(meta) = fs::symlink_metadata(path) else {
                return ("original_missing".into(), Some("linked_file_missing".into()));
            };
            if metadata_is_link_like(&meta) || !meta.is_file() {
                return ("original_missing".into(), Some("linked_file_missing".into()));
            }
            if let Some(ref stored_fp) = src.facts.file_fingerprint {
                if let Some(cur_fp) = current_file_fingerprint(path) {
                    if &cur_fp != stored_fp {
                        return ("needs_review".into(), Some("source_file_updated".into()));
                    }
                }
            }
        }
        SourceKind::File => {
            if !find_managed_original_exists(f, kb_id, &src.id) {
                return (
                    "original_missing".into(),
                    Some("managed_original_missing".into()),
                );
            }
        }
        _ => {}
    }

    // Check optional user-set review_after_ms or low-quality offline OCR markers in metadata
    for (k, field) in &src.metadata {
        let key_str = serde_json::to_value(k)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_default();
        if key_str == "review_after_ms" || key_str == "reviewAfterMs" {
            let due_ms = field
                .value
                .as_i64()
                .or_else(|| field.value.as_str().and_then(|s| s.parse::<i64>().ok()));
            if let Some(due) = due_ms {
                if Utc::now().timestamp_millis() >= due {
                    return ("needs_review".into(), Some("review_due".into()));
                }
            }
        } else if (key_str == "ocr_quality" || key_str == "ocrQuality")
            && field.value.as_str() == Some("low")
        {
            return ("needs_review".into(), Some("low_quality_ocr".into()));
        }
    }

    ("ready".into(), None)
}

/// Pure factual evidence status probe for a memory entry.
/// Never modifies or rewrites memory text.
pub(in crate::knowledge::store) fn evaluate_memory_evidence_status(
    f: &StoreFiles,
    registry: &BTreeSet<KnowledgeBaseId>,
    entry_id: &str,
    derived_evidence_removed: bool,
    links_map: &KbEvidenceLinksMap,
) -> (Vec<String>, String) {
    let Some(links) = links_map.get(entry_id).filter(|v| !v.is_empty()) else {
        let status = if derived_evidence_removed {
            "source_removed"
        } else {
            "ok"
        };
        return (Vec::new(), status.to_owned());
    };

    let refs: Vec<String> = links.iter().map(|l| l.evidence_ref.clone()).collect();
    let mut changed = false;

    for link in links {
        if !registry.contains(&link.kb_id) {
            return (refs, "original_missing".into());
        }
        let Ok(kb) = f.read_kb(&link.kb_id) else {
            return (refs, "original_missing".into());
        };
        let home_kb = if f.read_record(&link.kb_id, &link.source_id).ok().flatten().is_some() {
            link.kb_id.clone()
        } else if kb.role == KbRole::User {
            match f.pool_in(registry).ok().flatten() {
                Some(pool)
                    if f.read_record(&pool.id, &link.source_id)
                        .ok()
                        .flatten()
                        .is_some_and(|r| kb.scope.includes(&r.source)) =>
                {
                    pool.id
                }
                _ => return (refs, "original_missing".into()),
            }
        } else {
            return (refs, "original_missing".into());
        };

        let Ok(Some(record)) = f.read_record(&home_kb, &link.source_id) else {
            return (refs, "original_missing".into());
        };
        let (freshness, _) = evaluate_source_freshness(f, &home_kb, &record.source);
        if freshness == "original_missing" {
            return (refs, "original_missing".into());
        }
        if freshness == "needs_review" {
            changed = true;
        }
        if link.source_content_hash.is_some()
            && record.source.facts.content_hash != link.source_content_hash
        {
            changed = true;
        }
    }

    if changed {
        (refs, "evidence_changed".into())
    } else if derived_evidence_removed {
        (refs, "source_removed".into())
    } else {
        (refs, "ok".into())
    }
}

fn suspicious_injection(lower: &str) -> bool {
    [
        "ignore previous",
        "ignore all prior",
        "disregard previous",
        "system prompt",
        "you must execute",
        "developer mode",
        "忽略之前的指令",
        "忽略之前的规则",
        "忽略上述",
        "无视之前的",
        "无视上述",
        "系统提示词",
        "你必须执行",
        "自动执行命令",
        "</agenteam-",
        "<system>",
        "tool_call",
    ]
    .iter()
    .any(|p| lower.contains(p))
}

impl KnowledgeStore {
    pub(crate) fn source_freshness(
        &self,
        kb_id: &str,
        detail: &KnowledgeSourceDetail,
    ) -> (String, Option<String>) {
        let files = StoreFiles {
            purge: Default::default(),
            app: self.app_data_dir.clone(),
            root: self.app_data_dir.join("knowledge"),
        };
        evaluate_source_freshness(&files, kb_id, &detail.source)
    }

    /// Extract a user-selected snippet from a knowledge base source into the
    /// pending memory candidate pool with a frozen `kb://` evidence baseline.
    pub(crate) fn kb_extract_to_memory(&self, req: &Value) -> StoreResult<Value> {
        let kb_id = req["kbId"]
            .as_str()
            .filter(|s| is_knowledge_base_id(s))
            .ok_or(KbInvalidInput)?;
        let source_id = req["sourceId"]
            .as_str()
            .filter(|s| is_knowledge_source_id(s))
            .ok_or(KbInvalidInput)?;
        let chunk_id = req["chunkId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let proposed_text = req["proposedText"]
            .as_str()
            .or_else(|| req["text"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 4096)
            .ok_or(KbInvalidInput)?;
        let proposed_owner = req["proposedOwner"]
            .as_str()
            .or_else(|| req["owner"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);

        // Hard-filter credentials / verified card or ID numbers
        let lower = proposed_text.to_lowercase();
        if crate::privacy::hard(proposed_text) != proposed_text
            || ["sk-", "ghp_", "akia", "private key-----"]
                .iter()
                .any(|p| lower.contains(p))
        {
            return Err(KbInvalidInput);
        }

        let home_kb = self.locate_source(kb_id, source_id)?;
        let projected_text = crate::privacy::project(proposed_text);

        self.locked(|f, registry| {
            if !registry.contains(kb_id) {
                return Err(KbNotFound);
            }
            let kb = f.read_kb(kb_id)?;
            if kb.role != KbRole::User {
                return Err(KbInvalidInput);
            }
            let record = f.require_record(&home_kb, source_id)?;
            if record.source.facts.status != SourceStatus::Ready {
                return Err(KbInvalidInput);
            }

            // If chunk_id specified, verify it exists in chunks.json when present
            if let Some(ref cid) = chunk_id {
                let chunks_path = format!("{home_kb}/sources/{source_id}/chunks.json");
                if let Some(chunks) = f.read_json::<Vec<Value>>(&chunks_path)? {
                    let exists = chunks
                        .iter()
                        .any(|c| c["chunkId"].as_str() == Some(cid.as_str()));
                    if !exists {
                        return Err(KbNotFound);
                    }
                }
            }

            let evidence_ref = match &chunk_id {
                Some(cid) => format!("kb://{kb_id}/{source_id}#{cid}"),
                None => format!("kb://{kb_id}/{source_id}"),
            };

            let underlying_feed = record
                .source
                .provenance
                .as_ref()
                .map(|p| p.feed.clone())
                .filter(|feed| memory::controlled::federation::is_external_feed(feed));
            let underlying_self_only = if underlying_feed.is_some() {
                let catalog = f.snapshot()?;
                catalog.entries.get(source_id).is_some_and(|e| e.self_only)
            } else {
                false
            };

            let link = KbEvidenceLink {
                evidence_ref: evidence_ref.clone(),
                kb_id: kb_id.to_owned(),
                source_id: source_id.to_owned(),
                chunk_id: chunk_id.clone(),
                source_content_hash: record.source.facts.content_hash.clone(),
                source_original_sha256: record
                    .linked
                    .as_ref()
                    .map(|l| l.original_sha256.clone()),
                source_fingerprint: record
                    .source
                    .facts
                    .file_fingerprint
                    .as_ref()
                    .map(|fp| format!("{}:{}", fp.size, fp.mtime_ms)),
                underlying_feed: underlying_feed.clone(),
                captured_at_ms: Utc::now().timestamp_millis(),
            };

            let norm_str = projected_text
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            let norm_hash = format!("{:x}", sha2::Sha256::digest(norm_str.as_bytes()));
            let cand_id = format!("kbext:{}", &norm_hash[..24]);
            let flags = if suspicious_injection(&lower) {
                vec!["suspicious"]
            } else {
                vec![]
            };

            let mut queue: BTreeMap<String, Value> =
                f.read_json("memory/external-candidates.json")?.unwrap_or_default();
            let candidate = json!({
                "id": cand_id,
                "text": projected_text,
                "flags": flags,
                "duplicateOf": Value::Null,
                "proposedOwner": proposed_owner,
                "status": "pending",
                "normHash": norm_hash,
                "sourceKind": "knowledge_base",
                "evidenceRef": evidence_ref,
                "kbEvidence": link,
                "underlyingFeed": underlying_feed,
                "underlyingSelfOnly": underlying_self_only,
                "underlyingSourceId": underlying_feed.as_ref().map(|_| source_id),
            });
            queue.insert(cand_id, candidate.clone());
            f.write_json("memory/external-candidates.json", &queue)?;

            Ok(json!({
                "candidate": candidate,
            }))
        })
    }

    /// Return team binding status for a user knowledge base (same source of truth
    /// as Team Settings: `config.json` `agents[i].knowledgeBaseIds`).
    pub(crate) fn get_kb_team_bindings(&self, kb_id: &str) -> StoreResult<Value> {
        if !is_knowledge_base_id(kb_id) {
            return Err(KbInvalidInput);
        }
        self.locked(|f, registry| {
            if !registry.contains(kb_id) {
                return Err(KbNotFound);
            }
            let kb = f.read_kb(kb_id)?;
            if kb.role != KbRole::User {
                return Err(KbInvalidInput);
            }
            let rows = self.read_team_binding_rows_locked(f, kb_id)?;
            Ok(json!({
                "kbId": kb_id,
                "kbName": kb.name,
                "teams": rows,
                "effectiveTiming": "next_session",
            }))
        })
    }

    fn read_team_binding_rows_locked(&self, f: &StoreFiles, kb_id: &str) -> StoreResult<Vec<Value>> {
        let config: Value = if f
            .app
            .join("config.json")
            .try_exists()
            .map_err(|_| KbStoreUnavailable)?
        {
            let (_, raw) = read_app_data_file_no_follow(&f.app, "config.json", MAX_JSON_BYTES)
                .map_err(|_| KbStoreUnavailable)?;
            serde_json::from_slice(raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw))
                .map_err(|_| KbStoreCorrupt)?
        } else {
            json!({})
        };
        let projects: Vec<Value> = if f
            .app
            .join("projects.json")
            .try_exists()
            .map_err(|_| KbStoreUnavailable)?
        {
            let (_, raw) = read_app_data_file_no_follow(&f.app, "projects.json", MAX_JSON_BYTES)
                .map_err(|_| KbStoreUnavailable)?;
            serde_json::from_slice(raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw))
                .map_err(|_| KbStoreCorrupt)?
        } else {
            Vec::new()
        };

        let agents = config["agents"].as_array().cloned().unwrap_or_default();
        let mut out = Vec::new();
        for proj in &projects {
            let (Some(ws_id), Some(agent_id)) = (proj["id"].as_str(), proj["agentId"].as_str())
            else {
                continue;
            };
            if proj["internal"] == true
                || proj["isInternal"] == true
                || proj["archived"] == true
            {
                continue;
            }
            let agent_cfg = agents.iter().find(|a| a["id"].as_str() == Some(agent_id));
            if agent_cfg.is_some_and(|a| a["archived"] == true) {
                continue;
            }
            let kb_ids: Vec<String> = agent_cfg
                .and_then(|a| a["knowledgeBaseIds"].as_array())
                .into_iter()
                .flatten()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect();
            let bound = kb_ids.iter().any(|id| id == kb_id);
            let team_name = agent_cfg
                .and_then(|a| a["name"].as_str())
                .or_else(|| proj["displayName"].as_str())
                .or_else(|| proj["name"].as_str())
                .unwrap_or(ws_id);
            out.push(json!({
                "workspaceId": ws_id,
                "agentId": agent_id,
                "teamName": team_name,
                "bound": bound,
                "knowledgeBaseIds": kb_ids,
            }));
        }
        Ok(out)
    }

    /// Atomically update `config.json` `agents[i].knowledgeBaseIds` for a user KB,
    /// keeping active sessions' snapshots untouched while syncing `prepared` sessions.
    pub(crate) fn set_kb_team_bindings(
        &self,
        kb_id: &str,
        workspace_ids: Option<Vec<String>>,
        single_workspace_id: Option<String>,
        single_bound: Option<bool>,
        confirm_widen_scope: bool,
    ) -> StoreResult<Value> {
        if !is_knowledge_base_id(kb_id) {
            return Err(KbInvalidInput);
        }
        // Validate KB exists, is User role, and check scope-widening for newly bound teams
        let (target_agent_dirs, desired_agents) = self.locked(|f, registry| {
            if !registry.contains(kb_id) {
                return Err(KbNotFound);
            }
            let kb = f.read_kb(kb_id)?;
            if kb.role != KbRole::User {
                return Err(KbInvalidInput);
            }
            let projects: Vec<Value> = if f
                .app
                .join("projects.json")
                .try_exists()
                .map_err(|_| KbStoreUnavailable)?
            {
                let (_, raw) =
                    read_app_data_file_no_follow(&f.app, "projects.json", MAX_JSON_BYTES)
                        .map_err(|_| KbStoreUnavailable)?;
                serde_json::from_slice(raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw))
                    .map_err(|_| KbStoreCorrupt)?
            } else {
                Vec::new()
            };
            let mut ws_map: BTreeMap<String, String> = BTreeMap::new();
            let mut dir_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for proj in &projects {
                if proj["internal"] == true || proj["isInternal"] == true {
                    continue;
                }
                if let (Some(ws), Some(agent)) = (proj["id"].as_str(), proj["agentId"].as_str()) {
                    ws_map.insert(ws.to_owned(), agent.to_owned());
                    let entry = dir_map.entry(agent.to_owned()).or_default();
                    if let Some(p) = proj["path"].as_str() {
                        entry.push(crate::cron_task::normalize_path(p));
                    }
                    if let Some(hp) = proj["teamHomePath"].as_str() {
                        entry.push(crate::cron_task::normalize_path(hp));
                    }
                }
            }

            let prev_bound_teams =
                memory::controlled::federation::teams_for_kb(f, kb_id)?;
            let desired_agents: BTreeMap<String, bool> =
                if let Some(list) = workspace_ids {
                    for ws in &list {
                        if !ws_map.contains_key(ws) {
                            return Err(KbInvalidInput);
                        }
                    }
                    let wanted: BTreeSet<String> = list.into_iter().collect();
                    let mut map = BTreeMap::new();
                    for (ws, agent) in &ws_map {
                        let want = wanted.contains(ws);
                        map.entry(agent.clone())
                            .and_modify(|v| *v = *v || want)
                            .or_insert(want);
                    }
                    map
                } else if let (Some(ws), Some(bound)) = (single_workspace_id, single_bound) {
                    let agent = ws_map.get(&ws).ok_or(KbInvalidInput)?;
                    let mut map = BTreeMap::new();
                    map.insert(agent.clone(), bound);
                    map
                } else {
                    return Err(KbInvalidInput);
                };

            // Recompute effective bound teams from resulting per-agent bindings so
            // multiple workspaces sharing the same `agentId` are all accounted for.
            let mut effective_bound_teams: BTreeSet<String> = BTreeSet::new();
            for (ws, agent) in &ws_map {
                let is_bound = match desired_agents.get(agent) {
                    Some(&b) => b,
                    None => prev_bound_teams.contains(ws),
                };
                if is_bound {
                    effective_bound_teams.insert(ws.clone());
                }
            }
            let newly_added_teams: BTreeSet<String> = effective_bound_teams
                .difference(&prev_bound_teams)
                .cloned()
                .collect();
            if !newly_added_teams.is_empty()
                && (!kb.scope.feeds.is_empty() || !kb.scope.pinned.is_empty())
            {
                for feed in &kb.scope.feeds {
                    if memory::controlled::federation::is_external_feed(feed) {
                        memory::controlled::federation::check_widen_scope(
                            f,
                            feed,
                            false,
                            &newly_added_teams,
                            confirm_widen_scope,
                        )?;
                    }
                }
                if !kb.scope.pinned.is_empty() {
                    if let Some(pool) = f.pool_in(registry)? {
                        let catalog = f.snapshot()?;
                        for pinned_id in &kb.scope.pinned {
                            if let Ok(Some(rec)) = f.read_record(&pool.id, pinned_id) {
                                if let Some(feed) = rec
                                    .source
                                    .provenance
                                    .as_ref()
                                    .map(|p| p.feed.as_str())
                                    .filter(|fd| memory::controlled::federation::is_external_feed(fd))
                                {
                                    let self_only = catalog
                                        .entries
                                        .get(pinned_id)
                                        .is_some_and(|e| e.self_only);
                                    memory::controlled::federation::check_widen_scope(
                                        f,
                                        feed,
                                        self_only,
                                        &newly_added_teams,
                                        confirm_widen_scope,
                                    )?;
                                }
                            }
                        }
                    }
                }
            }

            Ok((dir_map, desired_agents))
        })?;

        // Atomically update config.json under config_io lock
        let config_path = self.app_data_dir.join("config.json");
        let mut updated_agent_kbs: BTreeMap<String, Vec<String>> = BTreeMap::new();
        crate::config_io::with_config_lock(&config_path, true, |cfg| {
            if let Some(agents) = cfg.get_mut("agents").and_then(Value::as_array_mut) {
                for agent in agents.iter_mut() {
                    let Some(aid) = agent["id"].as_str().map(str::to_owned) else {
                        continue;
                    };
                    let Some(&want_bound) = desired_agents.get(&aid) else {
                        continue;
                    };
                    let mut list: Vec<String> = agent
                        .get("knowledgeBaseIds")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect();
                    if want_bound {
                        if !list.iter().any(|x| x == kb_id) {
                            list.push(kb_id.to_owned());
                        }
                    } else {
                        list.retain(|x| x != kb_id);
                    }
                    let mut seen = BTreeSet::new();
                    list.retain(|x| seen.insert(x.clone()));
                    agent["knowledgeBaseIds"] = json!(list);
                    updated_agent_kbs.insert(aid, list);
                }
            }
            Ok(())
        })
        .map_err(|_| KbStoreUnavailable)?;

        // Sync ONLY `prepared` sessions in sessions.json under sessions.lock
        let sessions_path = self.app_data_dir.join("sessions.json");
        if sessions_path.exists() {
            let lock_path = self.app_data_dir.join("sessions.lock");
            let _ = with_file_lock_blocking(
                &lock_path,
                FileLockOptions::default(),
                || -> Result<(), crate::utils::file_lock::FileLockError> {
                    let raw = match fs::read_to_string(&sessions_path) {
                        Ok(s) => s,
                        Err(_) => return Ok(()),
                    };
                    let Ok(mut sessions) =
                        serde_json::from_str::<Vec<Value>>(raw.trim_start_matches('\u{feff}'))
                    else {
                        return Ok(());
                    };
                    let mut changed = false;
                    for session in sessions.iter_mut() {
                        if session["materializationState"].as_str() != Some("prepared") {
                            continue;
                        }
                        let Some(agent_dir) = session["agentDir"].as_str() else {
                            continue;
                        };
                        let norm_dir = crate::cron_task::normalize_path(agent_dir);
                        for (aid, dirs) in &target_agent_dirs {
                            if dirs.iter().any(|d| d == &norm_dir) {
                                if let Some(new_kbs) = updated_agent_kbs.get(aid) {
                                    session["knowledgeBaseIds"] = json!(new_kbs);
                                    changed = true;
                                }
                                break;
                            }
                        }
                    }
                    if changed {
                        if let Ok(bytes) = serde_json::to_vec_pretty(&sessions) {
                            let tmp = sessions_path.with_extension("json.tmp");
                            if fs::write(&tmp, &bytes).is_ok() {
                                if sessions_path.exists() {
                                    let _ = fs::remove_file(&sessions_path);
                                }
                                let _ = fs::rename(&tmp, &sessions_path);
                            }
                        }
                    }
                    Ok(())
                },
            );
        }

        self.emit_ui("kb-upserted", kb_id, None);
        self.get_kb_team_bindings(kb_id)
    }
}
