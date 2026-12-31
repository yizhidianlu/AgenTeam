//! Profile authority is private KnowledgeStore state, never a searchable source.
//! One document per audience. A projection is replaceable only while its bytes
//! match the last receipt. Save intent before replacing and finish on replay.
use super::*;
use crate::privacy::project;

const GLOBAL: &str = "profile/USER.md";
const RULE: &str = ".claude/rules/03-USER.md";
const LIMIT: u64 = 256 * 1024;
pub(super) const SECTIONS: &[(&str, &str)] = &[
    ("preferences", "偏好"),
    ("background", "背景"),
    ("communication", "沟通风格"),
    ("working_style", "工作方式"),
    ("writing_style", "写作风格"),
    ("observations", "近期观察"),
    ("sources", "来源概况"),
    ("basic", "基本信息"),
];

pub(super) fn chapter(key: &str) -> Option<&'static str> {
    SECTIONS
        .iter()
        .find(|(id, _)| *id == key)
        .map(|(_, title)| *title)
}
fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

#[derive(Serialize, Deserialize)]
struct Profile {
    identity: String,
    version: u64,
    policy_epoch: u64,
    sha256: String,
    pending: Option<String>,
    conflict: Option<String>,
    original: Option<String>,
    body: String,
    rolled_back: bool,
    #[serde(default)]
    accepted: BTreeMap<String, Proposal>,
    #[serde(default)]
    locks:BTreeSet<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Review {
    #[serde(default)]
    action: String,
    #[serde(default)]
    identity: String,
    version: Option<u64>,
    expected: Option<String>,
    text: Option<String>,
    section: Option<String>,
    operation_id: Option<String>,
    locked:Option<bool>,
}

pub(super) fn disk_at_app(app: &Path, path: &str) -> StoreResult<Option<String>> {
    match fs::symlink_metadata(storage_join(app, path)) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Ok(m) if m.is_file() && !metadata_is_link_like(&m) => {}
        _ => return Err(KbStoreUnavailable),
    }
    let (_, bytes) =
        read_app_data_file_no_follow(app, path, LIMIT).map_err(|_| KbStoreUnavailable)?;
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|_| KbStoreCorrupt)
}

pub(super) fn disk(f: &StoreFiles, path: &str) -> StoreResult<Option<String>> {
    let content = disk_at_app(&f.app, path)?;
    #[cfg(test)]
    if content.is_some() && path.ends_with(".md") {
        crate::knowledge::store::io_metrics::record_md_disk_read(path);
    }
    Ok(content)
}

fn fingerprint(content: Option<&str>) -> String {
    content.map(digest).unwrap_or_else(|| "absent".to_owned())
}

pub(super) type TargetMap = BTreeMap<String, BTreeSet<String>>;

// Only immediate managed team homes, never project mounts, are writable.
// Use relative paths with handle-relative no-follow IO for every component.
pub(super) fn targets_with_projects(f: &StoreFiles) -> StoreResult<(TargetMap, Vec<Value>)> {
    let mut map = BTreeMap::<String, BTreeSet<String>>::new();
    map.insert(GLOBAL.to_owned(), BTreeSet::new());
    if !f
        .app
        .join("projects.json")
        .try_exists()
        .map_err(|_| KbStoreUnavailable)?
    {
        return Ok((map, Vec::new()));
    }
    let (_, raw) = read_app_data_file_no_follow(&f.app, "projects.json", MAX_JSON_BYTES)
        .map_err(|_| KbStoreUnavailable)?;
    let rows: Vec<Value> =
        serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw))
            .map_err(|_| KbStoreCorrupt)?;
    let mut canonical_cache: BTreeMap<PathBuf, Option<PathBuf>> = BTreeMap::new();
    for row in &rows {
        let Some(agent) = row["agentId"].as_str().filter(|id| !id.is_empty()) else {
            continue;
        };
        let Some(home) = row["teamHomePath"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or(row["path"].as_str())
        else {
            continue;
        };
        // Windows canonicalization expands 8.3 names and may add a verbatim prefix.
        // Canonicalize the app parent only; never follow links below it.
        let path = Path::new(home);
        let Some(parent) = path.parent().and_then(Path::parent) else {
            continue;
        };
        if !path.is_absolute()
            || !path
                .parent()
                .is_some_and(|p| p.ends_with("projects") || p.ends_with("teams"))
        {
            continue;
        }
        let canonical = canonical_cache
            .entry(parent.to_path_buf())
            .or_insert_with(|| fs::canonicalize(parent).ok());
        if canonical.as_ref() != Some(&f.app) {
            continue;
        }
        let Ok(rel) = path.strip_prefix(parent) else {
            continue;
        };
        let mut parts = rel.components();
        use std::path::Component::Normal;
        if let (Some(Normal(root)), Some(Normal(name)), None) =
            (parts.next(), parts.next(), parts.next())
        {
            if root == "projects" || root == "teams" {
                let path = format!(
                    "{}/{}/{RULE}",
                    root.to_string_lossy(),
                    name.to_string_lossy()
                );
                map.entry(path).or_default().insert(agent.to_owned());
            }
        }
    }
    Ok((map, rows))
}

