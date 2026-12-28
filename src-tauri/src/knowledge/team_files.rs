use super::*;

#[derive(Clone)]
pub(super) struct Team {
    pub bound: Vec<String>,
    pub id: String,
    pub name: String,
    pub agent: String,
    pub root: String,
    pub cwd: PathBuf,
}
pub(super) fn teams_from_loaded(
    f: &StoreFiles,
    targets: &BTreeMap<String, BTreeSet<String>>,
    rows: &[Value],
) -> StoreResult<Vec<Team>> {
    if targets.len() <= 1 {
        return Ok(vec![]);
    }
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
        Value::Null
    };
    let mut out = vec![];
    let mut ids = BTreeSet::new();
    let mut canonical_cache: BTreeMap<PathBuf, Option<PathBuf>> = BTreeMap::new();
    for row in rows {
        let (Some(id), Some(agent), Some(path)) = (
            row["id"].as_str(),
            row["agentId"].as_str(),
            row["path"].as_str(),
        ) else {
            continue;
        };
        if !valid_scope(&format!("team:{id}")) || !ids.insert(id.to_owned()) {
            return Err(KbStoreCorrupt);
        }
        if row["internal"] == true || row["isInternal"] == true {
            continue;
        }
        let home = Path::new(
            row["teamHomePath"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(path),
        );
        let Some(base) = home.parent().and_then(Path::parent) else {
            continue;
        };
        if !home.is_absolute() {
            continue;
        }
        let canonical = canonical_cache
            .entry(base.to_path_buf())
            .or_insert_with(|| fs::canonicalize(base).ok());
        if canonical.as_ref() != Some(&f.app)
            || !fs::symlink_metadata(home).is_ok_and(|m| m.is_dir() && !metadata_is_link_like(&m))
            || !fs::symlink_metadata(home.parent().ok_or(KbInvalidInput)?)
                .is_ok_and(|m| m.is_dir() && !metadata_is_link_like(&m))
        {
            continue;
        }
        let root = home
            .strip_prefix(base)
            .map_err(|_| KbInvalidInput)?
            .to_string_lossy()
            .replace('\\', "/");
        if !targets
            .get(&format!("{root}/.claude/rules/03-USER.md"))
            .is_some_and(|set| set.contains(agent))
        {
            continue;
        }
        let cfg = config["agents"]
            .as_array()
            .and_then(|v| v.iter().find(|a| a["id"] == agent))
            .unwrap_or(&Value::Null);
        let bound = cfg["knowledgeBaseIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        let name = cfg["name"]
            .as_str()
            .or(row["displayName"].as_str())
            .or(row["name"].as_str())
            .or_else(|| home.file_name()?.to_str())
            .unwrap_or(id);
        out.push(Team {
            bound,
            id: id.into(),
            name: name.into(),
            agent: agent.into(),
            root,
            cwd: path.into(),
        });
    }
    Ok(out)
}

pub(super) fn teams(f: &StoreFiles) -> StoreResult<Vec<Team>> {
    let (targets, rows) = profile::targets_with_projects(f)?;
    teams_from_loaded(f, &targets, &rows)
}
pub(super) fn owner(f: &StoreFiles, v: Option<&str>) -> StoreResult<String> {
    let value = v.ok_or(KbInvalidInput)?;
    if value == "user"
        || (value.starts_with("team:")
            && teams(f)?.iter().any(|t| format!("team:{}", t.id) == value))
    {
        Ok(value.into())
    } else {
        Err(KbInvalidInput)
    }
}
pub(super) fn sha(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}
pub(super) fn names(root: &Path, dir: &str) -> Vec<String> {
    let mut names = vec![];
    let mut path = root.to_owned();
    for part in dir.split('/') {
        path.push(part);
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir() && !metadata_is_link_like(&m)) {
            return vec![];
        }
    }
    if let Ok(entries) = fs::read_dir(path) {
        for e in entries.flatten() {
            if let Some(name) = e
                .file_name()
                .to_str()
                .filter(|s| s.ends_with(".md") && !s.contains([':', '\\']))
            {
                names.push(format!("{dir}/{name}"))
            }
        }
    }
    names.sort();
    names
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Block {
    id: String,
    path: String,
    title: String,
    category: String,
    text: String,
    start: usize,
    end: usize,
    revision: String,
}
fn split_with_rev(
    team: &Team,
    path: &str,
    raw: &str,
    category: &str,
    revision: &str,
) -> Vec<Block> {
    let mut out = vec![];
    let mut title = String::new();
    let mut seen = BTreeMap::new();
    let mut at = 0;
    let mut start = 0;
    for line in raw.split_inclusive('\n').chain(std::iter::once("")) {
        let stripped = line.trim_start_matches('#');
        if line.is_empty() || (stripped.len() != line.len() && stripped.starts_with(' ')) {
            let chunk = &raw[start..at];
            let text = chunk.trim_matches(['\n', '\r']);
            if !text.trim().is_empty() {
                let offset = start + chunk.len() - chunk.trim_start_matches(['\n', '\r']).len();
                let index = seen.entry(title.clone()).or_insert(0);
                let id = format!("tf:{}:{}:{}:{}", team.id, path, sha(&title), index);
                *index += 1;
                out.push(Block {
                    id,
                    path: path.into(),
                    title: title.clone(),
                    category: category.into(),
                    text: text.into(),
                    start: offset,
                    end: offset + text.len(),
                    revision: revision.to_owned(),
                });
            }
            title = stripped.trim().into();
            start = at + line.len();
        }
        at += line.len();
    }
    out
}
type Locks = BTreeMap<String, Block>;
fn key(t: &Team) -> String {
    format!("memory/file-locks/{}.json", sha(&t.id))
}
fn collect_team_paths(app: &Path, t: &Team) -> Vec<(String, &'static str)> {
    let mut paths = vec![(
        format!("{}/.claude/rules/04-MEMORY.md", t.root),
        "long_term",
    )];
    paths.extend(
        names(app, &format!("{}/memory/topics", t.root))
            .into_iter()
            .map(|s| (s, "topic")),
    );
    paths.extend(
        names(app, &format!("{}/memory", t.root))
            .into_iter()
            .filter(|s| {
                chrono::NaiveDate::parse_from_str(s.rsplit('/').next().unwrap_or(""), "%Y-%m-%d.md")
                    .is_ok()
            })
            .map(|s| (s, "journal")),
    );
    paths
}
fn blocks_with_revisions(
    f: &StoreFiles,
    t: &Team,
) -> StoreResult<(BTreeMap<String, Block>, BTreeMap<String, String>)> {
    let paths = collect_team_paths(&f.app, t);
    let mut map = BTreeMap::new();
    let mut revisions = BTreeMap::new();
    for (path, category) in paths {
        if let Some(raw) = profile::disk(f, &path)? {
            let revision = sha(&raw);
            for block in split_with_rev(t, &path, &raw, category, &revision) {
                map.insert(block.id.clone(), block);
            }
            revisions.insert(path, revision);
        } else {
            revisions.insert(path, sha(""));
        }
    }
    Ok((map, revisions))
}
fn blocks(f: &StoreFiles, t: &Team) -> StoreResult<BTreeMap<String, Block>> {
    Ok(blocks_with_revisions(f, t)?.0)
}
fn build_team_rows(
    f: &StoreFiles,
    t: &Team,
    mut blocks: BTreeMap<String, Block>,
    mut revisions: BTreeMap<String, String>,
) -> StoreResult<Vec<Value>> {
    let locks: Locks = f.read_json(&key(t))?.unwrap_or_default();
    for (id, b) in &locks {
        blocks.entry(id.clone()).or_insert_with(|| b.clone());
    }
    let mut rows = vec![];
    for (id, b) in blocks {
        let lock = locks.get(&id);
        if !b.path.starts_with(&format!("{}/", t.root)) {
            return Err(KbStoreCorrupt);
        }
        if !revisions.contains_key(&b.path) {
            revisions.insert(
                b.path.clone(),
                sha(&profile::disk(f, &b.path)?.unwrap_or_default()),
            );
        }
        let revision = &revisions[&b.path];
        let missing = revision != &b.revision;
        let conflict = missing || lock.is_some_and(|l| l.text != b.text);
        rows.push(json!({"id":id,"teamName":t.name,"workspaceId":t.id,"owner":format!("team:{}",t.id),"origin":"team_file","category":b.category,"title":b.title,"path":b.path,"revision":revision,"currentDiskText":if missing{""}else{&b.text},"text":if missing{""}else{&b.text},"locked":lock.is_some(),"lockedText":lock.map(|l|&l.text),"state":if conflict{"conflict"}else{"active"}}));
    }
    Ok(rows)
}
pub(super) fn rows(f: &StoreFiles, t: &Team) -> StoreResult<Vec<Value>> {
    let (blocks, revisions) = blocks_with_revisions(f, t)?;
    build_team_rows(f, t, blocks, revisions)
}
pub(super) fn rows_for_teams(f: &StoreFiles, teams: &[Team]) -> StoreResult<Vec<Value>> {
    if teams.is_empty() {
        return Ok(Vec::new());
    }
    let mut items: Vec<(usize, String, &'static str)> = Vec::new();
    for (team_idx, t) in teams.iter().enumerate() {
        for (path, category) in collect_team_paths(&f.app, t) {
            items.push((team_idx, path, category));
        }
    }
    if items.len() <= 4 {
        let mut out = Vec::new();
        for t in teams {
            out.extend(rows(f, t)?);
        }
        return Ok(out);
    }

    type ReadItem = (usize, String, StoreResult<Option<(String, Vec<Block>)>>);
    let app = &f.app;
    let workers = items.len().min(12);
    let chunk_size = items.len().div_ceil(workers);
    let mut results: Vec<ReadItem> = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(workers);
        for chunk in items.chunks(chunk_size) {
            handles.push(scope.spawn(move || {
                let mut local = Vec::with_capacity(chunk.len());
                for (team_idx, path, category) in chunk {
                    let team = &teams[*team_idx];
                    let res = profile::disk_at_app(app, path).map(|opt| {
                        opt.map(|raw| {
                            let revision = sha(&raw);
                            let parsed = split_with_rev(team, path, &raw, category, &revision);
                            (revision, parsed)
                        })
                    });
                    local.push((*team_idx, path.clone(), res));
                }
                local
            }));
        }
        let mut combined = Vec::with_capacity(items.len());
        for handle in handles {
            combined.extend(handle.join().expect("team file reader thread panicked"));
        }
        combined
    });

    let empty_sha = sha("");
    let mut per_team_blocks: Vec<BTreeMap<String, Block>> = vec![BTreeMap::new(); teams.len()];
    let mut per_team_revs: Vec<BTreeMap<String, String>> = vec![BTreeMap::new(); teams.len()];
    for (team_idx, path, res) in results.drain(..) {
        match res? {
            Some((revision, parsed)) => {
                #[cfg(test)]
                if path.ends_with(".md") {
                    crate::knowledge::store::io_metrics::record_md_disk_read(&path);
                }
                for block in parsed {
                    per_team_blocks[team_idx].insert(block.id.clone(), block);
                }
                per_team_revs[team_idx].insert(path, revision);
            }
            None => {
                per_team_revs[team_idx].insert(path, empty_sha.clone());
            }
        }
    }

    let mut out = Vec::new();
    for ((t, blocks), revisions) in teams
        .iter()
        .zip(per_team_blocks)
        .zip(per_team_revs)
    {
        out.extend(build_team_rows(f, t, blocks, revisions)?);
    }
    Ok(out)
}
pub(super) fn change(f: &StoreFiles, r: &Value) -> StoreResult<Value> {
    let id = r["id"].as_str().ok_or(KbInvalidInput)?;
    let t = teams(f)?
        .into_iter()
        .find(|t| id.starts_with(&format!("tf:{}:", t.id)))
        .ok_or(KbNotFound)?;
    let mut locks: Locks = f.read_json(&key(&t))?.unwrap_or_default();
    let current = blocks(f, &t)?.remove(id);
    let missing = current.is_none();
    let mut b = current
        .or_else(|| locks.get(id).cloned())
        .ok_or(KbNotFound)?;
    if !b.path.starts_with(&format!("{}/", t.root)) || b.category == "journal" {
        return Err(KbAccessDenied);
    }
    let mut raw = profile::disk(f, &b.path)?.unwrap_or_default();
    if r["revision"] != sha(&raw) {
        return Err(KbJobConflict);
    }
    if r["action"] != "merge" && (missing || locks.get(id).is_some_and(|l| l.text != b.text)) {
        return Err(KbJobConflict);
    }
    let locked = r["locked"].as_bool().unwrap_or(true);
    if r["action"] != "lock" {
        let text = if r["action"] == "forget" {
            ""
        } else {
            r["text"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && s.len() <= 65536)
                .ok_or(KbInvalidInput)?
        };
        if text.lines().any(|s| s.starts_with('#')) {
            return Err(KbInvalidInput);
        }
        let nl = if raw.contains("\r\n") { "\r\n" } else { "\n" };
        b.text = text.replace("\r\n", "\n").replace('\n', nl);
        if missing {
            let heading = if b.title.is_empty() {
                String::new()
            } else {
                format!("## {}{nl}", b.title)
            };
            if b.title.is_empty() {
                raw.insert_str(0, &format!("{}{nl}", b.text));
            } else {
                raw.push_str(&format!("{nl}{heading}{}{nl}", b.text));
            }
        } else {
            raw.replace_range(b.start..b.end, &b.text);
        }
        if raw.len() > 256 * 1024 {
            return Err(KbLimitExceeded);
        }
        if r["revision"] != sha(&profile::disk(f, &b.path)?.unwrap_or_default()) {
            return Err(KbJobConflict);
        }
        write_app_data_file_no_follow(&f.app, &b.path, raw.as_bytes())
            .map_err(|_| KbStoreUnavailable)?;
        b.revision = sha(&raw);
    }
    if locked && r["action"] != "forget" {
        locks.insert(id.into(), b);
    } else {
        locks.remove(id);
    }
    f.write_json(&key(&t), &locks)?;
    Ok(json!({"id":id,"revision":sha(&raw),"affected":1}))
}

