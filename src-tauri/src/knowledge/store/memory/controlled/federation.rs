use super::*;
use team_files::{sha, teams, Team};
const GRANTS: &str = "memory/source-grants.json";
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Grant {
    team_ids: BTreeSet<String>,
    revision: u64,
}
type Grants = BTreeMap<String, Grant>;
pub(super) fn grants(f: &StoreFiles) -> StoreResult<Grants> {
    Ok(f.read_json(GRANTS)?.unwrap_or_default())
}
pub(in crate::knowledge::store::memory) fn feed(e: &Entry) -> &str {
    e.watermark
        .as_deref()
        .and_then(|s| s.split_once(':'))
        .map_or("", |(s, _)| s)
}
pub(in crate::knowledge::store) fn is_external_feed(feed: &str) -> bool {
    matches!(
        feed,
        "record" | "plaud" | "calendar" | "readwise" | "notion" | "local_folder" | "mail_collected"
    )
}

pub(super) fn visible(e: &Entry, a: &Principal, user: bool, g: &Grants) -> bool {
    if a.audience == Audience::Group || !e.live() || e.sensitivity != Sensitivity::Normal || e.self_only {
        return false;
    }
    let f_id = feed(e);
    if is_external_feed(f_id) && (e.scopes.is_empty() || g.contains_key(f_id)) {
        return user
            && a.audience != Audience::Curator
            && a.project
                .as_ref()
                .is_some_and(|p| g.get(f_id).is_some_and(|x| x.team_ids.contains(p)))
            && (e.scopes.is_empty() || readable(e, a, user));
    }
    readable(e, a, user)
}

pub(in crate::knowledge::store) fn teams_for_owner(
    f: &StoreFiles,
    owner: &str,
) -> StoreResult<BTreeSet<String>> {
    if let Some(team_id) = owner.strip_prefix("team:") {
        return Ok(BTreeSet::from([team_id.to_owned()]));
    }
    if owner == "user" {
        let policy: Policy = f.read_json(POLICY)?.unwrap_or_default();
        return Ok(teams(f)?
            .into_iter()
            .filter(|t| !policy.blocked.contains(&t.agent))
            .map(|t| t.id)
            .collect());
    }
    Ok(BTreeSet::new())
}

pub(in crate::knowledge::store) fn teams_for_kb(
    f: &StoreFiles,
    kb_id: &str,
) -> StoreResult<BTreeSet<String>> {
    Ok(teams(f)?
        .into_iter()
        .filter(|t| t.bound.iter().any(|id| id == kb_id))
        .map(|t| t.id)
        .collect())
}

pub(in crate::knowledge::store) fn check_widen_scope(
    f: &StoreFiles,
    source_feed: &str,
    entry_self_only: bool,
    target_teams: &BTreeSet<String>,
    confirm_widen_scope: bool,
) -> StoreResult<Vec<String>> {
    if !is_external_feed(source_feed) || target_teams.is_empty() {
        return Ok(Vec::new());
    }
    let allowed: BTreeSet<String> = if entry_self_only {
        BTreeSet::new()
    } else {
        grants(f)?
            .get(source_feed)
            .map(|g| g.team_ids.clone())
            .unwrap_or_default()
    };
    let widened: Vec<String> = target_teams
        .iter()
        .filter(|tid| !allowed.contains(*tid))
        .cloned()
        .collect();
    if !widened.is_empty() && !confirm_widen_scope {
        return Err(KbAccessDenied);
    }
    Ok(widened)
}

fn read_disabled_official_plugins(f: &StoreFiles) -> BTreeSet<String> {
    if !f.app.join("config.json").exists() {
        return BTreeSet::new();
    }
    let Ok((_, raw)) = read_app_data_file_no_follow(&f.app, "config.json", MAX_JSON_BYTES) else {
        return BTreeSet::new();
    };
    let Ok(cfg) =
        serde_json::from_slice::<Value>(raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw))
    else {
        return BTreeSet::new();
    };
    cfg["disabledOfficialPlugins"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect()
}

