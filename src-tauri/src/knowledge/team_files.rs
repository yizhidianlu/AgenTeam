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
fn strip_html_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 4..];
        if let Some(end) = after_open.find("-->") {
            rest = &after_open[end + 3..];
        } else {
            // Unclosed comment: keep remainder intact conservatively.
            out.push_str(&rest[start..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

fn is_markdown_hr(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.len() < 3 {
        return false;
    }
    let mut chars = trimmed.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    matches!(first, '-' | '*' | '_') && chars.all(|c| c == first || c.is_ascii_whitespace())
        && trimmed.chars().filter(|&c| c == first).count() >= 3
}

fn is_template_frontmatter(title: &str, text: &str) -> bool {
    if !title.is_empty() {
        return false;
    }
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.len() < 3 || lines.first() != Some(&"---") || lines.last() != Some(&"---") {
        return false;
    }
    lines[1..lines.len() - 1].iter().all(|line| {
        matches!(
            *line,
            "summary: \"Curated long-term memory\""
                | "read_when:"
                | "- Main session only"
        )
    })
}

fn is_long_term_boilerplate_line(line: &str) -> bool {
    if line.starts_with("*(") && line.ends_with(")*") && line.len() > 4 {
        return true;
    }
    matches!(
        line,
        "*Your curated memories. The distilled essence, not raw logs.*"
            | "*Update this file as you learn. It's how you persist.*"
            | "Organize by topic as your lessons grow. A flat list becomes unreadable fast."
            | "Add the current state of important projects here as short pointers. Put detailed timelines in `memory/topics/`."
            | "Add cross-project lessons and working principles here when they have repeated value."
    )
}

fn is_long_term_template_doc_title(title: &str) -> bool {
    matches!(
        title,
        "MEMORY.md - Long-Term Memory"
            | "About This File & Memory System"
            | "Three-Layer Memory"
            | "Information Flow"
            | "When to Read What"
            | "Memory Architecture"
            | "Rules"
    )
}

fn is_long_term_template_doc_line(title: &str, line: &str) -> bool {
    match title {
        "MEMORY.md - Long-Term Memory" => matches!(
            line,
            "This file is the agent's compact long-term memory. It should hold durable working principles, project indexes, and stable shared context."
                | "Do not use this file as a transcript. Detailed project history belongs in topic files; daily raw notes belong in dated logs."
        ),
        "About This File & Memory System" => {
            line == "- **Be mindful in shared contexts** — this file contains personal context about your human. In group chats or shared sessions, don't leak private preferences, decisions, or project details"
        }
        "Three-Layer Memory" => matches!(
            line,
            "Your memory has three layers, each with different responsibilities and access patterns:"
                | "**Core memory (this file, 04-MEMORY.md)** — Auto-loaded every session"
                | "- What goes here: cross-project lessons, key decisions, user preferences, technical knowledge, one-line project summaries + pointers"
                | "- What doesn't: detailed project experience (that's what topic files are for)"
                | "- **Add a timestamp `(YYYY-MM-DD)` to each entry** — helps trace back, judge recency, clean up"
                | "**Topic memory (`memory/topics/<name>.md`)** — Read before working on a project"
                | "**Topic memory (Markdown files in `memory/topics/`)** — Read before working on a project"
                | "- What goes here: full accumulated experience for one project/topic — status, key facts, what you did, what worked, what didn't, decisions and rationale, next steps"
                | "- More detailed than core memory (which only has pointers), more synthesized than daily logs (which are raw chronological notes)"
                | "- Update during memory maintenance or when a project enters a new phase"
                | "**Daily journal (`memory/YYYY-MM-DD.md`)** — Read today + yesterday at session start"
                | "- What goes here: what happened that day, raw chronological record"
                | "- This is the source of all memory, but searching it for specific project info is inefficient (multiple projects mixed in one day)"
        ),
        "Information Flow" => matches!(
            line,
            "```"
                | "Daily logs (raw material) → topic files (synthesized per-project) → 04-MEMORY (cross-project essence)"
                | "- During work: just write the daily log"
                | "- During maintenance: sync from logs to topics, distill new cross-project lessons to this file"
                | "- **Information lives in one place only** — don't duplicate between topic files and 04-MEMORY"
        ),
        "When to Read What" => matches!(
            line,
            "- Just woke up → this file is already loaded + read today/yesterday's logs"
                | "- About to work on a project → read its `memory/topics/<name>.md`"
                | "- About to work on a project → read the relevant file in `memory/topics/`"
                | "- Memory maintenance → read all recent logs + all active topic files"
        ),
        "Memory Architecture" => matches!(
            line,
            "| Layer | Path | Purpose |"
                | "|---|---|---|"
                | "| Core memory | `.claude/rules/04-MEMORY.md` | Compact principles, current project index, durable decisions |"
                | "| User context | `.claude/rules/03-USER.md` | Stable user preferences and context |"
                | "| Topic memory | `memory/topics/<name>.md` | Detailed project or theme history |"
                | "| Daily notes | `memory/YYYY-MM-DD.md` | Raw chronological notes from recent work |"
                | "Information should flow from raw notes to topic files, then into this file only when it becomes broadly useful."
        ),
        "Rules" => matches!(
            line,
            "- Store each fact in one place. Link or point to detail instead of duplicating it."
                | "- Prefer dated, concrete memories over vague impressions."
                | "- Remove or demote stale context during maintenance."
                | "- Keep this file short enough to remain useful when automatically loaded."
                | "- When the memory structure changes, update the relevant instructions and templates together."
        ),
        _ => false,
    }
}

fn is_long_term_template_or_placeholder(title: &str, text: &str) -> bool {
    let trimmed_title = title.trim();
    if is_template_frontmatter(trimmed_title, text) {
        return true;
    }
    let cleaned = strip_html_comments(text);
    let meaningful: Vec<&str> = cleaned
        .lines()
        .map(str::trim)
        .filter(|line| {
            !line.is_empty()
                && !is_markdown_hr(line)
                && !is_long_term_boilerplate_line(line)
        })
        .collect();
    if meaningful.is_empty() {
        return true;
    }
    is_long_term_template_doc_title(trimmed_title)
        && meaningful
            .iter()
            .all(|line| is_long_term_template_doc_line(trimmed_title, line))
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
        if b.category == "long_term"
            && lock.is_none()
            && is_long_term_template_or_placeholder(&b.title, &b.text)
        {
            continue;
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
const AUTO_ROUNDS_FILE: &str = "memory/auto-file-rounds.json";
const MAX_AUTO_ROUNDS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileSnapshot {
    pub path: String,
    pub category: String,
    pub raw: String,
    pub sha256: String,
}

#[derive(Debug, Clone)]
pub(crate) struct TeamFileAutoRoundTicket {
    pub(crate) round_id: String,
    pub(crate) workspace_id: String,
    pub(crate) kind: String,
    pub(crate) started_at: i64,
    pub(crate) before_files: BTreeMap<String, Option<FileSnapshot>>,
    pub(crate) pre_existing_conflicts: BTreeSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UndoRoundReceipt {
    round_id: String,
    undone_blocks: usize,
    skipped_user_locked: Vec<String>,
    skipped_external_edits: Vec<String>,
    conflicts: Vec<String>,
    at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AutoFileRound {
    round_id: String,
    workspace_id: String,
    team_name: String,
    kind: String,
    started_at: i64,
    finished_at: i64,
    added_count: usize,
    updated_count: usize,
    restored_locks: usize,
    before_files: BTreeMap<String, Option<FileSnapshot>>,
    after_files: BTreeMap<String, Option<FileSnapshot>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    undo_receipt: Option<UndoRoundReceipt>,
}

#[derive(Clone)]
struct SectionBlock {
    block: Block,
    section_start: usize,
    section_end: usize,
}

fn split_sections(
    team: &Team,
    path: &str,
    raw: &str,
    category: &str,
    revision: &str,
) -> Vec<SectionBlock> {
    let mut out = Vec::new();
    let mut title = String::new();
    let mut seen: BTreeMap<String, usize> = BTreeMap::new();
    let mut at = 0usize;
    let mut heading_start = 0usize;
    let mut body_start = 0usize;

    for line in raw.split_inclusive('\n').chain(std::iter::once("")) {
        let stripped = line.trim_start_matches('#');
        if line.is_empty() || (stripped.len() != line.len() && stripped.starts_with(' ')) {
            let chunk = &raw[body_start..at];
            let text = chunk.trim_matches(['\n', '\r']);
            if !text.trim().is_empty() {
                let offset =
                    body_start + chunk.len() - chunk.trim_start_matches(['\n', '\r']).len();
                let index = seen.entry(title.clone()).or_insert(0);
                let id = format!("tf:{}:{}:{}:{}", team.id, path, sha(&title), index);
                *index += 1;
                out.push(SectionBlock {
                    block: Block {
                        id,
                        path: path.into(),
                        title: title.clone(),
                        category: category.into(),
                        text: text.into(),
                        start: offset,
                        end: offset + text.len(),
                        revision: revision.to_owned(),
                    },
                    section_start: heading_start,
                    section_end: at,
                });
            }
            title = stripped.trim().into();
            heading_start = at;
            body_start = at + line.len();
        }
        at += line.len();
    }
    out
}

fn snapshot_team_files(
    f: &StoreFiles,
    t: &Team,
) -> StoreResult<BTreeMap<String, Option<FileSnapshot>>> {
    let mut map = BTreeMap::new();
    for (path, category) in collect_team_paths(&f.app, t) {
        if category == "journal" {
            continue;
        }
        if let Some(raw) = profile::disk(f, &path)? {
            let hash = sha(&raw);
            map.insert(
                path.clone(),
                Some(FileSnapshot {
                    path,
                    category: category.to_owned(),
                    raw,
                    sha256: hash,
                }),
            );
        } else {
            map.insert(path, None);
        }
    }
    Ok(map)
}

pub(super) fn list_auto_rounds(f: &StoreFiles) -> StoreResult<Vec<Value>> {
    let rounds: Vec<AutoFileRound> = f.read_json(AUTO_ROUNDS_FILE)?.unwrap_or_default();
    Ok(rounds
        .into_iter()
        .rev()
        .map(|r| {
            json!({
                "roundId": r.round_id,
                "workspaceId": r.workspace_id,
                "teamName": r.team_name,
                "kind": r.kind,
                "startedAt": r.started_at,
                "finishedAt": r.finished_at,
                "addedCount": r.added_count,
                "updatedCount": r.updated_count,
                "restoredLocks": r.restored_locks,
                "undone": r.undo_receipt.is_some(),
                "undoReceipt": r.undo_receipt,
            })
        })
        .collect())
}

impl KnowledgeStore {
    pub(crate) fn begin_team_file_auto_round(
        &self,
        workspace_id: &str,
        kind: &str,
    ) -> StoreResult<TeamFileAutoRoundTicket> {
        self.locked(|f, _| {
            let team = teams(f)?
                .into_iter()
                .find(|t| t.id == workspace_id)
                .ok_or(KbNotFound)?;
            let before_files = snapshot_team_files(f, &team)?;
            let locks: Locks = f.read_json(&key(&team))?.unwrap_or_default();
            let mut pre_existing_conflicts = BTreeSet::new();
            for (path, snap_opt) in &before_files {
                let raw = snap_opt.as_ref().map(|s| s.raw.as_str()).unwrap_or("");
                let rev = snap_opt
                    .as_ref()
                    .map(|s| s.sha256.as_str())
                    .unwrap_or("");
                let cat = snap_opt
                    .as_ref()
                    .map(|s| s.category.as_str())
                    .unwrap_or("long_term");
                let cur_map: BTreeMap<String, Block> =
                    split_with_rev(&team, path, raw, cat, rev)
                        .into_iter()
                        .map(|b| (b.id.clone(), b))
                        .collect();
                for (lid, lblock) in locks.iter().filter(|(_, b)| &b.path == path) {
                    let broken = cur_map
                        .get(lid)
                        .is_none_or(|cb| cb.text != lblock.text);
                    if broken {
                        pre_existing_conflicts.insert(path.clone());
                        break;
                    }
                }
            }
            Ok(TeamFileAutoRoundTicket {
                round_id: format!("afr_{}", Uuid::new_v4().simple()),
                workspace_id: team.id,
                kind: kind.to_owned(),
                started_at: Utc::now().timestamp_millis(),
                before_files,
                pre_existing_conflicts,
            })
        })
    }

    pub(crate) fn begin_team_file_auto_round_for_workspace(
        &self,
        workspace_path: &str,
        agent_id: Option<&str>,
        kind: &str,
    ) -> StoreResult<Option<TeamFileAutoRoundTicket>> {
        let norm_target = crate::cron_task::normalize_path(workspace_path);
        let ws_id = self.locked(|f, _| {
            let found = teams(f)?.into_iter().find(|t| {
                let home = f.app.join(&t.root);
                crate::cron_task::normalize_path(&home.to_string_lossy()) == norm_target
                    || crate::cron_task::normalize_path(&t.cwd.to_string_lossy()) == norm_target
                    || agent_id.is_some_and(|aid| t.agent == aid)
            });
            Ok(found.map(|t| t.id))
        })?;
        match ws_id {
            Some(id) => self.begin_team_file_auto_round(&id, kind).map(Some),
            None => Ok(None),
        }
    }

    pub(crate) fn finish_team_file_auto_round(
        &self,
        ticket: TeamFileAutoRoundTicket,
    ) -> StoreResult<Value> {
        self.locked(|f, _| {
            let team = teams(f)?
                .into_iter()
                .find(|t| t.id == ticket.workspace_id)
                .ok_or(KbNotFound)?;
            let mut locks: Locks = f.read_json(&key(&team))?.unwrap_or_default();
            let mut current_files = snapshot_team_files(f, &team)?;

            // 1. Discover and restore any locked blocks tampered with or deleted by the auto task
            let mut restored_ids: Vec<String> = Vec::new();
            let mut restored_paths: BTreeSet<String> = BTreeSet::new();

            // Collect all paths that have locks
            let lock_paths: BTreeSet<String> = locks.values().map(|b| b.path.clone()).collect();
            for path in lock_paths {
                if ticket.pre_existing_conflicts.contains(&path) {
                    continue;
                }
                let before_raw = ticket
                    .before_files
                    .get(&path)
                    .and_then(|o| o.as_ref())
                    .map(|s| s.raw.as_str())
                    .unwrap_or("");
                let cur_raw = current_files
                    .get(&path)
                    .and_then(|o| o.as_ref())
                    .map(|s| s.raw.as_str())
                    .unwrap_or("");
                if cur_raw == before_raw {
                    continue;
                }
                let cat = current_files
                    .get(&path)
                    .and_then(|o| o.as_ref())
                    .map(|s| s.category.as_str())
                    .unwrap_or("long_term");
                let cur_rev = sha(cur_raw);
                let cur_blocks: BTreeMap<String, Block> =
                    split_with_rev(&team, &path, cur_raw, cat, &cur_rev)
                        .into_iter()
                        .map(|b| (b.id.clone(), b))
                        .collect();

                let mut replacements: Vec<(usize, usize, String)> = Vec::new();
                let mut reinsertions: Vec<Block> = Vec::new();
                let nl = if cur_raw.contains("\r\n") || before_raw.contains("\r\n") {
                    "\r\n"
                } else {
                    "\n"
                };

                for (lid, lblock) in locks.iter().filter(|(_, b)| b.path == path) {
                    let norm_locked = lblock.text.replace("\r\n", "\n").replace('\n', nl);
                    if let Some(cb) = cur_blocks.get(lid) {
                        if cb.text != norm_locked {
                            replacements.push((cb.start, cb.end, norm_locked));
                            restored_ids.push(lid.clone());
                            restored_paths.insert(path.clone());
                        }
                    } else {
                        reinsertions.push(lblock.clone());
                        restored_ids.push(lid.clone());
                        restored_paths.insert(path.clone());
                    }
                }

                if !replacements.is_empty() || !reinsertions.is_empty() {
                    let mut next = cur_raw.to_owned();
                    // Apply replacements in reverse byte order to prevent offset drift
                    replacements.sort_by(|a, b| b.0.cmp(&a.0));
                    for (start, end, text) in replacements {
                        next.replace_range(start..end, &text);
                    }
                    for lb in reinsertions {
                        let norm_locked = lb.text.replace("\r\n", "\n").replace('\n', nl);
                        if lb.title.is_empty() {
                            next.insert_str(0, &format!("{norm_locked}{nl}"));
                        } else {
                            if !next.ends_with('\n') && !next.is_empty() {
                                next.push_str(nl);
                            }
                            next.push_str(&format!("{nl}## {}{nl}{norm_locked}{nl}", lb.title));
                        }
                    }
                    if next.len() <= 256 * 1024 {
                        write_app_data_file_no_follow(&f.app, &path, next.as_bytes())
                            .map_err(|_| KbStoreUnavailable)?;
                        let new_rev = sha(&next);
                        // Update lock revisions for this file
                        let updated_blocks: BTreeMap<String, Block> =
                            split_with_rev(&team, &path, &next, cat, &new_rev)
                                .into_iter()
                                .map(|b| (b.id.clone(), b))
                                .collect();
                        for (lid, lblock) in locks.iter_mut() {
                            if lblock.path == path {
                                if let Some(ub) = updated_blocks.get(lid) {
                                    lblock.start = ub.start;
                                    lblock.end = ub.end;
                                }
                                lblock.revision = new_rev.clone();
                            }
                        }
                        current_files.insert(
                            path.clone(),
                            Some(FileSnapshot {
                                path: path.clone(),
                                category: cat.to_owned(),
                                raw: next,
                                sha256: new_rev,
                            }),
                        );
                    }
                }
            }

            if !restored_ids.is_empty() {
                f.write_json(&key(&team), &locks)?;
                let receipt = json!({
                    "roundId": ticket.round_id,
                    "kind": ticket.kind,
                    "workspaceId": team.id,
                    "teamName": team.name,
                    "restoredBlocks": restored_ids.len(),
                    "ids": restored_ids,
                    "paths": restored_paths.into_iter().collect::<Vec<_>>(),
                    "at": Utc::now().timestamp_millis(),
                });
                let mut history = receipts(f)?;
                history.push(receipt);
                f.write_json(RECEIPTS, &history)?;
            }

            // 2. Compute net changes after lock restoration
            let mut added_count = 0usize;
            let mut updated_count = 0usize;
            let all_paths: BTreeSet<String> = ticket
                .before_files
                .keys()
                .chain(current_files.keys())
                .cloned()
                .collect();
            for path in &all_paths {
                let b_snap = ticket.before_files.get(path).and_then(|o| o.as_ref());
                let a_snap = current_files.get(path).and_then(|o| o.as_ref());
                let b_blocks: BTreeMap<String, Block> = b_snap
                    .map(|s| {
                        split_with_rev(&team, path, &s.raw, &s.category, &s.sha256)
                            .into_iter()
                            .map(|b| (b.id.clone(), b))
                            .collect()
                    })
                    .unwrap_or_default();
                let a_blocks: BTreeMap<String, Block> = a_snap
                    .map(|s| {
                        split_with_rev(&team, path, &s.raw, &s.category, &s.sha256)
                            .into_iter()
                            .map(|b| (b.id.clone(), b))
                            .collect()
                    })
                    .unwrap_or_default();
                for (id, ab) in &a_blocks {
                    match b_blocks.get(id) {
                        None => added_count += 1,
                        Some(bb) if bb.text != ab.text => updated_count += 1,
                        _ => {}
                    }
                }
            }

            let finished_at = Utc::now().timestamp_millis();
            let round = AutoFileRound {
                round_id: ticket.round_id.clone(),
                workspace_id: team.id.clone(),
                team_name: team.name.clone(),
                kind: ticket.kind.clone(),
                started_at: ticket.started_at,
                finished_at,
                added_count,
                updated_count,
                restored_locks: restored_ids.len(),
                before_files: ticket.before_files,
                after_files: current_files,
                undo_receipt: None,
            };

            if added_count > 0 || updated_count > 0 || !restored_ids.is_empty() {
                let mut rounds: Vec<AutoFileRound> =
                    f.read_json(AUTO_ROUNDS_FILE)?.unwrap_or_default();
                rounds.push(round);
                if rounds.len() > MAX_AUTO_ROUNDS {
                    let drop_n = rounds.len() - MAX_AUTO_ROUNDS;
                    rounds.drain(..drop_n);
                }
                f.write_json(AUTO_ROUNDS_FILE, &rounds)?;
            }

            Ok(json!({
                "roundId": ticket.round_id,
                "workspaceId": team.id,
                "kind": ticket.kind,
                "addedCount": added_count,
                "updatedCount": updated_count,
                "restoredBlocks": restored_ids.len(),
                "restoredIds": restored_ids,
                "finishedAt": finished_at,
            }))
        })
    }

    pub(crate) fn undo_team_file_auto_round(&self, round_id: &str) -> StoreResult<Value> {
        self.locked(|f, _| {
            let mut rounds: Vec<AutoFileRound> =
                f.read_json(AUTO_ROUNDS_FILE)?.unwrap_or_default();
            let round_idx = rounds
                .iter()
                .position(|r| r.round_id == round_id)
                .ok_or(KbNotFound)?;
            if let Some(existing) = &rounds[round_idx].undo_receipt {
                return serde_json::to_value(existing).map_err(|_| KbStoreCorrupt);
            }

            let round = rounds[round_idx].clone();
            let team = teams(f)?
                .into_iter()
                .find(|t| t.id == round.workspace_id)
                .ok_or(KbNotFound)?;
            let locks: Locks = f.read_json(&key(&team))?.unwrap_or_default();

            let mut undone_blocks = 0usize;
            let mut skipped_user_locked: Vec<String> = Vec::new();
            let mut skipped_external_edits: Vec<String> = Vec::new();
            let mut conflicts: Vec<String> = Vec::new();

            let all_paths: BTreeSet<String> = round
                .before_files
                .keys()
                .chain(round.after_files.keys())
                .cloned()
                .collect();

            for path in all_paths {
                let b_snap = round.before_files.get(&path).and_then(|o| o.as_ref());
                let a_snap = round.after_files.get(&path).and_then(|o| o.as_ref());
                let Some(a_snap) = a_snap else {
                    continue;
                };
                let Some(c_raw) = profile::disk(f, &path)? else {
                    continue;
                };
                let c_rev = sha(&c_raw);
                let cat = a_snap.category.as_str();

                // Case 1: file was newly created by this auto round (B == None)
                if b_snap.is_none() {
                    let a_sections = split_sections(&team, &path, &a_snap.raw, cat, &a_snap.sha256);
                    let has_locked = a_sections.iter().any(|s| locks.contains_key(&s.block.id));
                    if c_rev == a_snap.sha256 && !has_locked {
                        // Backup to 7-day recoverable trash then remove
                        let trash_key = format!(
                            "memory/file-trash/{}_{}.json",
                            round.round_id,
                            &sha(&path)[..12]
                        );
                        f.write_json(
                            &trash_key,
                            &json!({
                                "path": path,
                                "raw": c_raw,
                                "at": Utc::now().timestamp_millis(),
                            }),
                        )?;
                        let full = f.app.join(&path);
                        let _ = fs::remove_file(full);
                        undone_blocks += a_sections.len().max(1);
                        continue;
                    }
                    // Otherwise selectively remove only unlocked, externally-untouched auto blocks
                }

                let b_map: BTreeMap<String, SectionBlock> = b_snap
                    .map(|s| {
                        split_sections(&team, &path, &s.raw, cat, &s.sha256)
                            .into_iter()
                            .map(|sb| (sb.block.id.clone(), sb))
                            .collect()
                    })
                    .unwrap_or_default();
                let a_sections = split_sections(&team, &path, &a_snap.raw, cat, &a_snap.sha256);
                let c_map: BTreeMap<String, SectionBlock> =
                    split_sections(&team, &path, &c_raw, cat, &c_rev)
                        .into_iter()
                        .map(|sb| (sb.block.id.clone(), sb))
                        .collect();

                let mut edits: Vec<(usize, usize, String)> = Vec::new();
                for a_sec in &a_sections {
                    let id = &a_sec.block.id;
                    let b_sec = b_map.get(id);
                    let changed_in_round = match b_sec {
                        None => true,
                        Some(bs) => bs.block.text != a_sec.block.text,
                    };
                    if !changed_in_round {
                        continue;
                    }
                    if locks.contains_key(id) {
                        skipped_user_locked.push(id.clone());
                        continue;
                    }
                    match c_map.get(id) {
                        Some(c_sec) if c_sec.block.text == a_sec.block.text => {
                            if let Some(bs) = b_sec {
                                edits.push((
                                    c_sec.block.start,
                                    c_sec.block.end,
                                    bs.block.text.clone(),
                                ));
                            } else {
                                edits.push((c_sec.section_start, c_sec.section_end, String::new()));
                            }
                            undone_blocks += 1;
                        }
                        _ => {
                            skipped_external_edits.push(id.clone());
                            conflicts.push(format!("{path}:{id}"));
                        }
                    }
                }

                if !edits.is_empty() {
                    let mut next = c_raw.clone();
                    edits.sort_by(|a, b| b.0.cmp(&a.0));
                    for (start, end, replacement) in edits {
                        next.replace_range(start..end, &replacement);
                    }
                    write_app_data_file_no_follow(&f.app, &path, next.as_bytes())
                        .map_err(|_| KbStoreUnavailable)?;
                }
            }

            let receipt = UndoRoundReceipt {
                round_id: round.round_id,
                undone_blocks,
                skipped_user_locked,
                skipped_external_edits,
                conflicts,
                at: Utc::now().timestamp_millis(),
            };
            rounds[round_idx].undo_receipt = Some(receipt.clone());
            f.write_json(AUTO_ROUNDS_FILE, &rounds)?;
            serde_json::to_value(receipt).map_err(|_| KbStoreCorrupt)
        })
    }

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

#[cfg(test)]
mod template_filter_tests {
    use super::*;

    const ATMER_TEMPLATE: &str =
        include_str!("../../../bundled-workspaces/atmer/.claude/rules/04-MEMORY.md");
    const DEFAULT_MEMORY_TEMPLATE: &str = include_str!("../../../src/shared/default-memory.md");

    fn setup_team_fixture(memory_md: &str) -> (tempfile::TempDir, StoreFiles, Team) {
        let dir = tempfile::tempdir().expect("create tempdir");
        let app = fs::canonicalize(dir.path()).expect("canonicalize tempdir");
        let knowledge_root = app.join("knowledge");
        let team_home = app.join("projects").join("team-a");
        let rules_dir = team_home.join(".claude").join("rules");
        let profile_dir = app.join("profile");
        fs::create_dir_all(&knowledge_root).expect("create knowledge dir");
        fs::create_dir_all(&rules_dir).expect("create rules dir");
        fs::create_dir_all(&profile_dir).expect("create profile dir");
        fs::write(profile_dir.join("USER.md"), "# User\n").expect("write global user");
        fs::write(rules_dir.join("03-USER.md"), "# Team User\n").expect("write team user");
        fs::write(rules_dir.join("04-MEMORY.md"), memory_md).expect("write 04-MEMORY.md");
        fs::write(
            app.join("projects.json"),
            serde_json::to_vec_pretty(&json!([
                {
                    "id": "team-a",
                    "agentId": "agent-a",
                    "name": "Alpha",
                    "path": team_home.to_string_lossy(),
                    "teamHomePath": team_home.to_string_lossy()
                }
            ]))
            .expect("serialize projects.json"),
        )
        .expect("write projects.json");
        fs::write(
            app.join("config.json"),
            serde_json::to_vec_pretty(&json!({
                "agents": [{ "id": "agent-a", "name": "Alpha", "knowledgeBaseIds": [] }]
            }))
            .expect("serialize config.json"),
        )
        .expect("write config.json");

        let files = StoreFiles {
            purge: std::cell::RefCell::new(BTreeSet::new()),
            app: app.clone(),
            root: knowledge_root,
        };
        let team = Team {
            bound: vec![],
            id: "team-a".into(),
            name: "Alpha".into(),
            agent: "agent-a".into(),
            root: "projects/team-a".into(),
            cwd: team_home,
        };
        (dir, files, team)
    }

    #[test]
    fn blank_atmer_and_default_memory_templates_produce_zero_long_term_rows() {
        let (_d1, files1, team1) = setup_team_fixture(ATMER_TEMPLATE);
        let rows1 = rows(&files1, &team1).expect("rows for atmer template");
        let lt1: Vec<_> = rows1
            .iter()
            .filter(|r| r["category"] == "long_term")
            .collect();
        assert_eq!(
            lt1.len(),
            0,
            "fresh atmer 04-MEMORY.md template must yield 0 long_term rows, got {}: {:?}",
            lt1.len(),
            lt1.iter().map(|r| r["title"].as_str()).collect::<Vec<_>>()
        );

        let (_d2, files2, team2) = setup_team_fixture(DEFAULT_MEMORY_TEMPLATE);
        let rows2 = rows(&files2, &team2).expect("rows for default-memory template");
        let lt2: Vec<_> = rows2
            .iter()
            .filter(|r| r["category"] == "long_term")
            .collect();
        assert_eq!(
            lt2.len(),
            0,
            "fresh default-memory.md template must yield 0 long_term rows, got {}: {:?}",
            lt2.len(),
            lt2.iter().map(|r| r["title"].as_str()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn mixed_template_and_real_memories_keeps_real_and_locked_blocks_only() {
        let mixed = r#"# MEMORY.md - Long-Term Memory

*Your curated memories. The distilled essence, not raw logs.*

## About This File & Memory System

- **Be mindful in shared contexts** — this file contains personal context about your human. In group chats or shared sessions, don't leak private preferences, decisions, or project details

### Three-Layer Memory

Your memory has three layers, each with different responsibilities and access patterns:

**Core memory (this file, 04-MEMORY.md)** — Auto-loaded every session
- What goes here: cross-project lessons, key decisions, user preferences, technical knowledge, one-line project summaries + pointers
- What doesn't: detailed project experience (that's what topic files are for)
- **Add a timestamp `(YYYY-MM-DD)` to each entry** — helps trace back, judge recency, clean up

**Topic memory (Markdown files in `memory/topics/`)** — Read before working on a project
- What goes here: full accumulated experience for one project/topic — status, key facts, what you did, what worked, what didn't, decisions and rationale, next steps
- More detailed than core memory (which only has pointers), more synthesized than daily logs (which are raw chronological notes)
- Update during memory maintenance or when a project enters a new phase

**Daily journal (`memory/YYYY-MM-DD.md`)** — Read today + yesterday at session start
- What goes here: what happened that day, raw chronological record
- This is the source of all memory, but searching it for specific project info is inefficient (multiple projects mixed in one day)

### Information Flow

```
Daily logs (raw material) → topic files (synthesized per-project) → 04-MEMORY (cross-project essence)
```

- During work: just write the daily log
- During maintenance: sync from logs to topics, distill new cross-project lessons to this file
- **Information lives in one place only** — don't duplicate between topic files and 04-MEMORY

### When to Read What

- Just woke up → this file is already loaded + read today/yesterday's logs
- About to work on a project → read the relevant file in `memory/topics/`
- Memory maintenance → read all recent logs + all active topic files

---

## Lessons Learned

Organize by topic as your lessons grow. A flat list becomes unreadable fast.

### Working Style

- (2026-12-28) Always run red-green TDD before patching.

### Communication

*(Lessons about tone, format, language, audience.)*

## Important Decisions

*(Record key decisions and their reasoning here.)*
- (2026-12-29) Exclude raw daily journals from primary memory counts.

## Ongoing Context

*(Current projects, tasks, and context that matters.)*

---

*Update this file as you learn. It's how you persist.*
"#;

        let (_dir, files, team) = setup_team_fixture(mixed);
        let initial_rows = rows(&files, &team).expect("rows for mixed 04-MEMORY.md");
        let titles: Vec<&str> = initial_rows
            .iter()
            .filter_map(|r| r["title"].as_str())
            .collect();
        assert_eq!(
            titles.len(),
            2,
            "only real sections should remain, got: {titles:?}"
        );
        assert!(titles.contains(&"Working Style"));
        assert!(titles.contains(&"Important Decisions"));

        // Verify edit + lock via change() still works seamlessly with original tf: IDs
        let ws_row = initial_rows
            .iter()
            .find(|r| r["title"] == "Working Style")
            .expect("Working Style row");
        let edit_res = change(
            &files,
            &json!({
                "action": "edit",
                "id": ws_row["id"],
                "revision": ws_row["revision"],
                "text": "- (2026-12-28) Always run red-green TDD before patching (verified).",
                "locked": true
            }),
        )
        .expect("edit Working Style block");
        assert_eq!(edit_res["affected"], 1);

        // Explicitly lock a boilerplate block in file-locks and verify it is NOT hidden
        let raw = profile::disk(&files, "projects/team-a/.claude/rules/04-MEMORY.md")
            .expect("disk read")
            .expect("04-MEMORY exists");
        let rev = sha(&raw);
        let info_block = split_with_rev(
            &team,
            "projects/team-a/.claude/rules/04-MEMORY.md",
            &raw,
            "long_term",
            &rev,
        )
        .into_iter()
        .find(|b| b.title == "Information Flow")
        .expect("Information Flow block");
        let mut locks: Locks = files.read_json(&key(&team)).expect("read locks").unwrap_or_default();
        locks.insert(info_block.id.clone(), info_block.clone());
        files.write_json(&key(&team), &locks).expect("write locks");

        let rows_with_lock = rows(&files, &team).expect("rows after explicit lock");
        let titles_with_lock: Vec<&str> = rows_with_lock
            .iter()
            .filter_map(|r| r["title"].as_str())
            .collect();
        assert!(
            titles_with_lock.contains(&"Information Flow"),
            "explicitly locked template block must never be hidden, got: {titles_with_lock:?}"
        );
        let locked_row = rows_with_lock
            .iter()
            .find(|r| r["id"] == info_block.id)
            .expect("locked row");
        assert_eq!(locked_row["locked"], true);
        assert_eq!(locked_row["state"], "active");
    }
}
