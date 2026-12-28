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
fn feed(e: &Entry) -> &str {
    e.watermark
        .as_deref()
        .and_then(|s| s.split_once(':'))
        .map_or("", |(s, _)| s)
}
pub(super) fn visible(e: &Entry, a: &Principal, user: bool, g: &Grants) -> bool {
    if !e.live() || e.sensitivity != Sensitivity::Normal {
        return false;
    }
    if matches!(feed(e), "record" | "plaud") && (e.scopes.is_empty() || g.contains_key(feed(e))) {
        return user
            && a.audience != Audience::Curator
            && a.project
                .as_ref()
                .is_some_and(|p| g.get(feed(e)).is_some_and(|x| x.team_ids.contains(p)))
            && (e.scopes.is_empty() || readable(e, a, user));
    }
    readable(e, a, user)
}
pub(super) fn source_grants_with(
    f: &StoreFiles,
    registry: &BTreeSet<KnowledgeBaseId>,
    teams: &[Team],
) -> StoreResult<Value> {
    let mut g = grants(f)?;
    for id in ["record", "plaud"] {
        g.entry(id.into()).or_default();
    }
    let mut kbs = vec![];
    for id in registry {
        let kb = f.read_kb(id)?;
        if kb
            .scope
            .feeds
            .iter()
            .any(|s| matches!(s.as_str(), "record" | "plaud"))
        {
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
    let mut out = vec![];
    for t in teams {
        out.extend(team_files::rows(f, t)?);
    }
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
        out.push(json!({"id":id,"origin":"catalog","category":category,"owner":owner,"feed":feed(e),"title":title,"text":text,"locked":locked,"evidenceRemoved":removed,"state":if e.pending||e.quarantined(){"pending"}else{"active"}}));
    }
    catalog_items.sort_by_key(|r| std::cmp::Reverse(r["at"].as_i64().unwrap_or_default()));
    Ok((out, catalog_items))
}

pub(super) fn all(f: &StoreFiles) -> StoreResult<Vec<Value>> {
    #[cfg(test)]
    crate::knowledge::store::io_metrics::record_federation_scan();
    let mut out = vec![];
    let (targets, project_rows) = profile::targets_with_projects(f)?;
    let teams = team_files::teams_from_loaded(f, &targets, &project_rows)?;
    for t in &teams {
        out.extend(team_files::rows(f, t)?);
    }
    for path in targets.keys() {
        if let Some(text) = profile::disk(f, path)? {
            let team = teams
                .iter()
                .find(|t| path == &format!("{}/.claude/rules/03-USER.md", t.root));
            out.push(json!({"id":sha(path),"origin":"profile","category":"profile","owner":team.map_or("user".into(),|t|format!("team:{}",t.id)),"title":path,"text":text,"state":"active"}));
        }
    }
    let c = f.snapshot()?;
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
        out.push(json!({"id":id,"origin":"catalog","category":category,"owner":owner,"feed":feed(e),"title":title,"text":text,"locked":locked,"evidenceRemoved":removed,"state":if e.pending||e.quarantined(){"pending"}else{"active"}}));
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
                    .filter(|s| matches!(*s, "record" | "plaud"))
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
            for id in ["record", "plaud"] {
                g.entry(id.into()).or_default();
            }
            let mut kbs = vec![];
            let teams = teams(f)?;
            for id in f.read_registry()? {
                let kb = f.read_kb(&id)?;
                if kb
                    .scope
                    .feeds
                    .iter()
                    .any(|s| matches!(s.as_str(), "record" | "plaud"))
                {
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
    let external=["plaud","record"].map(|source|{
        let authorized=g.get(source).is_some_and(|grant|grant.team_ids.contains(&t.id));
        let readable=if authorized{catalog.iter().filter(|v|v["feed"]==source).count()}else{0};
        let via:Vec<_>=bound.iter().filter(|kb|kb["includedFeeds"].as_array().is_some_and(|feeds|feeds.iter().any(|v|v==source))).map(|kb|json!({"id":kb["id"],"name":kb["name"]})).collect();
        json!({"sourceId":source,"authorized":authorized,"readableCount":readable,"viaKnowledgeBases":via})
    });
    let searchable = json!({"topics":files.iter().filter(|v|v["category"]=="topic").collect::<Vec<_>>(),"journals":files.iter().filter(|v|v["category"]=="journal").collect::<Vec<_>>(),"catalog":catalog,"boundKnowledgeBases":bound,"externalSources":external});
    Ok(
        json!({"startupRead":{"startupBlocks":blocks,"assembledInstructions":assembled},"startupBlocks":blocks,"assembledInstructions":assembled,"searchable":searchable}),
    )
}