fn has_enabled_mail_account(f: &StoreFiles) -> bool {
    // Primary authoritative location: `<app_data_dir>/config.json` -> `mailAccounts`
    if f.app.join("config.json").exists() {
        if let Ok((_, raw)) = read_app_data_file_no_follow(&f.app, "config.json", MAX_JSON_BYTES) {
            if let Ok(cfg) = serde_json::from_slice::<Value>(
                raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw),
            ) {
                if let Some(arr) = cfg.get("mailAccounts").and_then(Value::as_array) {
                    if arr
                        .iter()
                        .any(|a| a.get("enabled").and_then(Value::as_bool).unwrap_or(true))
                    {
                        return true;
                    }
                }
            }
        }
    }
    // Legacy fallback: `mail_accounts.json`
    let path = f.app.join("mail_accounts.json");
    if !path.exists() {
        return false;
    }
    let Ok((_, raw)) = read_app_data_file_no_follow(&f.app, "mail_accounts.json", MAX_JSON_BYTES)
    else {
        return false;
    };
    let Ok(val) =
        serde_json::from_slice::<Value>(raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw))
    else {
        return false;
    };
    let arr = val
        .as_array()
        .or_else(|| val.get("accounts").and_then(Value::as_array));
    arr.is_some_and(|items| {
        items
            .iter()
            .any(|a| a.get("enabled").and_then(Value::as_bool).unwrap_or(true))
    })
}

fn compute_effective_status(
    f: &StoreFiles,
    source_id: &str,
    feeds: &[pool::KnowledgeFeed],
    disabled_plugins: &BTreeSet<String>,
) -> (&'static str, &'static str, &'static str) {
    match source_id {
        "record" | "calendar" | "readwise" | "notion" | "local_folder" => {
            let enabled = feeds
                .iter()
                .find(|x| x.id == source_id)
                .is_none_or(|x| x.enabled);
            if enabled {
                ("flowing", "ok", "memory_external")
            } else {
                ("paused", "feed_paused", "memory_external")
            }
        }
        "plaud" => {
            if disabled_plugins.contains("plaud") {
                return ("plugin_disabled", "plugin_disabled", "plugin_center");
            }
            let conn = f.connector_state().unwrap_or_default();
            if conn.connected_at_ms.is_none() {
                return ("disconnected", "not_connected", "plugin_center");
            }
            if conn.reauthorization_required {
                return (
                    "reauthorization_required",
                    "reauthorization_required",
                    "plugin_center",
                );
            }
            let enabled = feeds
                .iter()
                .find(|x| x.id == "plaud")
                .is_none_or(|x| x.enabled);
            if enabled {
                ("flowing", "ok", "memory_external")
            } else {
                ("paused", "feed_paused", "memory_external")
            }
        }
        "mail" => {
            if disabled_plugins.contains("mail") {
                return ("plugin_disabled", "plugin_disabled", "plugin_center");
            }
            if has_enabled_mail_account(f) {
                ("connected", "ok", "team_settings")
            } else {
                ("disconnected", "not_connected", "plugin_center")
            }
        }
        _ => ("disconnected", "unknown_source", "plugin_center"),
    }
}