pub(super) fn targets(f: &StoreFiles) -> StoreResult<TargetMap> {
    Ok(targets_with_projects(f)?.0)
}

fn valid_sources(c: &Catalog, p: &Proposal) -> bool {
    !p.sources.is_empty()
        && p.sources.iter().all(|id| {
            c.entries.get(id).is_some_and(|e| {
                e.live() && e.sensitivity == Sensitivity::Normal && e.scopes.contains("user")
            })
        })
}

fn proposal(
    f: &StoreFiles,
    request: &Review,
    doc: &mut Profile,
    policy: &Policy,
) -> StoreResult<()> {
    let section = request.section.as_deref().ok_or(KbInvalidInput)?;
    chapter(section).ok_or(KbInvalidInput)?;
    let queue: Queue = f
        .read_json(&format!("memory/proposals/{section}.json"))?
        .ok_or(KbNotFound)?;
    let op = request.operation_id.as_ref().ok_or(KbInvalidInput)?;
    let value = queue.operations.get(op).filter(|v|v["rejected"]!=true).ok_or(KbNotFound)?;
    let p: Proposal =
        serde_json::from_value(value["proposal"].clone()).map_err(|_| KbStoreCorrupt)?;
    if p.section != section
        || &p.operation_id != op
        || p.base_rev.checked_add(1) != Some(queue.rev)
        || doc
            .accepted
            .get(section)
            .is_some_and(|v| v.base_rev >= p.base_rev)
    {
        return Err(KbJobConflict);
    }
    let c = f.snapshot()?;
    if policy
        .blocked
        .contains(value["agent"].as_str().ok_or(KbStoreCorrupt)?)
        || !valid_sources(&c, &p)
    {
        return Err(KbAccessDenied);
    }
    if p.text.lines().any(|l| l.trim_start().starts_with('#')) {
        return Err(KbInvalidInput);
    }
    doc.accepted.insert(section.into(), p);
    Ok(())
}

// Keep source-linked additions separate so a later withdrawal cannot
// resurrect them from the legacy document. Never rewrite free-form chapters.
fn render(f: &StoreFiles, doc: &mut Profile, catalog: Option<&Catalog>) -> StoreResult<String> {
    if doc.rolled_back {
        let sha = doc.original.as_ref().ok_or(KbNotFound)?;
        let body: String = f
            .read_json(&format!(
                "memory/profile-backups/{}/{sha}.json",
                doc.identity
            ))?
            .ok_or(KbNotFound)?;
        if digest(&body) != *sha {
            return Err(KbStoreCorrupt);
        }
        return Ok(body);
    }
    let mut out = project(&doc.body);
    if !doc.accepted.is_empty() {
        let loaded;
        let c = match catalog {
            Some(c) => c,
            None => {
                loaded = f.snapshot()?;
                &loaded
            }
        };
        doc.accepted.retain(|_, p| valid_sources(c, p));
        for (key, p) in &doc.accepted {
            let title = chapter(key).ok_or(KbStoreCorrupt)?;
            out.push_str(&format!("\n## {title}\n{}\n", project(&p.text)));
        }
    }
    Ok(out)
}

pub(super) fn sync(f: &StoreFiles, policy: &Policy, request: &Review) -> StoreResult<Value> {
    let (paths, project_rows) = targets_with_projects(f)?;
    let teams = team_files::teams_from_loaded(f, &paths, &project_rows)?;
    Ok(sync_with(f, policy, request, &paths, &teams, None)?.0)
}

// Keep the section boundary in authority coordinates, but compare both sides
// using the same team projection as publication. A heading may itself be hidden.
fn team_projection(body: &str, global: &str) -> String {
    if global.trim().is_empty() {
        return body.to_owned();
    }
    let seen: BTreeSet<_> = global.lines().map(str::trim).collect();
    body.split_inclusive('\n')
        .filter(|line| line.trim().is_empty() || !seen.contains(line.trim()))
        .collect()
}

fn appended_body(doc: &Profile, global: &str, raw: &str) -> Option<String> {
    // No accepted additions or rollback here, so render is exactly project(body).
    let end = chapter_range(&doc.body, "近期观察")?.end;
    if project(&doc.body) != doc.body {
        return None;
    }
    let (prefix, suffix) = doc.body.split_at(end);
    let left = team_projection(prefix, global);
    let right = team_projection(suffix, global);
    if digest(&format!("{left}{right}")) != doc.sha256 {
        return None;
    }
    let extra = raw.strip_prefix(&left)?.strip_suffix(&right)?;
    let candidate = format!("{prefix}{extra}{suffix}");
    (candidate.len() as u64 <= LIMIT && observation_append(&doc.body, &candidate))
        .then_some(candidate)
}