pub(super) fn copy(f: &StoreFiles, r: &Value) -> StoreResult<Value> {
    let teams = teams(f)?;
    let target = teams
        .iter()
        .find(|t| r["targetWorkspaceId"] == t.id)
        .ok_or(KbInvalidInput)?;
    let id = r["id"].as_str().ok_or(KbInvalidInput)?;
    let src = teams
        .iter()
        .find(|t| id.starts_with(&format!("tf:{}:", t.id)))
        .ok_or(KbNotFound)?;
    let block = blocks(f, src)?.remove(id).ok_or(KbNotFound)?;
    if r["revision"] != block.revision {
        return Err(KbJobConflict);
    }
    let path = format!("{}/.claude/rules/04-MEMORY.md", target.root);
    let before = profile::disk(f, &path)?.unwrap_or_default();
    let nl = if before.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let next = format!(
        "{before}{nl}## {}{nl}{}{nl}",
        block.title,
        block.text.replace("\r\n", "\n").replace('\n', nl)
    );
    if next.len() > 256 * 1024 {
        return Err(KbLimitExceeded);
    }
    if profile::disk(f, &path)?.unwrap_or_default() != before {
        return Err(KbJobConflict);
    }
    write_app_data_file_no_follow(&f.app, &path, next.as_bytes())
        .map_err(|_| KbStoreUnavailable)?;
    Ok(json!({"revision":sha(&next)}))
}