pub(super) fn source_settings_list_with(
    f: &StoreFiles,
    registry: &BTreeSet<KnowledgeBaseId>,
    teams: &[Team],
) -> StoreResult<Vec<Value>> {
    let manifests = pool::source_manifests()?;
    let g = grants(f)?;
    let feeds = f.list_feeds()?;
    let disabled_plugins = read_disabled_official_plugins(f);
    let redaction: BTreeMap<String, Vec<String>> =
        f.read_json("memory/redaction.json")?.unwrap_or_default();
    let retention: BTreeMap<String, i64> =
        f.read_json("memory/feed-retention.json")?.unwrap_or_default();
    let pool_kb = f.pool_in(registry)?;

    let mut kb_entries: Vec<(KnowledgeBase, BTreeSet<String>)> = Vec::new();
    for id in registry {
        let kb = f.read_kb(id)?;
        if kb.role != KbRole::User {
            continue;
        }
        let mut kb_feeds: BTreeSet<String> = kb.scope.feeds.iter().cloned().collect();
        if let Some(ref pool) = pool_kb {
            for pinned_id in &kb.scope.pinned {
                if let Ok(Some(rec)) = f.read_record(&pool.id, pinned_id) {
                    if let Some(prov) = rec.source.provenance {
                        kb_feeds.insert(prov.feed);
                    }
                }
            }
        }
        kb_entries.push((kb, kb_feeds));
    }

    let mut out = Vec::new();
    for m in manifests {
        let (eff_status, reason, target) =
            compute_effective_status(f, &m.id, &feeds, &disabled_plugins);
        let grant = g.get(&m.id);
        let team_ids: Vec<String> = grant
            .map(|x| x.team_ids.iter().cloned().collect())
            .unwrap_or_default();
        let revision = grant.map_or(0, |x| x.revision);
        let enabled = if m.mode == "live" {
            !disabled_plugins.contains(&m.id)
        } else {
            feeds
                .iter()
                .find(|x| x.id == m.id)
                .is_none_or(|x| x.enabled)
        };
        let via_kbs: Vec<Value> = kb_entries
            .iter()
            .filter(|(_, kb_feeds)| kb_feeds.contains(&m.id))
            .map(|(kb, _)| {
                let bound_teams: Vec<&Team> =
                    teams.iter().filter(|t| t.bound.contains(&kb.id)).collect();
                json!({
                    "id": kb.id,
                    "name": kb.name,
                    "teamIds": bound_teams.iter().map(|t| &t.id).collect::<Vec<_>>(),
                    "teamNames": bound_teams.iter().map(|t| &t.name).collect::<Vec<_>>(),
                })
            })
            .collect();
        out.push(json!({
            "id": m.id,
            "name": m.name,
            "version": m.version,
            "icon": m.icon,
            "mode": m.mode,
            "kind": m.kind,
            "delivery": m.delivery,
            "permissions": m.permissions,
            "limits": {
                "maxBytes": m.max_bytes,
                "maxItems": m.max_items,
            },
            "identity": m.identity,
            "deletionPolicy": m.deletion_policy,
            "complianceNote": m.compliance_note,
            "effectiveStatus": eff_status,
            "statusReason": reason,
            "actionTarget": target,
            "enabled": enabled,
            "teamIds": team_ids,
            "revision": revision,
            "retentionDays": retention.get(&m.id).copied().unwrap_or(0),
            "redactionFields": redaction.get(&m.id).cloned().unwrap_or_default(),
            "viaKnowledgeBases": via_kbs,
            "teamAccessReadOnly": m.mode == "live",
        }));
    }
    Ok(out)
}

pub(super) fn source_settings_update(store: &KnowledgeStore, r: &Value) -> StoreResult<Value> {
    let source_id = r["sourceId"]
        .as_str()
        .filter(|s| matches!(*s, "record" | "plaud" | "calendar" | "readwise" | "notion" | "local_folder"))
        .ok_or(KbInvalidInput)?;

    if let Some(enabled) = r["enabled"].as_bool() {
        store.set_feed_enabled(source_id, enabled)?;
    }

    let mut revoked_team_ids: Vec<String> = Vec::new();
    store.locked(|f, registry| {
        if let Some(team_ids_val) = r.get("teamIds").filter(|v| !v.is_null()) {
            let team_ids: BTreeSet<String> =
                serde_json::from_value(team_ids_val.clone()).map_err(|_| KbInvalidInput)?;
            let list = teams(f)?;
            if team_ids.iter().any(|s| !list.iter().any(|t| &t.id == s)) {
                return Err(KbInvalidInput);
            }
            let mut g = grants(f)?;
            let prev = g
                .get(source_id)
                .map(|x| x.team_ids.clone())
                .unwrap_or_default();
            revoked_team_ids = prev
                .iter()
                .filter(|id| !team_ids.contains(*id))
                .cloned()
                .collect();
            let entry = g.entry(source_id.to_owned()).or_default();
            entry.team_ids = team_ids;
            entry.revision = entry.revision.checked_add(1).ok_or(KbLimitExceeded)?;
            f.write_json(GRANTS, &g)?;
        }

        if let Some(days_val) = r.get("retentionDays").filter(|v| !v.is_null()) {
            let days = days_val
                .as_i64()
                .filter(|n| (0..=3650).contains(n))
                .ok_or(KbInvalidInput)?;
            let mut rules: BTreeMap<String, i64> =
                f.read_json("memory/feed-retention.json")?.unwrap_or_default();
            rules.insert(source_id.to_owned(), days);
            f.write_json("memory/feed-retention.json", &rules)?;
        }

        if let Some(fields_val) = r.get("redactionFields").filter(|v| !v.is_null()) {
            let fields: Vec<String> =
                serde_json::from_value(fields_val.clone()).map_err(|_| KbInvalidInput)?;
            if fields
                .iter()
                .any(|x| !matches!(x.as_str(), "phone" | "email" | "address" | "name"))
            {
                return Err(KbInvalidInput);
            }
            let dedup: Vec<String> = fields
                .into_iter()
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect();
            let mut map: BTreeMap<String, Vec<String>> =
                f.read_json("memory/redaction.json")?.unwrap_or_default();
            map.insert(source_id.to_owned(), dedup);
            f.write_json("memory/redaction.json", &map)?;
        }

        let team_list = teams(f)?;
        let all_settings = source_settings_list_with(f, registry, &team_list)?;
        let current = all_settings
            .into_iter()
            .find(|s| s["id"] == source_id)
            .ok_or(KbNotFound)?;
        Ok(json!({
            "source": current,
            "revokedTeamIds": revoked_team_ids,
            "activeSessionNoticeRequired": !revoked_team_ids.is_empty(),
        }))
    })
}