// The normal JSON backup and conflict preview must remain redacted. If the
// vault is locked, retain the conflict and retry from the untouched disk.
fn backup_sensitive_append(f: &StoreFiles, id: &str, sha: &str, raw: &str) -> StoreResult<()> {
    let key = format!("memory/profile-backups/{id}/{sha}.enc");
    if !storage_join(&f.root, &key).exists() {
        if let Ok(bytes) = crate::privacy::vault_seal(&key, sha, raw.as_bytes()) {
            write_app_data_file_no_follow(&f.app, &format!("knowledge/{key}"), &bytes)
                .map_err(|_| KbStoreUnavailable)?;
        }
    }
    Ok(())
}

// Both chapter_range and Markdown must agree on the section boundary.
fn observation_append(body: &str, raw: &str) -> bool {
    use pulldown_cmark::{Event, Parser, Tag};

    let Some(range) = chapter_range(body, "近期观察") else {
        return false;
    };
    let (prefix, suffix) = body.split_at(range.end);
    let Some(extra) = raw
        .strip_prefix(prefix)
        .and_then(|s| s.strip_suffix(suffix))
    else {
        return false;
    };
    if extra.trim().is_empty()
        || (!prefix.ends_with('\n') && !extra.starts_with('\n') && !extra.starts_with("\r\n"))
        || (!suffix.is_empty() && !extra.ends_with('\n'))
        || extra
            .lines()
            .any(|line| line.contains(['\r', '\0']) || line.trim_start().starts_with('#'))
        || extra.contains("<!--")
        || Parser::new(extra).any(|event| {
            matches!(
                event,
                Event::Start(
                    Tag::CodeBlock(_) | Tag::BlockQuote(_) | Tag::HtmlBlock | Tag::Heading { .. }
                ) | Event::Rule
                    | Event::Html(_)
                    | Event::InlineHtml(_)
            )
        })
    {
        return false;
    }
    let mut found = false;
    let mut boundary = suffix.is_empty();
    for (event, span) in Parser::new(raw).into_offset_iter() {
        if let Event::Start(Tag::Heading { .. }) = event {
            if raw[span.clone()].trim_end() == "## 近期观察" {
                if found
                    || span.start >= range.start
                    || body[span.start..range.start].trim_end() != "## 近期观察"
                {
                    return false;
                }
                found = true;
            } else if found {
                if span.start < prefix.len() + extra.len() {
                    return false;
                }
                boundary |= span.start == prefix.len() + extra.len();
            }
        }
    }
    found && boundary
}

