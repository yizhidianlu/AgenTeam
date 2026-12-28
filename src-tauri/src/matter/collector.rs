use super::*;
use std::fs;
use url::Url;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArtifactRef {
    pub path_or_url: String,
    pub kind: String,
    pub role: String,
    pub evidence: String,
    pub pr_state: String,
    pub sha256: Option<String>,
    size_bytes: Option<u64>,
    locate_only: bool,
    pub version: u64,
    pub produced_at_ms: i64,
}
pub(super) fn sensitive(s: &str) -> bool {
    let s = s.to_ascii_lowercase();
    [
        ".env",
        "secret",
        "credential",
        "id_rsa",
        "id_ed25519",
        ".pem",
        ".key",
        "password",
        "api_key",
        "token=",
    ]
    .iter()
    .any(|p| s.contains(p))
}
fn allowed(path: &Path) -> bool {
    let s = path.to_string_lossy().to_ascii_lowercase();
    if sensitive(&s)
        || s.split(['/', '\\']).any(|p| {
            p.starts_with('.')
                || matches!(
                    p,
                    "memory"
                        | "node_modules"
                        | "scratch"
                        | "tmp"
                        | "temp"
                        | "inbox-refs"
                        | "__pycache__"
                )
        })
    {
        return false;
    }
    let name = path
        .file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    ![
        "prompt",
        "receipt",
        "dispatch",
        "handoff",
        "brief",
        "screenshot",
        "template",
        "draft",
        "profile-",
        "resume-",
        ".tpl.",
        "blocked-and-queued",
    ]
    .iter()
    .any(|p| name.contains(p))
        && !matches!(
            name.as_str(),
            "agents.md"
                | "claude.md"
                | "task.md"
                | "goal-objective.txt"
                | "01-identity.md"
                | "02-soul.md"
                | "03-user.md"
                | "04-memory.md"
        )
}
fn candidate(raw: &str, workspace: &Path, start: i64, explicit: bool) -> Option<ArtifactRef> {
    let mut item = ArtifactRef {
        path_or_url: String::new(),
        kind: String::new(),
        role: if explicit { "primary" } else { "process" }.into(),
        evidence: "attached".into(),
        pr_state: "unknown".into(),
        sha256: None,
        size_bytes: None,
        locate_only: false,
        version: 1,
        produced_at_ms: now(),
    };
    if raw.starts_with("https://") {
        let mut u = Url::parse(raw).ok()?;
        if !u.username().is_empty()
            || u.password().is_some()
            || sensitive(raw)
            || u.query().is_some()
        {
            return None;
        }
        u.set_fragment(None);
        let parts: Vec<_> = u.path_segments()?.collect();
        let github = u.host_str() == Some("github.com");
        item.kind = if ((github && parts.get(2) == Some(&"pull"))
            || (u.host_str() == Some("gitlab.com") && parts.contains(&"merge_requests")))
            && parts.last()?.parse::<u64>().is_ok()
        {
            "pr"
        } else if parts.contains(&"releases") {
            "release"
        } else if parts.contains(&"commit") {
            "commit"
        } else {
            "doc"
        }
        .into();
        item.path_or_url = u.to_string();
        return Some(item);
    }
    let path = if raw.starts_with("file://") {
        Url::parse(raw).ok()?.to_file_path().ok()?
    } else {
        PathBuf::from(raw)
    };
    if workspace.as_os_str().is_empty()
        || raw.contains("..")
        || raw.starts_with("\\\\")
        || raw.starts_with("//")
    {
        return None;
    }
    let base = workspace.canonicalize().ok()?;
    let file = workspace.join(path);
    let relative = file.strip_prefix(workspace).ok()?;
    if !allowed(relative) {
        return None;
    }
    let real = file.canonicalize().ok()?;
    if !allowed(real.strip_prefix(&base).ok()?) {
        return None;
    }
    item.kind = match real.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "html" | "htm" => "html",
        "xlsx" | "xls" | "csv" | "ods" => "sheet",
        "md" | "docx" | "pdf" | "pptx" | "doc" | "txt" | "ppt" | "odt" => "doc",
        "png" | "jpg" | "jpeg" | "gif" | "webp" => "image",
        "zip" | "7z" | "tar" | "gz" => "archive",
        "exe" | "dmg" | "msi" | "pkg" if explicit => {
            item.locate_only = true;
            "installer"
        }
        _ => return None,
    }
    .into();
    let time = fs::metadata(&real)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    if time < start.saturating_sub(2000) {
        return None;
    }
    let (hash, size, _) = artifact::fingerprint(&real, false).ok()?;
    item.path_or_url = real.to_string_lossy().into_owned();
    item.evidence = "verified".into();
    item.sha256 = Some(hash);
    item.size_bytes = Some(size);
    Some(item)
}
// A provider is a host dependency, never a field in a model or CLI payload.
trait PrStatusResolver {
    fn resolve(&self, url: &str) -> Option<&'static str>;
}
struct Offline;
impl PrStatusResolver for Offline {
    fn resolve(&self, _: &str) -> Option<&'static str> {
        None
    }
}
fn resolve_pr(item: &mut ArtifactRef, provider: &impl PrStatusResolver) {
    if item.kind != "pr" {
        return;
    }
    let state = provider
        .resolve(&item.path_or_url)
        .filter(|s| matches!(*s, "merged" | "closed" | "open"))
        .unwrap_or("unknown");
    item.pr_state = state.into();
    item.evidence = if state == "merged" {
        "merged"
    } else {
        "attached"
    }
    .into();
}
pub(super) fn collect(
    text: &str,
    edits: &[String],
    base: &Path,
    start: i64,
) -> BTreeMap<String, ArtifactRef> {
    let mut out = BTreeMap::new();
    let links = text
        .split("](")
        .skip(1)
        .filter_map(|v| v.split_once(')').map(|p| p.0));
    let tokens = text.split(|c: char| c.is_whitespace() || "()[]<>，。；：、\x60\"'".contains(c));
    for raw in links.chain(tokens).take(4096) {
        if !raw.contains('.') || raw.len() > 2048 {
            continue;
        }
        if let Some(item) = candidate(raw.trim_end_matches([',', '.', ';']), base, start, true) {
            out.insert(item.path_or_url.clone(), item);
        }
    }
    let promote = out.is_empty() && !text.contains("https://");
    for raw in edits.iter().take(128) {
        if let Some(item) = candidate(raw, base, start, false) {
            out.entry(item.path_or_url.clone()).or_insert(item);
        }
    }
    if promote && out.len() <= 3 {
        for a in out.values_mut() {
            a.role = "primary".into();
        }
    }
    for item in out.values_mut() {
        resolve_pr(item, &Offline);
    }
    out
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Verified(&'static str);
    impl PrStatusResolver for Verified {
        fn resolve(&self, _: &str) -> Option<&'static str> {
            Some(self.0)
        }
    }
    #[test]
    fn merged_requires_platform_proof() {
        let mut items = collect(
            "merged https://github.com/o/r/pull/1",
            &[],
            Path::new(""),
            0,
        );
        let item = items.values_mut().next().unwrap();
        assert_eq!(item.evidence, "attached");
        resolve_pr(item, &Verified("open"));
        assert_eq!(item.pr_state, "open");
        assert_eq!(item.evidence, "attached");
        resolve_pr(item, &Verified("merged"));
        assert_eq!(item.evidence, "merged");
    }
}