pub(super) fn source_item_set_visibility(f: &StoreFiles, r: &Value) -> StoreResult<Value> {
    let id = r["id"].as_str().filter(|s| !s.is_empty()).ok_or(KbInvalidInput)?;
    let mut c = f.snapshot()?;
    let g = grants(f)?;
    let entry = c.entries.get_mut(id).filter(|e| e.live()).ok_or(KbNotFound)?;
    let item_feed = feed(entry).to_owned();
    if !is_external_feed(&item_feed) {
        return Err(KbAccessDenied);
    }

    // Hard boundary: single-item action may NEVER widen beyond source's SourceGrant.teamIds
    if let Some(req_teams) = r.get("teamIds").and_then(Value::as_array) {
        let allowed = g
            .get(&item_feed)
            .map(|x| &x.team_ids)
            .cloned()
            .unwrap_or_default();
        for t in req_teams {
            let tid = t.as_str().ok_or(KbInvalidInput)?;
            if !allowed.contains(tid) {
                return Err(KbAccessDenied);
            }
        }
        return Err(KbAccessDenied);
    }

    match r["visibility"].as_str() {
        Some("self_only") => {
            entry.self_only = true;
        }
        Some("follow_source") => {
            entry.self_only = false;
        }
        _ => return Err(KbInvalidInput),
    }
    let self_only = entry.self_only;
    c.publish(f)?;
    Ok(json!({
        "id": id,
        "visibility": if self_only { "self_only" } else { "follow_source" },
        "selfOnly": self_only,
    }))
}
pub(super) fn source_grants_with(
    f: &StoreFiles,
    registry: &BTreeSet<KnowledgeBaseId>,
    teams: &[Team],
) -> StoreResult<Value> {
    let mut g = grants(f)?;
    for id in ["record", "plaud", "calendar", "readwise", "notion", "local_folder"] {
        g.entry(id.into()).or_default();
    }
    let mut kbs = vec![];
    for id in registry {
        let kb = f.read_kb(id)?;
        if kb.scope.feeds.iter().any(|s| is_external_feed(s)) {
            kbs.push(json!({"id":id,"name":kb.name,"includedFeeds":kb.scope.feeds,"teamIds":teams.iter().filter(|t|t.bound.contains(id)).map(|t|&t.id).collect::<Vec<_>>()}));
        }
    }
    Ok(json!({"grants":g,"knowledgeBases":kbs}))
}