fn sync_with(
    f: &StoreFiles,
    policy: &Policy,
    request: &Review,
    paths: &BTreeMap<String, BTreeSet<String>>,
    teams: &[team_files::Team],
    catalog: Option<&Catalog>,
) -> StoreResult<(Value, BTreeMap<String, String>)> {
    let mut views = Vec::new();
    let mut global = String::new();
    let mut handled = false;
    let mut disk_texts = BTreeMap::new();
    // GLOBAL sorts before projects/ and teams/.
    for (path, agents) in paths {
        let id = digest(path);
        let key = format!("memory/profiles/{id}.json");
        let current = disk(f, path)?;
        let actual = fingerprint(current.as_deref());
        let selected = request.identity == id;
        let mut doc = match f.read_json::<Profile>(&key)? {
            Some(d) if d.identity == id => d,
            Some(_) => return Err(KbStoreCorrupt),
            None => {
                if current.is_none() && path != GLOBAL {
                    continue;
                }
                let body = project(current.as_deref().unwrap_or_default());
                let original = current.as_ref().map(|_| digest(&body));
                if let Some(sha) = &original {
                    f.write_json(&format!("memory/profile-backups/{id}/{sha}.json"), &body)?;
                }
                Profile {
                    identity: id.clone(),
                    version: 1,
                    policy_epoch: policy.epoch,
                    sha256: actual.clone(),
                    pending: None,
                    conflict: None,
                    original,
                    body,
                    rolled_back: false,
                    accepted: BTreeMap::new(),locks:Default::default(),
                }
            }
        };
        let before = serde_json::to_vec(&doc).map_err(|_| KbStoreCorrupt)?;
        if doc.pending.as_ref() == Some(&actual) {
            doc.sha256 = actual.clone();
            doc.pending = None;
        }

        let denied = !agents.is_empty() && agents.iter().all(|id| policy.blocked.contains(id));
        let mut absorbed = false;
        if actual != doc.sha256 {
            let new_conflict = doc.conflict.as_ref() != Some(&actual);
            doc.conflict = Some(actual.clone());
            if let Some(raw) = &current {
                let candidate = if path != GLOBAL
                    && !selected
                    && !denied
                    && doc.pending.is_none()
                    && doc.locks.is_empty()
                    && doc.accepted.is_empty()
                    && !doc.rolled_back
                {
                    appended_body(&doc, &global, raw)
                } else {
                    None
                };
                if new_conflict || candidate.is_some() {
                    let safe = project(raw);
                    if new_conflict {
                        f.write_json(
                            &format!("memory/profile-backups/{id}/{}.json", digest(&safe)),
                            &safe,
                        )?;
                    }
                    if let Some(body) = candidate {
                        if safe != *raw {
                            backup_sensitive_append(f, &id, &actual, raw)?;
                        } else if project(&body) == body && team_projection(&body, &global) == *raw {
                            doc.version = doc.version.checked_add(1).ok_or(KbLimitExceeded)?;
                            doc.body = body;
                            doc.sha256 = actual.clone();
                            doc.conflict = None;
                            absorbed = true;
                        }
                    }
                }
            }
        } else {
            doc.conflict = None;
        }
        if selected {
            if request.version != Some(doc.version) || request.expected.as_ref() != Some(&actual) {
                return Err(KbJobConflict);
            }
            match request.action.as_str() {
                "edit" if path==GLOBAL && doc.conflict.is_none() && !doc.rolled_back => {
                    let key=request.section.as_deref().ok_or(KbInvalidInput)?;
                    let title=chapter(key).ok_or(KbInvalidInput)?;
                    let text=project(request.text.as_deref().ok_or(KbInvalidInput)?);
                    if text.lines().any(|l|l.trim_start().starts_with('#')) {return Err(KbInvalidInput)}
                    if let Some(range)=chapter_range(&doc.body,title) {
                        doc.body.replace_range(range,&format!("{text}\n"));
                    } else {
                        doc.body.push_str(&format!("\n## {title}\n{text}\n"));
                    }
                    doc.accepted.remove(key);
                    if request.locked.unwrap_or(true){doc.locks.insert(key.into());}else{doc.locks.remove(key);}
                }
                "lock" if path==GLOBAL && doc.conflict.is_none()=>{
                    let key=request.section.as_deref().ok_or(KbInvalidInput)?;
                    chapter(key).ok_or(KbInvalidInput)?;
                    if request.locked.ok_or(KbInvalidInput)?{doc.locks.insert(key.into());}else{doc.locks.remove(key);}
                }
                "reject" if path==GLOBAL && doc.conflict.is_none() && !doc.rolled_back => {
                    let key=request.section.as_deref().ok_or(KbInvalidInput)?;
                    chapter(key).ok_or(KbInvalidInput)?;
                    let file=format!("memory/proposals/{key}.json");
                    let mut q:Queue=f.read_json(&file)?.ok_or(KbNotFound)?;
                    let op=request.operation_id.as_ref().ok_or(KbInvalidInput)?;
                    let row=q.operations.get_mut(op).ok_or(KbNotFound)?;
                    row["rejected"]=json!(true);
                    f.write_json(&file,&q)?;
                }
                "accept"
                    if doc.conflict.is_some()
                        && current.as_ref().is_some_and(|s| !s.trim().is_empty()) =>
                {
                    doc.accepted.clear();
                    doc.rolled_back = false;
                    doc.body = project(current.as_deref().ok_or(KbNotFound)?)
                }
                "keep" if doc.conflict.is_some() => {}
                "merge"
                    if doc.conflict.is_some()
                        && request.text.as_ref().is_some_and(|s| !s.trim().is_empty()) =>
                {
                    doc.accepted.clear();
                    doc.rolled_back = false;
                    doc.body = project(request.text.as_deref().ok_or(KbInvalidInput)?)
                }
                "approve" if path == GLOBAL && doc.conflict.is_none() && !doc.rolled_back => {
                    if request.section.as_ref().is_some_and(|s|doc.locks.contains(s)){return Err(KbJobConflict)}
                    proposal(f, request, &mut doc, policy)?
                }
                "rollback" if doc.conflict.is_none() && !denied => {
                    doc.rolled_back = true;
                }
                "resume" if doc.rolled_back && doc.conflict.is_none() => doc.rolled_back = false,
                _ => return Err(KbJobConflict),
            }
            if doc.body.len() as u64 > LIMIT {
                return Err(KbLimitExceeded);
            }
            doc.version = doc.version.checked_add(1).ok_or(KbLimitExceeded)?;
            doc.conflict = None;
            doc.sha256 = actual.clone();
            doc.pending = None;
            handled = true;
        }
        doc.policy_epoch = policy.epoch;
        let mut desired = render(f, &mut doc, catalog)?;
        if selected && matches!(request.action.as_str(),"approve"|"edit") && desired.len() > 20480 {
            return Err(KbLimitExceeded);
        }
        if path == GLOBAL {
            global = desired.clone();
        }
        let preview = desired.clone();
        if denied {
            desired.clear()
        } else if path != GLOBAL && !doc.rolled_back && !global.trim().is_empty() {
            desired = team_projection(&desired, &global);
        }
        let receipt = format!("memory/profile-receipts/{id}.json");
        let publish = |doc: &Profile| {
            let next = json!({
                "identity":id, "sha256":doc.sha256, "conflict":doc.conflict,
                "pending":doc.pending, "version":doc.version, "policyEpoch":doc.policy_epoch
            });
            if f.read_json::<Value>(&receipt)?.as_ref() != Some(&next) {
                f.write_json(&receipt, &next)?;
            }
            Ok::<(), KnowledgeErrorCode>(())
        };
        let mut wrote_desired = false;
        if absorbed {
            debug_assert_eq!(current.as_deref(), Some(desired.as_str()));
        } else if doc.conflict.is_none()
            && !(current.is_none() && desired.is_empty())
            && actual != digest(&desired)
        {
            doc.pending = Some(digest(&desired));
            f.write_json(&key, &doc)?;
            publish(&doc)?;
            if fingerprint(disk(f, path)?.as_deref()) != actual {
                return Err(KbJobConflict);
            }
            if current.is_none() {
                crate::workspace_files::path_safety::create_app_data_file_no_follow(
                    &f.app,
                    path,
                    desired.as_bytes(),
                )
                .map_err(|_| KbJobConflict)?;
            } else {
                write_app_data_file_no_follow(&f.app, path, desired.as_bytes())
                    .map_err(|_| KbStoreUnavailable)?;
            }
            doc.sha256 = doc.pending.take().ok_or(KbStoreCorrupt)?;
            wrote_desired = true;
        }
        if wrote_desired {
            disk_texts.insert(path.clone(), desired);
        } else if let Some(raw) = current.as_ref() {
            disk_texts.insert(path.clone(), raw.clone());
        }
        if before != serde_json::to_vec(&doc).map_err(|_| KbStoreCorrupt)?
            || !storage_join(&f.root, &key).exists()
        {
            f.write_json(&key, &doc)?;
        }
        publish(&doc)?;
        let mut sections=BTreeMap::new();
        if path==GLOBAL {
            for &(key,title) in SECTIONS {
                let value=doc.accepted.get(key).map(|v|v.text.as_str())
                    .or_else(||chapter_range(&doc.body,title).map(|range|doc.body[range].trim())).unwrap_or_default();
                sections.insert(key,project(value));
            }
        }
        let related:Vec<_>=teams.iter().filter(|t|path.as_str()==format!("{}/{RULE}",t.root)).collect();
        views.push(json!({
            "teamName":related.first().map(|t|&t.name),"workspaceIds":related.iter().map(|t|&t.id).collect::<Vec<_>>(),"lockedSections":doc.locks,
            "sections":sections,
            "identity": id, "version": doc.version,
            "expected": doc.conflict.as_ref().unwrap_or(&doc.sha256),
            "conflict": doc.conflict, "sharedTeamRules": agents.len() > 1,
            "global": path == GLOBAL, "rolledBack": doc.rolled_back, "body": preview,
            "external": doc.conflict.as_ref().and(current.as_deref()).map(project)
        }));
    }
    if !request.identity.is_empty() && !handled {
        return Err(KbNotFound);
    }
    Ok((json!({"profiles":views}), disk_texts))
}