const RECEIPTS: &str = "memory/file-lock-receipts.json";
pub(super) fn receipts(f: &StoreFiles) -> StoreResult<Vec<Value>> {
    Ok(f.read_json(RECEIPTS)?.unwrap_or_default())
}

// The automatic writer must supply the exact bytes it published. A later
// external edit wins. Never expose writer attribution as a renderer parameter.
impl KnowledgeStore {
    pub fn reconcile_team_file_locks(
        &self,
        workspace: &str,
        published: &BTreeMap<String, String>,
    ) -> StoreResult<Value> {
        self.locked(|f,_|{
        let team=teams(f)?.into_iter().find(|t|t.id==workspace).ok_or(KbNotFound)?;
        let mut restored=vec![];
        let mut expected=published.clone();
        for row in rows(f,&team)?{
            if row["state"]!="conflict"{continue}
            let path=row["path"].as_str().ok_or(KbStoreCorrupt)?;
            let Some(revision)=expected.get(path) else{continue};
            if published.get(path).map(String::as_str)!=row["revision"].as_str(){continue}
            let result=change(f,&json!({"action":"merge","id":row["id"],"revision":revision,"text":row["lockedText"]}))?;
            expected.insert(path.to_string(),result["revision"].as_str().ok_or(KbStoreCorrupt)?.into());
            restored.push(row["id"].clone());
        }
        let result=json!({"restoredBlocks":restored.len(),"ids":restored,"workspaceId":workspace,"at":Utc::now().timestamp_millis()});
        if !restored.is_empty(){
            let mut history=receipts(f)?;
            history.push(result.clone());
            f.write_json(RECEIPTS,&history)?;
        }
        Ok(result)
    })
    }
}