pub(super) fn all_and_catalog_items(
    f: &StoreFiles,
    registry: &BTreeSet<KnowledgeBaseId>,
    targets: &BTreeMap<String, BTreeSet<String>>,
    teams: &[Team],
    catalog: &Catalog,
    profile_texts: Option<&BTreeMap<String, String>>,
) -> StoreResult<(Vec<Value>, Vec<Value>)> {
    #[cfg(test)]
    crate::knowledge::store::io_metrics::record_federation_scan();
    let mut out = team_files::rows_for_teams(f, teams)?;
    for path in targets.keys() {
        let text = match profile_texts {
            Some(map) => map.get(path).cloned(),
            None => profile::disk(f, path)?,
        };
        if let Some(text) = text {
            let team = teams
                .iter()
                .find(|t| path == &format!("{}/.claude/rules/03-USER.md", t.root));
            out.push(json!({"id":sha(path),"origin":"profile","category":"profile","owner":team.map_or("user".into(),|t|format!("team:{}",t.id)),"title":path,"text":text,"state":"active"}));
        }
    }
    let evidence_links = crate::knowledge::kb_bridge::load_evidence_links(f)?;
    let mut catalog_items = Vec::new();
    for (id, e) in &catalog.entries {
        let in_registry = registry.contains(&e.home);
        let mut archived = false;
        if in_registry {
            if let Some(archive) = catalog.archives.get(id) {
                archived = true;
                let row = json!(archive);
                if row["purged"] == false {
                    let at = row["at"].as_i64().ok_or(KbStoreCorrupt)?;
                    catalog_items.push(json!({
                        "id":id, "title":row["summary"], "kind":e.kind, "state":"archived",
                        "at":at, "restorable":Utc::now().timestamp_millis().saturating_sub(at) <= 7 * 86_400_000
                    }));
                }
            }
        }
        if !e.visible_in_inbox() {
            continue;
        }
        let scope = match (
            e.sensitivity,
            e.scopes.is_empty(),
            e.scopes.contains("user"),
        ) {
            (Sensitivity::Sensitive, _, _) => "private",
            (_, true, _) => "library",
            (_, _, true) => "user",
            _ => "restricted",
        };
        let (title, text, locked, removed) = if let Some(d) = catalog.derived.get(id) {
            if !d.valid(f, catalog)? {
                continue;
            }
            if in_registry && !archived {
                catalog_items.push(json!({
                    "id":id, "title":d.text, "at":d.at, "kind":e.kind,
                    "state":"active", "scope":scope, "evidence":e.evidence, "removable":true
                }));
            }
            (
                d.text.chars().take(60).collect(),
                d.text.clone(),
                d.user_locked,
                d.evidence_removed,
            )
        } else {
            let source = match f.require_source(&e.home, id) {
                Ok(s) if s.facts.status == SourceStatus::Ready => s,
                Ok(_) | Err(KbNotFound) => continue,
                Err(err) => return Err(err),
            };
            if in_registry && !archived {
                let at = source.provenance.as_ref().map_or(0, |p| p.occurred_at_ms);
                let editable =
                    source.provenance.is_some() && scope != "restricted" && e.evidence.is_empty();
                catalog_items.push(json!({
                    "id":id, "title":source.display_title(), "at":at, "kind":e.kind, "scope":scope,
                    "state":if e.pending||e.quarantined() {"pending"} else {"active"}, "kb":e.home,
                    "revision":source.facts.content_hash, "editable":editable, "removable":source.provenance.is_some()
                }));
            }
            (
                source.display_title().to_string(),
                body(f, e, id)?,
                e.manual_lock,
                false,
            )
        };
        let owner = e
            .scopes
            .iter()
            .next()
            .map(|s| s.replacen("project:", "team:", 1));
        let category = match e.kind {
            Kind::AgentNote => "note",
            Kind::Fact => "fact",
            _ => "episode",
        };
        let (evidence_refs, evidence_status) =
            crate::knowledge::kb_bridge::evaluate_memory_evidence_status(
                f,
                registry,
                id,
                removed,
                &evidence_links,
            );
        out.push(json!({"id":id,"origin":"catalog","category":category,"owner":owner,"feed":feed(e),"title":title,"text":text,"locked":locked,"evidenceRemoved":removed,"evidenceRefs":evidence_refs,"evidenceStatus":evidence_status,"selfOnly":e.self_only,"state":if e.pending||e.quarantined(){"pending"}else{"active"}}));
    }
    catalog_items.sort_by_key(|r| std::cmp::Reverse(r["at"].as_i64().unwrap_or_default()));
    Ok((out, catalog_items))
}