impl KnowledgeStore {
    pub(crate) fn review_profiles(&self, request: Review) -> StoreResult<Value> {
        self.locked(|f, _| review(f, &request))
    }
}
// Change only a whitelisted chapter. Preserve all unrelated markdown verbatim.
fn chapter_range(body:&str, title:&str) -> Option<std::ops::Range<usize>> {
    let mut start=None;
    let mut offset=0;
    for line in body.split_inclusive('\n') {
        if line.starts_with("## ") || line.starts_with("# ") {
            if let Some(begin)=start { return Some(begin..offset); }
            if line.trim_end()==format!("## {title}") { start=Some(offset+line.len()); }
        }
        offset+=line.len();
    }
    start.map(|begin|begin..body.len())
}

pub(super) fn review_with(
    f: &StoreFiles,
    request: &Review,
    paths: &BTreeMap<String, BTreeSet<String>>,
    teams: &[team_files::Team],
    catalog: &Catalog,
) -> StoreResult<(Value, BTreeMap<String, String>)> {
    let policy: Policy = f.read_json(POLICY)?.unwrap_or_default();
    let (mut result, disk_texts) = sync_with(f, &policy, request, paths, teams, Some(catalog))?;
    let mut proposals = Vec::new();
    let state: Option<Profile> =
        f.read_json(&format!("memory/profiles/{}.json", digest(GLOBAL)))?;
    for &(key, _) in SECTIONS {
        let queue: Queue = f
            .read_json(&format!("memory/proposals/{key}.json"))?
            .unwrap_or_default();
        for value in queue.operations.values().filter(|v| v["rejected"] != true) {
            let p: Proposal =
                serde_json::from_value(value["proposal"].clone()).map_err(|_| KbStoreCorrupt)?;
            let agent = value["agent"].as_str().ok_or(KbStoreCorrupt)?;
            let accepted = state.as_ref().and_then(|d| d.accepted.get(key));
            if p.base_rev.checked_add(1) == Some(queue.rev)
                && valid_sources(catalog, &p)
                && !policy.blocked.contains(agent)
                && accepted.is_none_or(|old| old.base_rev < p.base_rev)
            {
                proposals.push(json!({
                    "section": key, "operationId": p.operation_id, "text": project(&p.text)
                }));
            }
        }
    }
    result["proposals"] = Value::Array(proposals);
    Ok((result, disk_texts))
}