pub(super) fn all(f: &StoreFiles) -> StoreResult<Vec<Value>> {
    #[cfg(test)]
    crate::knowledge::store::io_metrics::record_federation_scan();
    let (targets, project_rows) = profile::targets_with_projects(f)?;
    let teams = team_files::teams_from_loaded(f, &targets, &project_rows)?;
    let mut out = team_files::rows_for_teams(f, &teams)?;
    for path in targets.keys() {
        if let Some(text) = profile::disk(f, path)? {
            let team = teams
                .iter()
                .find(|t| path == &format!("{}/.claude/rules/03-USER.md", t.root));
            out.push(json!({"id":sha(path),"origin":"profile","category":"profile","owner":team.map_or("user".into(),|t|format!("team:{}",t.id)),"title":path,"text":text,"state":"active"}));
        }
    }
    let c = f.snapshot()?;
    let registry = f.read_registry()?;
    let evidence_links = crate::knowledge::kb_bridge::load_evidence_links(f)?;
    for (id, e) in &c.entries {
        if !e.visible_in_inbox() {
            continue;
        }
        let (title, text, locked, removed) = if let Some(d) = c.derived.get(id) {
            if !d.valid(f, &c)? {
                continue;
            }
            (
                d.text.chars().take(60).collect(),
                d.text.clone(),
                d.user_locked,
                d.evidence_removed,
            )
        } else {
            let source = match f.require_source(&e.home, id) {
                Ok(s) if s.facts.status == SourceStatus::Ready => s,
                Ok(_) | Err(KbNotFound) => continue,
                Err(e) => return Err(e),
            };
            (
                source.display_title().to_string(),
                body(f, e, id)?,
                e.manual_lock,
                false,
            )
        };
        let owner = e
            .scopes
            .iter()
            .next()
            .map(|s| s.replacen("project:", "team:", 1));
        let category = match e.kind {
            Kind::AgentNote => "note",
            Kind::Fact => "fact",
            _ => "episode",
        };
        let (evidence_refs, evidence_status) =
            crate::knowledge::kb_bridge::evaluate_memory_evidence_status(
                f,
                &registry,
                id,
                removed,
                &evidence_links,
            );
        out.push(json!({"id":id,"origin":"catalog","category":category,"owner":owner,"feed":feed(e),"title":title,"text":text,"locked":locked,"evidenceRemoved":removed,"evidenceRefs":evidence_refs,"evidenceStatus":evidence_status,"selfOnly":e.self_only,"state":if e.pending||e.quarantined(){"pending"}else{"active"}}));
    }
    Ok(out)
}
pub(super) fn query(f: &StoreFiles, r: &Value) -> StoreResult<Value> {
    let mut g = grants(f)?;
    match r["action"].as_str() {
        Some("source_grants" | "set_source_grant") => {
            if r["action"] == "set_source_grant" {
                let id = r["sourceId"]
                    .as_str()
                    .filter(|s| matches!(*s, "record" | "plaud" | "calendar" | "readwise" | "notion" | "local_folder"))
                    .ok_or(KbInvalidInput)?;
                let team_ids: BTreeSet<String> =
                    serde_json::from_value(r["teamIds"].clone()).map_err(|_| KbInvalidInput)?;
                let list = teams(f)?;
                if team_ids.iter().any(|s| !list.iter().any(|t| &t.id == s)) {
                    return Err(KbInvalidInput);
                }
                let grant = g.entry(id.into()).or_default();
                grant.team_ids = team_ids;
                grant.revision = grant.revision.checked_add(1).ok_or(KbLimitExceeded)?;
                f.write_json(GRANTS, &g)?;
            }
            for id in ["record", "plaud", "calendar", "readwise", "notion", "local_folder"] {
                g.entry(id.into()).or_default();
            }
            let mut kbs = vec![];
            let teams = teams(f)?;
            for id in f.read_registry()? {
                let kb = f.read_kb(&id)?;
                if kb.scope.feeds.iter().any(|s| is_external_feed(s)) {
                    kbs.push(json!({"id":id,"name":kb.name,"includedFeeds":kb.scope.feeds,"teamIds":teams.iter().filter(|t|t.bound.contains(&id)).map(|t|&t.id).collect::<Vec<_>>()}));
                }
            }
            return Ok(json!({"grants":g,"knowledgeBases":kbs}));
        }
        Some("ai_view") => {
            let team = teams(f)?
                .into_iter()
                .find(|t| r["workspaceId"] == t.id)
                .ok_or(KbInvalidInput)?;
            return ai(f, &team, &g);
        }
        _ => {}
    }
    let limit = match r.get("limit") {
        None => 20,
        Some(v) => v.as_u64().ok_or(KbInvalidInput)? as usize,
    };
    if !(1..=50).contains(&limit) {
        return Err(KbInvalidInput);
    }
    let query = r["query"].as_str().unwrap_or("").to_lowercase();
    let mut rows = all(f)?;
    rows.retain(|row| {
        ["owner", "origin", "category", "feed"]
            .iter()
            .all(|&k| r[k].is_null() || r[k] == "all" || r[k] == row[k])
            && ["title", "text"].iter().any(|&k| {
                row[k]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&query)
            })
    });
    if r["cursor"].is_null() && limit >= rows.len() {
        let total = rows.len();
        return Ok(json!({"items": rows, "nextCursor": Value::Null, "total": total}));
    }
    let mut context = r.clone();
    context["cursor"] = Value::Null;
    let ctx = ("views", context, hash(&rows)?);
    let start = r["cursor"]
        .as_str()
        .map(|s| open(s, &ctx)?.parse::<usize>().map_err(|_| KbInvalidInput))
        .transpose()?
        .unwrap_or(0);
    let end = (start + limit).min(rows.len());
    let next = (end < rows.len())
        .then(|| seal(&end.to_string(), &ctx))
        .transpose()?;
    Ok(
        json!({"items":rows.get(start..end).ok_or(KbInvalidInput)?,"nextCursor":next,"total":rows.len()}),
    )
}
// Match collectRuleFiles in workspace-instructions.ts. Check each directory
// before descending and reopen content with the no-follow reader.
fn collect_rules(root: &Path, dir: &str, depth: usize, remaining: &mut u64, out: &mut Vec<String>) {
    let path = root.join(dir);
    if depth > 8
        || out.len() >= 64
        || !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && !metadata_is_link_like(&m))
    {
        return;
    }
    let Ok(entries) = fs::read_dir(path) else {
        return;
    };
    let mut entries: Vec<_> = entries.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        if out.len() >= 64 {
            return;
        }
        let Ok(m) = fs::symlink_metadata(e.path()) else {
            continue;
        };
        if metadata_is_link_like(&m) {
            continue;
        }
        let name = format!("{dir}/{}", e.file_name().to_string_lossy());
        if m.is_dir() {
            collect_rules(root, &name, depth + 1, remaining, out);
        } else if m.is_file() && name.to_lowercase().ends_with(".md") && m.len() <= 256 * 1024 {
            if m.len() > *remaining {
                return;
            }
            *remaining -= m.len();
            out.push(name);
        }
    }
}
fn ai(f: &StoreFiles, t: &Team, g: &Grants) -> StoreResult<Value> {
    let policy: Policy = f.read_json(POLICY)?.unwrap_or_default();
    let user = teams(f)?
        .iter()
        .filter(|other| other.root == t.root)
        .all(|other| !policy.blocked.contains(&other.agent));
    let actor = Principal {
        project: Some(t.id.clone()),
        agent: t.agent.clone(),
        session: "ai_view".into(),
        generation: 0,
        audience: Audience::Desktop,
    };
    let home = f.app.join(&t.root);
    let mut blocks = vec![];
    let mut seen = BTreeSet::new();
    let mut global = String::new();
    let mut formatted = vec![];
    let mut paths = vec![(f.app.clone(), "profile/USER.md".into(), false)];
    for (root, external) in [(&home, false), (&t.cwd, true)] {
        if external && fs::canonicalize(root).ok() == fs::canonicalize(&home).ok() {
            continue;
        }
        if !external {
            for s in ["TEAM.md", "soul/SOUL.md", "soul/MEMORY.md"] {
                paths.push((root.clone(), s.into(), false));
            }
        }
        for s in ["CLAUDE.md", ".claude/CLAUDE.md"] {
            paths.push((root.clone(), s.into(), external));
        }
        let mut rules = vec![];
        let mut remaining = 1024 * 1024;
        if fs::symlink_metadata(root).is_ok_and(|m| m.is_dir() && !metadata_is_link_like(&m))
            && fs::symlink_metadata(root.join(".claude"))
                .is_ok_and(|m| m.is_dir() && !metadata_is_link_like(&m))
        {
            collect_rules(root, ".claude/rules", 0, &mut remaining, &mut rules);
        }
        for s in rules {
            paths.push((root.clone(), s, external));
        }
    }
    for (root, path, external) in paths {
        let team_user = path.eq_ignore_ascii_case(".claude/rules/03-USER.md");
        let owner = path == "profile/USER.md";
        if (team_user && external) || ((team_user || owner) && !user) {
            continue;
        }
        let Ok((_, raw)) = read_app_data_file_no_follow(&root, &path, 256 * 1024) else {
            continue;
        };
        if owner || team_user {
            let relative = if owner {
                path.clone()
            } else {
                format!("{}/{}", t.root, path)
            };
            let identity = sha(&relative);
            if let Some(receipt) =
                f.read_json::<Value>(&format!("memory/profile-receipts/{identity}.json"))?
            {
                if receipt["identity"] != identity
                    || !receipt["pending"].is_null()
                    || !receipt["conflict"].is_null()
                    || receipt["sha256"] != sha(&String::from_utf8_lossy(&raw))
                {
                    continue;
                }
            }
        }
        let mut text = String::from_utf8_lossy(&raw)
            .trim_start_matches('\u{feff}')
            .trim()
            .to_owned();
        let mut desc = "(project instructions, checked into the codebase)";
        if owner {
            global = text.clone();
            desc = "(global user profile, authoritative across all teams)"
        }
        if team_user && !global.is_empty() {
            let lines: BTreeSet<_> = global.lines().map(str::trim).collect();
            text = text
                .lines()
                .filter(|s| {
                    let s = s.trim();
                    !(s.is_empty()
                        || lines.contains(s)
                        || (s.starts_with("<!--") && s.ends_with("-->"))
                        || (s.len() >= 3 && s.trim_matches('-').is_empty()))
                })
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .into();
            if text.lines().all(|s| s.trim().starts_with('#')) {
                continue;
            }
            desc = "(team-specific user observations supplementing the global user profile)";
        }
        if text.is_empty() || !seen.insert(sha(&text)) {
            continue;
        }
        let full = root
            .join(path.replace('/', std::path::MAIN_SEPARATOR_STR))
            .display()
            .to_string()
            .replace('/', std::path::MAIN_SEPARATOR_STR)
            .trim_start_matches(r"\\?\")
            .to_owned();
        formatted.push(format!("Contents of {full} {desc}:\n\n{text}"));
        blocks.push(json!({"path":full,"content":text,"description":desc}));
    }
    let assembled = if formatted.is_empty() {
        String::new()
    } else {
        format!("Codebase and user instructions are shown below. Be sure to adhere to these instructions. IMPORTANT: These instructions OVERRIDE any default behavior and you MUST follow them exactly as written.\n\n{}",formatted.join("\n\n"))
    };
    let files = team_files::rows(f, t)?;
    let c = f.snapshot()?;
    let mut catalog = vec![];
    for (id, e) in &c.entries {
        if visible(e, &actor, user, g) {
            if let Some(d) = c.derived.get(id) {
                if !d.valid(f, &c)? {
                    continue;
                }
            }
            catalog.push(json!({"id":id,"kind":e.kind,"feed":feed(e)}));
        }
    }
    let mut bound = vec![];
    for id in f
        .read_registry()?
        .intersection(&t.bound.iter().cloned().collect())
    {
        let kb = f.read_kb(id)?;
        if kb.role != KbRole::User {
            continue;
        }
        let mut ready = 0;
        for key in f.source_ids(id)? {
            if f.require_source(id, &key)?.facts.status == SourceStatus::Ready {
                ready += 1
            }
        }
        bound.push(
            json!({"id":id,"name":kb.name,"readySourceCount":ready,"includedFeeds":kb.scope.feeds}),
        );
    }
    let mut external: Vec<Value> = Vec::new();
    for source in ["plaud", "record", "calendar", "readwise", "notion", "local_folder"] {
        let authorized = g.get(source).is_some_and(|grant| grant.team_ids.contains(&t.id));
        let readable = if authorized {
            catalog.iter().filter(|v| v["feed"] == source).count()
        } else {
            0
        };
        let via: Vec<_> = bound
            .iter()
            .filter(|kb| {
                kb["includedFeeds"]
                    .as_array()
                    .is_some_and(|feeds| feeds.iter().any(|v| v == source))
            })
            .map(|kb| json!({"id": kb["id"], "name": kb["name"]}))
            .collect();
        let core_source = matches!(source, "plaud" | "record");
        if core_source || authorized || readable > 0 || !via.is_empty() {
            external.push(json!({
                "sourceId": source,
                "authorized": authorized,
                "readableCount": readable,
                "viaKnowledgeBases": via,
            }));
        }
    }
    let searchable = json!({"topics":files.iter().filter(|v|v["category"]=="topic").collect::<Vec<_>>(),"journals":files.iter().filter(|v|v["category"]=="journal").collect::<Vec<_>>(),"catalog":catalog,"boundKnowledgeBases":bound,"externalSources":external});
    Ok(
        json!({"startupRead":{"startupBlocks":blocks,"assembledInstructions":assembled},"startupBlocks":blocks,"assembledInstructions":assembled,"searchable":searchable}),
    )
}