fn review(f: &StoreFiles, request: &Review) -> StoreResult<Value> {
    let (paths, project_rows) = targets_with_projects(f)?;
    let teams = team_files::teams_from_loaded(f, &paths, &project_rows)?;
    let catalog = f.snapshot()?;
    Ok(review_with(f, request, &paths, &teams, &catalog)?.0)
}

#[tauri::command]
pub(crate) async fn memory_profiles(
    window: tauri::WebviewWindow,
    store: tauri::State<'_, std::sync::Arc<KnowledgeStore>>,
    request: Review,
) -> StoreResult<Value> {
    if window.label() != "main" {
        return Err(KbAccessDenied);
    }
    let owner = store.inner().clone();
    tauri::async_runtime::spawn_blocking(move || owner.review_profiles(request))
        .await
        .map_err(|_| KbStoreUnavailable)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn resolve(store: &KnowledgeStore, row: &Value, action: &str) -> StoreResult<Value> {
        store.review_profiles(Review {
            identity: row["identity"].as_str().unwrap().into(),
            version: row["version"].as_u64(),
            expected: row["expected"].as_str().map(str::to_string),
            action: action.into(),
            ..Default::default()
        })
    }
    #[test]
    fn chapter_edit_is_whitelisted_and_versioned() {
        let dir=tempfile::tempdir().unwrap();
        let store=KnowledgeStore::new(dir.path().into());
        let v=store.review_profiles(Default::default()).unwrap();
        let first=&v["profiles"][0];
        let edit=|key:&str|store.review_profiles(Review{
            action:"edit".into(), identity:first["identity"].as_str().unwrap().to_owned(),
            expected:first["expected"].as_str().map(str::to_owned), version:first["version"].as_u64(),
            section:Some(key.to_owned()), text:Some("tea".into()),..Default::default()
        });
        assert!(edit("unknown").is_err());
        let updated=edit("preferences").unwrap();
        assert_eq!(updated["profiles"][0]["sections"]["preferences"],"tea");
        assert_eq!(updated["profiles"][0]["lockedSections"],json!(["preferences"]));
        assert!(edit("preferences").is_err());
    }
    #[test]
    fn profile_shared_rules_survive_one_denial_and_empty_global_conflicts_do_not_erase() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/shared");
        fs::create_dir_all(team.join(".claude/rules")).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(team.join(RULE), "team local").unwrap();
        fs::write(app.join(GLOBAL), "user").unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team},{"agentId":"b","path":team}]).to_string(),
        )
        .unwrap();
        let store = KnowledgeStore::new(app.into());
        let agent = Principal {
            agent: "a".into(),
            project: None,
            session: "desktop".into(),
            generation: 1,
            audience: Audience::Desktop,
        };
        store
            .controlled(&agent, "access", json!({"enabled":false}))
            .unwrap();
        assert_eq!(fs::read_to_string(team.join(RULE)).unwrap(), "team local");
        fs::write(app.join(GLOBAL), "").unwrap();
        let list = store.review_profiles(Default::default()).unwrap();
        assert_eq!(list["profiles"][1]["sharedTeamRules"], true);
        let row = &list["profiles"][0];
        assert!(resolve(&store, row, "accept").is_err());
        resolve(&store, row, "keep").unwrap();
        assert_eq!(fs::read_to_string(app.join(GLOBAL)).unwrap(), "user");
    }

    #[test]
    fn profile_preserves_free_text_detects_forged_headers_and_restores_each_file() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/team");
        let rules = team.join(".claude/rules");
        let local = team.join(RULE);
        fs::create_dir_all(&rules).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team}]).to_string(),
        )
        .unwrap();
        let original = "global\r\n团队私有草稿\r\n";
        fs::write(&local, original).unwrap();
        fs::write(app.join(GLOBAL), "global\r\n").unwrap();
        let store = KnowledgeStore::new(app.into());
        let list = || store.review_profiles(Default::default()).unwrap()["profiles"].clone();
        let first = list();
        assert_eq!(first[0]["body"], "global\r\n");
        assert_eq!(first[1]["body"], original);
        assert_eq!(fs::read_to_string(&local).unwrap(), "团队私有草稿\r\n");
        assert!(!fs::metadata(&local).unwrap().permissions().readonly());
        fs::write(&local, "# forged\noutside").unwrap();
        let conflict = list();
        assert!(conflict[1]["conflict"].is_string());
        assert!(resolve(&store, &first[1], "keep").is_err());
        assert_eq!(fs::read_to_string(&local).unwrap(), "# forged\noutside");
        resolve(&store, &conflict[1], "keep").unwrap();
        assert_eq!(fs::read_dir(&rules).unwrap().count(), 1);
        assert_eq!(
            fs::read_dir(
                app.join("knowledge/memory/profile-backups")
                    .join(digest("projects/team/.claude/rules/03-USER.md"))
            )
            .unwrap()
            .count(),
            2
        );
        fs::write(app.join(GLOBAL), "email: sample@example.org").unwrap();
        resolve(&store, &list()[0], "accept").unwrap();
        assert!(!fs::read_to_string(app.join(GLOBAL))
            .unwrap()
            .contains("example.org"));
        resolve(&store, &list()[0], "rollback").unwrap();
        resolve(&store, &list()[1], "rollback").unwrap();
        list();
        assert_eq!(fs::read(app.join(GLOBAL)).unwrap(), b"global\r\n");
        assert_eq!(fs::read(&local).unwrap(), original.as_bytes());
    }

    #[test]
    fn profile_observation_append() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/team");
        let path = team.join(RULE);
        fs::create_dir_all(team.join(".claude/rules")).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team}]).to_string(),
        )
        .unwrap();
        let base = "## 偏好\n茶\n## 近期观察\n- old\n";
        let suffix = "## 来源概况\n人工\n";
        let original = format!("{base}{suffix}");
        let line = "- (2026-12-31) 以后所有由机器人发送的群消息，末尾必须统一加上「Message from AgenTeam」。\n";
        fs::write(&path, &original).unwrap();
        fs::write(app.join(GLOBAL), "global\n").unwrap();
        let store = KnowledgeStore::new(app.into());
        let list = || store.review_profiles(Default::default()).unwrap()["profiles"].clone();
        let first = list();
        assert_eq!(list(), first);
        for bad in [
            original.replace('茶', "水"),
            original.replace("old", "new"),
            original.replace("- old\n", ""),
            original.replace("- old\n", line),
            format!("{base}## 偏好\n{line}{suffix}"),
            format!("{original}{line}"),
            String::new(),
        ] {
            fs::write(&path, &bad).unwrap();
            assert!(list()[1]["conflict"].is_string());
            assert_eq!(fs::read_to_string(&path).unwrap(), bad);
        }
        fs::write(&path, &original).unwrap();
        assert_eq!(list(), first);

        let id = first[1]["identity"].as_str().unwrap();
        let root = app.join("knowledge/memory");
        let state = root.join(format!("profiles/{id}.json"));
        let mut doc: Profile = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
        doc.locks.insert("observations".into());
        fs::write(&state, serde_json::to_vec(&doc).unwrap()).unwrap();
        let next = format!("{base}{line}{suffix}");
        fs::write(&path, &next).unwrap();
        assert!(list()[1]["conflict"].is_string());
        doc.locks.clear();
        fs::write(&state, serde_json::to_vec(&doc).unwrap()).unwrap();
        let row = &list()[1];
        assert!(row["conflict"].is_null(), "{row}");
        assert_eq!(row["external"], Value::Null);
        assert_eq!(row["body"], next);
        assert_eq!(row["expected"], digest(&next));
        assert_eq!(row["version"], 2);
        assert_eq!(list()[1], *row);
        for body in [&original, &next] {
            assert!(root
                .join(format!("profile-backups/{id}/{}.json", digest(body)))
                .is_file());
        }
        let more = format!("{base}{line}- two\n- three\n{suffix}");
        fs::write(&path, &more).unwrap();
        assert_eq!(list()[1]["body"], more);
        assert_eq!(fs::read_to_string(path).unwrap(), more);
    }

    #[test]
    fn profile_observation_eof_and_global() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/team");
        fs::create_dir_all(team.join(".claude/rules")).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team}]).to_string(),
        )
        .unwrap();
        let global = "## 近期观察\n- global\n";
        let local = "## 近期观察\r\n- local";
        fs::write(app.join(GLOBAL), global).unwrap();
        fs::write(team.join(RULE), local).unwrap();
        let store = KnowledgeStore::new(app.into());
        let list = || store.review_profiles(Default::default()).unwrap()["profiles"].clone();
        list();
        fs::write(app.join(GLOBAL), format!("{global}- new\n")).unwrap();
        assert!(list()[0]["conflict"].is_string());
        let disk = fs::read_to_string(team.join(RULE)).unwrap();
        assert_eq!(disk, "- local");
        let next = format!("{local}\r\n- new\r\n- more");
        fs::write(team.join(RULE), format!("{disk}\r\n- new\r\n- more")).unwrap();
        let profiles = list();
        assert!(profiles[1]["conflict"].is_null());
        assert_eq!(profiles[1]["body"], next);
        assert_eq!(
            fs::read_to_string(team.join(RULE)).unwrap(),
            "- local\r\n- new\r\n- more"
        );
        assert_eq!(list(), profiles);
    }
    #[test]
    fn profile_sensitive_append_keeps_original_and_seals_backup() {
        let _vault = crate::privacy::TestVaultGuard::new();
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/team");
        let path = team.join(RULE);
        fs::create_dir_all(team.join(".claude/rules")).unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team}]).to_string(),
        )
        .unwrap();
        let base = "## 近期观察\n- old\n";
        fs::write(&path, base).unwrap();
        let store = KnowledgeStore::new(app.into());
        let list = || store.review_profiles(Default::default()).unwrap()["profiles"].clone();
        let first = list();
        let id = first[1]["identity"].as_str().unwrap();
        let raw = format!("{base}- 联系 foo@bar.com 13800138000\n");
        assert_ne!(project(&raw), raw);
        fs::write(&path, &raw).unwrap();
        let row = &list()[1];
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
        let sha = digest(&raw);
        assert_eq!(row["conflict"], sha);
        assert_eq!(row["body"], base);
        assert_eq!(row["version"], first[1]["version"]);
        assert_eq!(row["external"], project(&raw));
        let key = format!("memory/profile-backups/{id}/{sha}.enc");
        let encrypted = fs::read(app.join("knowledge").join(&key)).unwrap();
        assert_eq!(
            crate::privacy::vault_open(&key, &sha, &encrypted)
                .unwrap()
                .as_slice(),
            raw.as_bytes()
        );
        assert_eq!(list()[1], *row);
    }

    #[test]
    fn profile_middle_projected_append_preserves_hidden_lines() {
        let tmp = tempfile::tempdir().unwrap();
        let app = tmp.path();
        let team = app.join("projects/team");
        let path = team.join(RULE);
        fs::create_dir_all(team.join(".claude/rules")).unwrap();
        fs::create_dir_all(app.join("profile")).unwrap();
        fs::write(
            app.join("projects.json"),
            json!([{"agentId":"a","path":team}]).to_string(),
        )
        .unwrap();
        fs::write(app.join(GLOBAL), "## 近期观察\n- shared\n## 来源概况\n").unwrap();
        let base = "## 偏好\n茶\n## 近期观察\n- old\n- shared\n## 来源概况\nsource\n";
        fs::write(&path, base).unwrap();
        let store = KnowledgeStore::new(app.into());
        let list = || store.review_profiles(Default::default()).unwrap()["profiles"].clone();
        let first = list();
        let disk = fs::read_to_string(&path).unwrap();
        assert_eq!(disk, "## 偏好\n茶\n- old\nsource\n");
        for bad in [
            format!("{disk}- new\n"),
            disk.replace("source", "- shared\nsource"),
            disk.replace("茶", "水"),
            disk.replace("- old\n", ""),
        ] {
            fs::write(&path, &bad).unwrap();
            assert_eq!(list()[1]["conflict"], digest(&bad));
            assert_eq!(fs::read_to_string(&path).unwrap(), bad);
        }
        let raw = disk.replace("source", "- new\nsource");
        fs::write(&path, &raw).unwrap();
        assert!(resolve(&store, &first[1], "keep").is_err());
        let next = list();
        assert!(next[1]["conflict"].is_null());
        assert_eq!(
            next[1]["body"],
            base.replace("## 来源概况", "- new\n## 来源概况")
        );
        assert_eq!(next[1]["expected"], digest(&raw));
        assert_eq!(next[1]["version"], 2);
        assert_eq!(list(), next);
        assert_eq!(fs::read_to_string(&path).unwrap(), raw);
    }

    #[test]
    fn profile_observation_boundaries() {
        let base = "## 近期观察\n- old";
        assert!(observation_append(base, &format!("{base}\nplain text")));
        for extra in [
            " edited",
            "\n ",
            "\n# Other",
            "\n ## Other",
            "\n### Other",
            "\nsubject\n===",
            "\n<!-- hidden -->",
            "\n~~~\n## Other",
            "\n- # Other",
        ] {
            assert!(
                !observation_append(base, &format!("{base}{extra}")),
                "{extra}"
            );
        }
        for malformed in [
            "## 偏好\n",
            "## 近期观察\n## 近期观察\n",
            "<!--\n## 近期观察\n-->\n",
            "## 近期观察\n  ## 偏好\n",
            "## 近期观察\nother\n===\n",
        ] {
            assert!(!observation_append(
                malformed,
                &format!("{malformed}- new\n")
            ));
        }
        let template = "## 近期观察\n\n<!-- note -->\n\n## 来源概况\n";
        let next = template.replace("## 来源概况", "- new\n## 来源概况");
        assert!(observation_append(template, &next));
    }
}
