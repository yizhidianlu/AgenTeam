use super::*;
use crate::hub_account::PersistedHubIdentity;
use serde::{Deserialize, Serialize};
use snapshot::{CheckedRoot, Source};
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    path::PathBuf,
};
use tauri::{Manager, WebviewWindow};
use unicode_normalization::UnicodeNormalization;
fn safe_name(s: &str) -> bool {
    if s.is_empty()
        || s.ends_with(['.', ' '])
        || s.len() > 1024
        || s.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let stem = s
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .nfkc()
        .collect::<String>()
        .to_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !(stem.len() == 4
        && matches!(stem.as_bytes().last(), Some(b'1'..=b'9'))
        && (stem.starts_with("COM") || stem.starts_with("LPT")))
}
#[cfg(any(windows, test))]
fn permit_volume(fs: &str, mode: &str) -> Res<bool> {
    match fs.to_ascii_uppercase().as_str() {
        "NTFS" => Ok(true),
        "EXFAT" | "FAT32" if mode == "confirmUnmarked" => Ok(false),
        "EXFAT" | "FAT32" => Err("MOTW_UNAVAILABLE"),
        _ => Err("MOTW_FAILED"),
    }
}
fn allocation(n: u64, unit: u64) -> Res<u64> {
    if unit == 0 {
        return Err("NO_SPACE");
    }
    n.checked_next_multiple_of(unit).ok_or("NO_SPACE")
}
#[cfg(test)]
thread_local! { static TEST_VOLUME:std::cell::Cell<Option<(u64,u64)>>=const {std::cell::Cell::new(None)}; }
fn space(target: &Path, bytes: u64, entries: u64) -> Res<()> {
    #[cfg(test)]
    if let Some((total, free)) = TEST_VOLUME.get() {
        return budget(total, free, bytes, entries);
    }
    budget(
        fs4::total_space(target).map_err(|_| "NO_SPACE")?,
        fs4::available_space(target).map_err(|_| "NO_SPACE")?,
        bytes,
        entries,
    )
}
fn budget(total: u64, free: u64, bytes: u64, entries: u64) -> Res<()> {
    let reserve = total.div_ceil(20).max(1 << 30);
    let needed = bytes
        .checked_add(entries.checked_mul(4096).ok_or("NO_SPACE")?)
        .and_then(|n| n.checked_add(16 << 20))
        .and_then(|n| n.checked_add(reserve))
        .ok_or("NO_SPACE")?;
    if free < needed {
        return Err("NO_SPACE");
    }
    Ok(())
}
#[cfg(windows)]
fn volume(p: &Path) -> Res<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetVolumeInformationW, GetVolumePathNameW,
    };
    let path: Vec<_> = p.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut root = vec![0; 32768];
    let mut name = [0u16; 128];
    // SAFETY: NUL-terminated input, sized UTF-16 output buffers, optional outputs null.
    unsafe {
        if GetVolumePathNameW(path.as_ptr(), root.as_mut_ptr(), root.len() as u32) == 0
            || !matches!(GetDriveTypeW(root.as_ptr()), 2 | 3)
        {
            return Err("PRIVATE_ROOT");
        }
        if GetVolumeInformationW(
            root.as_ptr(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            name.as_mut_ptr(),
            name.len() as u32,
        ) == 0
        {
            return Err("MOTW_FAILED");
        }
    }
    String::from_utf16(&name[..name.iter().position(|b| *b == 0).ok_or("MOTW_FAILED")?])
        .map_err(|_| "MOTW_FAILED")
}
fn uuid(s: &str) -> Res<&str> {
    if uuid::Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s) {
        Ok(s)
    } else {
        Err("BAD_INPUT")
    }
}
fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn v7() -> String {
    let mut b = *uuid::Uuid::new_v4().as_bytes();
    b[..6].copy_from_slice(&chrono::Utc::now().timestamp_millis().to_be_bytes()[2..]);
    b[6] = (b[6] & 15) | 112;
    uuid::Uuid::from_bytes(b).to_string()
}
fn read<T: serde::de::DeserializeOwned>(path: &Path) -> Res<T> {
    let f = File::open(path).map_err(|_| "IO")?;
    serde_json::from_reader(f).map_err(|_| "CHANGED")
}
fn hash(f: &mut File) -> Res<String> {
    let mut h = Sha256::new();
    std::io::copy(f, &mut h).map_err(|_| "IO")?;
    Ok(format!("{:x}", h.finalize()))
}
fn check(w: &WebviewWindow, g: u64) -> Res<()> {
    if w.state::<commands::Shared>()
        .lock()
        .map_err(|_| "UNAVAILABLE")?
        .generation
        != g
    {
        return Err("ACCOUNT_GEN_STALE");
    }
    Ok(())
}
fn private(w: &WebviewWindow) -> Res<Vec<PathBuf>> {
    let p = w.path();
    let mut paths = vec![
        std::env::temp_dir(),
        crate::app_dirs::agenteam_data_dir().ok_or("PRIVATE_ROOT")?,
        dirs::home_dir().ok_or("PRIVATE_ROOT")?.join(".agenteam"),
    ];
    for dir in [
        p.app_config_dir(),
        p.app_data_dir(),
        p.app_local_data_dir(),
        p.app_cache_dir(),
        p.app_log_dir(),
    ] {
        paths.push(dir.map_err(|_| "PRIVATE_ROOT")?)
    }
    if let Some(dir) = crate::qa_sandbox::webview_dir() {
        paths.push(dir.into())
    }
    if let Some(dir) = dirs::data_local_dir() {
        paths.push(dir.join("keyrings"))
    }
    Ok(paths)
}
fn protected(path: &Path, denied: &[PathBuf]) -> Res<()> {
    for ancestor in path.ancestors() {
        for root in denied {
            if root.try_exists().map_err(|_| "PRIVATE_ROOT")?
                && same_file::is_same_file(ancestor, root).map_err(|_| "PRIVATE_ROOT")?
            {
                return Err("PRIVATE_ROOT");
            }
        }
    }
    Ok(())
}
async fn select(w: WebviewWindow) -> Res<PathBuf> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        let path = w
            .dialog()
            .file()
            .blocking_pick_folder()
            .ok_or("CANCELLED")?
            .into_path()
            .map_err(|_| "PRIVATE_ROOT")?;
        #[cfg(windows)]
        volume(&path)?;
        let root = CheckedRoot::open(&path)?;
        protected(&root.id.canonical_path, &private(&w)?)?;
        Ok(root.id.canonical_path)
    })
    .await
    .map_err(|_| "IO")?
}
#[derive(Serialize, Deserialize)]
struct Manifest {
    source: Source,
    label: String,
    entries: Vec<(String, String, String, u64, Option<String>)>,
    counts: BTreeMap<String, u64>,
}
impl Manifest {
    fn digest(&self, id: &str, ver: u64) -> Res<String> {
        let mut h = Sha256::new();
        serde_json::to_writer(&mut h, &(id, ver, &self.entries)).map_err(|_| "IO")?;
        Ok(format!("{:x}", h.finalize()))
    }
    fn verify(&self, dir: &Path) -> Res<()> {
        self.source.verify()?;
        for (_, id, kind, size, sha) in &self.entries {
            if kind == "file" {
                let mut f = File::open(dir.join(uuid(id)?)).map_err(|_| "IO")?;
                if f.metadata().map_err(|_| "IO")?.len() != *size
                    || sha.as_ref() != Some(&hash(&mut f)?)
                {
                    return Err("HASH");
                }
            }
        }
        Ok(())
    }
}
fn build(
    root: CheckedRoot,
    target: &Path,
    denied: &[PathBuf],
    mut live: impl FnMut() -> Res<()>,
) -> Res<Manifest> {
    let base = root.id.canonical_path.clone();
    protected(&base, denied)?;
    let mut result = Manifest {
        source: root.id.clone(),
        label: base
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("PRIVATE_ROOT")?
            .to_string(),
        entries: vec![],
        counts: BTreeMap::new(),
    };
    let mut dirs = vec![(base.clone(), 0)];
    let unit = fs4::allocation_granularity(target).map_err(|_| "NO_SPACE")?;
    let mut needed = 0u64;
    let mut seen = 0u64;
    let mut files = 0;
    while let Some((dir, depth)) = dirs.pop() {
        live()?;
        root.verify()?;
        if depth >= 64 {
            return Err("LIMIT");
        }
        let mut names = HashSet::new();
        let checked = CheckedRoot::open(&dir)?;
        if checked.id.volume_serial != root.id.volume_serial {
            return Err("SOURCE_CHANGED");
        }
        for e in fs::read_dir(&dir).map_err(|_| "IO")? {
            seen += 1;
            if seen > 100000 {
                return Err("LIMIT");
            }
            let e = e.map_err(|_| "IO")?;
            let path = e.path();
            let name = e.file_name().into_string().map_err(|_| "BAD_INPUT")?;
            if !safe_name(&name) {
                *result.counts.entry("invalid".into()).or_default() += 1;
                continue;
            }
            if !names.insert(name.nfc().collect::<String>().to_lowercase()) {
                return Err("SOURCE_CHANGED");
            }
            let rel = path.strip_prefix(&base).map_err(|_| "SOURCE_CHANGED")?;
            let label = rel.to_str().ok_or("BAD_INPUT")?.replace('\\', "/");
            let ty = e.file_type().map_err(|_| "IO")?;
            if ty.is_dir() {
                if protected(&path, denied).is_err() || CheckedRoot::open(&path).is_err() {
                    *result.counts.entry("private".into()).or_default() += 1;
                    continue;
                }
                dirs.push((path, depth + 1));
                result
                    .entries
                    .push((label, new_id(), "dir".into(), 0, None));
            } else {
                let f = match root.file(rel) {
                    Ok(f) => f,
                    Err(_) => {
                        *result.counts.entry(root.reason(rel)).or_default() += 1;
                        continue;
                    }
                };
                let n = f.metadata().map_err(|_| "IO")?.len();
                if n > 1 << 30 {
                    *result.counts.entry("limit".into()).or_default() += 1;
                    continue;
                }
                needed = needed.checked_add(allocation(n, unit)?).ok_or("NO_SPACE")?;
                result
                    .entries
                    .push((label, new_id(), "file".into(), n, None));
                files += 1;
            }
        }
        checked.verify()?;
    }
    if files == 0 {
        return Err("ALL_EXCLUDED");
    }
    space(target, needed, seen)?;
    result.entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (rel, id, kind, size, sha) in &mut result.entries {
        if kind == "file" {
            let mut dst = File::create_new(target.join(id)).map_err(|_| "IO")?;
            *sha = Some(root.copy_checked(Path::new(rel), &mut dst, || {
                live()?;
                space(target, BLOCK as u64, 0)
            })?);
            if dst.metadata().map_err(|_| "IO")?.len() != *size {
                return Err("SOURCE_CHANGED");
            }
            dst.sync_all().map_err(|_| "IO")?;
        }
    }
    let mut f = File::create_new(target.join("manifest.json")).map_err(|_| "IO")?;
    serde_json::to_writer(&mut f, &result).map_err(|_| "IO")?;
    f.sync_all().map_err(|_| "IO")?;
    result.verify(target)?;
    Ok(result)
}
static PUBLISH: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(super) fn area(id: &PersistedHubIdentity) -> Res<PathBuf> {
    trust::directory(id)
}
// Retain the account lock for the process lifetime. Other instances cannot
// sweep a staging area while this instance is publishing or receiving.
pub(super) fn first_access(root: &Path) -> Res<()> {
    static LOCKS: std::sync::Mutex<BTreeMap<PathBuf, File>> =
        std::sync::Mutex::new(BTreeMap::new());
    let mut locks = LOCKS.lock().map_err(|_| "IO")?;
    if !locks.contains_key(root) {
        fs::create_dir_all(root).map_err(|_| "IO")?;
        if !plain_dir(root)? {
            return Err("IO");
        }
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(root.join(".staging.lock"))
            .map_err(|_| "IO")?;
        fs4::FileExt::try_lock_exclusive(&lock).map_err(|_| "BUSY")?;
        sweep(root)?;
        locks.insert(root.to_owned(), lock);
    }
    Ok(())
}
fn plain_dir(path: &Path) -> Res<bool> {
    let m = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("IO"),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return Ok(false);
        }
    }
    Ok(m.is_dir() && !m.is_symlink())
}
fn sweep(root: &Path) -> Res<()> {
    if !plain_dir(root)? {
        return Err("IO");
    }
    let dirs = |path: &Path| -> Res<Vec<PathBuf>> {
        let mut out = vec![];
        if plain_dir(path)? {
            for e in fs::read_dir(path).map_err(|_| "IO")? {
                let p = e.map_err(|_| "IO")?.path();
                if plain_dir(&p)? {
                    out.push(p);
                }
            }
        }
        Ok(out)
    };
    let mut stale = vec![];
    let inbox = root.join("inbox");
    if plain_dir(&inbox)? {
        for p in dirs(&inbox.join(".partial"))? {
            if p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| uuid(n).is_ok())
            {
                stale.push(p);
            }
        }
    }
    for share in dirs(&root.join("shares"))? {
        if share
            .file_name()
            .and_then(|n| n.to_str())
            .is_none_or(|n| uuid(n).is_err())
        {
            continue;
        }
        for p in dirs(&share)? {
            if p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("build-"))
            {
                stale.push(p);
            }
        }
    }
    for p in stale {
        // Both formats have a flat layout. Skip any unexpected nested directory or link.
        let mut files = vec![];
        let mut safe = true;
        for entry in fs::read_dir(&p).map_err(|_| "IO")? {
            let entry = entry.map_err(|_| "IO")?;
            if !entry.file_type().map_err(|_| "IO")?.is_file() {
                safe = false;
                break;
            }
            files.push(entry.path());
        }
        if safe {
            for path in files {
                fs::remove_file(path).map_err(|_| "IO")?;
            }
            fs::remove_dir(p).map_err(|_| "IO")?;
        }
    }
    Ok(())
}
#[test]
fn orphan_cleanup() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let share = root.join("shares").join(new_id());
    let published = share.join(new_id());
    let build = share.join("build-test");
    let partial = root.join("inbox/.partial").join(new_id());
    let ready = root.join("inbox/ready").join(new_id());
    for dir in [&published, &build, &partial, &ready] {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("payload"), b"x").unwrap();
    }
    fs::write(share.join("pending.json"), b"pending").unwrap();
    sweep(root).unwrap();
    sweep(root).unwrap();
    assert!(!build.exists() && !partial.exists());
    assert!(
        published.join("payload").exists()
            && ready.join("payload").exists()
            && share.join("pending.json").exists()
    );
}
fn disk_share(id: &PersistedHubIdentity, share: &str) -> Res<PathBuf> {
    Ok(area(id)?.join("shares").join(uuid(share)?))
}
fn sync_pending(dir: &Path, name: &str, v: &Value) -> Res<()> {
    trust::persist(dir, name, v)
}
pub(super) async fn share(
    w: WebviewWindow,
    id: &PersistedHubIdentity,
    g: u64,
    a: &Value,
) -> Res<Value> {
    let _lock = PUBLISH.try_lock().map_err(|_| "BUSY")?;
    let op = a["op"].as_str().ok_or("BAD_INPUT")?;
    let share = if op == "pickShare" {
        new_id()
    } else {
        uuid(a["id"].as_str().ok_or("BAD_INPUT")?)?.to_owned()
    };
    let dir = disk_share(id, &share)?;
    if op == "pickShare" {
        let path = select(w.clone()).await?;
        let source = CheckedRoot::open(&path)?.id;
        check(&w, g)?;
        fs::create_dir_all(&dir).map_err(|_| "IO")?;
        sync_pending(&dir, "source.json", &json!(source))?;
        return Ok(json!({"kind":"share","id":share,"ver":0,"counts":{}}));
    }
    let current = dir.join("current.json");
    let previous: Option<Value> = if current.try_exists().map_err(|_| "IO")? {
        Some(read(&current)?)
    } else {
        None
    };
    let version = previous
        .as_ref()
        .and_then(|v| v["ver"].as_u64())
        .unwrap_or(0);
    if op == "stop" {
        if version == 0 {
            return Err("STALE");
        }
        sync_pending(&dir, "stop.json", &json!({"expected_ver":version}))?;
        let b = trust::current(id).await?.ok_or("KEY_LOST")?;
        let reply: Value = control::request(
            id,
            &format!("shares/{share}/stop"),
            Some(json!({"expected_ver":version})),
            b.signer(),
            None,
        )
        .await?;
        if reply["ver"] != version + 1 {
            return Err("STALE");
        }
        return Ok(json!({"kind":"share","id":share,"ver":version+1,"counts":{}}));
    }
    if dir.join("stop.json").try_exists().map_err(|_| "IO")?
        || version >= MAX
        || (op == "publish") != (version == 0)
    {
        return Err("STALE");
    }
    let b = trust::current(id).await?.ok_or("KEY_LOST")?;
    let pending = dir.join("pending.json");
    let (p, manifest) = if pending.try_exists().map_err(|_| "IO")? {
        let p: Value = read(&pending)?;
        if p["expected_ver"] != version || p["share_ver"] != version + 1 {
            return Err("PUBLISH_CONFLICT");
        }
        let snapshot = dir.join(uuid(p["publish_op_id"].as_str().ok_or("STALE")?)?);
        let m: Manifest = read(&snapshot.join("manifest.json"))?;
        m.verify(&snapshot)?;
        if m.digest(&share, version + 1)? != p["manifest_sha256"] {
            return Err("HASH");
        }
        (p, m)
    } else {
        let source: Source = read(&dir.join("source.json"))?;
        source.verify()?;
        let root = CheckedRoot::open(&source.canonical_path)?;
        if root.id != source {
            return Err("SOURCE_CHANGED");
        }
        let operation = v7();
        let target = dir.join(&operation);
        let window = w.clone();
        let d = dir.clone();
        let m = tauri::async_runtime::spawn_blocking(move || {
            let temp = tempfile::Builder::new()
                .prefix("build-")
                .tempdir_in(&d)
                .map_err(|_| "IO")?;
            let m = build(root, temp.path(), &private(&window)?, || check(&window, g))?;
            check(&window, g)?;
            fs::rename(temp.path(), target).map_err(|_| "IO")?;
            Ok::<_, &'static str>(m)
        })
        .await
        .map_err(|_| "IO")??;
        let p = json!({"expected_ver":version,"share_ver":version+1,"publish_op_id":operation,"manifest_sha256":m.digest(&share,version+1)?});
        sync_pending(&dir, "pending.json", &p)?;
        (p, m)
    };
    manifest.source.verify()?;
    check(&w, g)?;
    let revision: Value = match control::request(
        id,
        &format!("shares/{share}/revision"),
        None,
        b.signer(),
        None,
    )
    .await
    {
        Ok(r) => r,
        Err("NOT_FOUND") if version == 0 => json!({"status":404,"code":"NOT_FOUND"}),
        Err("NOT_FOUND") => return Err("PUBLISH_CONFLICT"),
        Err(e) => return Err(e),
    };
    let final_rev = match reconcile(&p, &revision, previous.as_ref()) {
        "switch" => revision,
        "retry" => {
            let reply: Value = control::request(
                id,
                &format!("shares/{share}/publish"),
                Some(p.clone()),
                b.signer(),
                None,
            )
            .await?;
            if reconcile(&p, &reply["revision"], previous.as_ref()) != "switch" {
                return Err("PUBLISH_CONFLICT");
            }
            reply["revision"].clone()
        }
        _ => return Err("PUBLISH_CONFLICT"),
    };
    check(&w, g)?;
    manifest.source.verify()?;
    if dir.join("stop.json").try_exists().map_err(|_| "IO")? {
        return Err("REVOKED");
    }
    sync_pending(&dir, "current.json", &final_rev)?;
    fs::remove_file(pending).map_err(|_| "IO")?;
    Ok(json!({"kind":"share","id":share,"ver":version+1,"counts":manifest.counts}))
}
pub(super) fn serving(id: &PersistedHubIdentity, share: &str, ver: u64) -> Res<PathBuf> {
    let dir = disk_share(id, share)?;
    if dir.join("stop.json").try_exists().map_err(|_| "IO")?
        || dir.join("pending.json").try_exists().map_err(|_| "IO")?
    {
        return Err("REVOKED");
    }
    let current: Value = read(&dir.join("current.json"))?;
    if current["ver"] != ver || current["live"] != true {
        return Err("STALE");
    }
    let source: Source = read(&dir.join("source.json"))?;
    if source.verify().is_err() {
        sync_pending(&dir, "stop.json", &json!({"expected_ver":ver}))?;
        return Err("SOURCE_CHANGED");
    }
    Ok(dir.join(uuid(current["publish_op_id"].as_str().ok_or("STALE")?)?))
}
pub(super) fn respond(
    id: &PersistedHubIdentity,
    share: &str,
    ver: u64,
    op: &str,
    io: &mut (impl Read + Write),
) -> Res<()> {
    let dir = serving(id, share, ver)?;
    let m: Manifest = read(&dir.join("manifest.json"))?;
    let rev: Value = read(&disk_share(id, share)?.join("current.json"))?;
    if m.digest(share, ver)? != rev["manifest_sha256"] {
        return Err("HASH");
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Query {
        op: String,
        entry_id: String,
        cursor: Option<usize>,
    }
    let q: Query = serde_json::from_slice(&read_frame(&mut *io, 2)?).map_err(|_| "BAD_INPUT")?;
    if q.op != op {
        return Err("STALE");
    }
    let root = q.entry_id == "00000000-0000-0000-0000-000000000000";
    let entry = m.entries.iter().find(|e| e.1 == q.entry_id);
    if op == "list" {
        let prefix = if root {
            ""
        } else {
            entry
                .filter(|e| e.2 == "dir")
                .ok_or("NOT_FOUND")?
                .0
                .as_str()
        };
        let children: Vec<_> = m
            .entries
            .iter()
            .filter(|e| e.0.rsplit_once('/').map_or("", |p| p.0) == prefix)
            .collect();
        let offset = q.cursor.unwrap_or(0);
        if offset > children.len() {
            return Err("BAD_INPUT");
        }
        let mut entries = vec![];
        for (path, id, kind, size, _) in children.iter().skip(offset).take(128) {
            let name = path.rsplit('/').next().ok_or("IO")?;
            entries.push(json!({"id":id,"parent":q.entry_id,"name":name,"kind":kind,"size":size,"mime":mime(name)}))
        }
        let end = offset + entries.len();
        let mut response = json!({"entries":entries});
        if end < children.len() {
            response["next"] = json!(end)
        }
        if root {
            response["root_name"] = json!(m.label);
            response["file_count"] = json!(m.entries.iter().filter(|e| e.2 == "file").count());
            response["total_bytes"] = json!(m.entries.iter().map(|e| e.3).sum::<u64>());
        }
        return frame(io, 3, response.to_string().as_bytes());
    }
    let (name, entry, _, size, sha) = entry.filter(|e| e.2 == "file").ok_or("NOT_FOUND")?;
    let mut f = File::open(dir.join(uuid(entry)?)).map_err(|_| "IO")?;
    let digest = sha.as_deref().ok_or("HASH")?;
    if hash(&mut f)? != digest {
        return Err("HASH");
    }
    use std::io::Seek;
    f.rewind().map_err(|_| "IO")?;
    if op == "preview" {
        if *size > 8 << 20 {
            return Err("PREVIEW_LIMIT");
        }
        let mut bytes = Zeroizing::new(Vec::new());
        f.read_to_end(&mut bytes).map_err(|_| "IO")?;
        inspect(name, &bytes)?;
        f.rewind().map_err(|_| "IO")?;
    } else if op != "fetch" {
        return Err("BAD_INPUT");
    }
    frame(
        &mut *io,
        4,
        json!({"id":entry,"size":size,"mime":mime(name),"sha256":digest})
            .to_string()
            .as_bytes(),
    )?;
    send_file(f, io, *size, digest)
}
fn mime(name: &str) -> &'static str {
    relay::text_mime(name)
        .or_else(|_| relay::image_mime(name))
        .unwrap_or("application/octet-stream")
}
fn inspect(name: &str, data: &[u8]) -> Res<()> {
    if relay::image_mime(name).is_ok() {
        preview::decode(name, data)?;
        return Ok(());
    }
    relay::text_mime(name)?;
    if data.len() > 1 << 20 {
        return Err("PREVIEW_LIMIT");
    }
    let lower = std::str::from_utf8(data)
        .map_err(|_| "UNSUPPORTED")?
        .to_ascii_lowercase();
    if lower.contains(char::from(0))
        || ["<html", "<svg", "<script", "<!doctype", "%pdf-"]
            .iter()
            .any(|p| lower.contains(p))
    {
        return Err("UNSUPPORTED");
    }
    Ok(())
}
#[derive(Serialize, Deserialize)]
pub(super) struct Item {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub digest: String,
}
pub(super) fn inbox(id: &PersistedHubIdentity) -> Res<Vec<Value>> {
    let root = area(id)?.join("inbox/ready");
    let mut items = vec![];
    if !root.try_exists().map_err(|_| "IO")? {
        return Ok(items);
    }
    for d in fs::read_dir(root).map_err(|_| "IO")? {
        let d = d.map_err(|_| "IO")?;
        if !d.file_type().map_err(|_| "IO")?.is_dir() {
            continue;
        }
        let i: Item = read(&d.path().join("item.json"))?;
        if d.file_name() != std::ffi::OsStr::new(uuid(&i.id)?) || !safe_name(&i.name) {
            return Err("CHANGED");
        }
        let export = read::<Value>(&d.path().join("export.json")).ok();
        items.push(json!({"id":i.id,"name":i.name,"size":i.size,"state":"ready","exportId":export.as_ref().map(|e|&e["id"])}))
    }
    Ok(items)
}
pub(super) fn receive<R: Read>(
    root: &Path,
    transfer: &str,
    item: &Item,
    src: &mut R,
    check: impl Fn(&R) -> Res<()>,
) -> Res<()> {
    if !safe_name(&item.name) || item.size > 1 << 30 {
        return Err("BAD_INPUT");
    }
    let partial = root.join(".partial");
    let ready = root.join("ready");
    fs::create_dir_all(&partial)
        .and_then(|_| fs::create_dir_all(&ready))
        .map_err(|_| "IO")?;
    space(
        root,
        allocation(
            item.size,
            fs4::allocation_granularity(root).map_err(|_| "NO_SPACE")?,
        )?,
        1,
    )?;
    let stage = partial.join(uuid(transfer)?);
    fs::create_dir(&stage).map_err(|_| "IO")?;
    let outcome = (|| {
        let dest = stage.join("payload");
        let mut f = File::create_new(&dest).map_err(|_| "IO")?;
        receive_file(&mut *src, &mut f, item.size, &item.digest)?;
        f.sync_all().map_err(|_| "IO")?;
        drop(f);
        if hash(&mut File::open(&dest).map_err(|_| "IO")?)? != item.digest {
            return Err("HASH");
        }
        sync_pending(&stage, "item.json", &json!(item))?;
        check(src)?;
        let path = ready.join(uuid(&item.id)?);
        if path.try_exists().map_err(|_| "IO")? {
            return Err("EXISTS");
        }
        fs::rename(&stage, path).map_err(|_| "IO")
    })();
    if outcome.is_err() {
        for name in ["payload", "item.json"] {
            let _ = fs::remove_file(stage.join(name));
        }
        let _ = fs::remove_dir(stage);
    }
    outcome
}
#[derive(Serialize, Deserialize)]
struct Export {
    id: String,
    folder: Source,
    file: Source,
    name: String,
    digest: String,
}
pub(super) async fn export(
    w: WebviewWindow,
    id: &PersistedHubIdentity,
    g: u64,
    a: &Value,
) -> Res<()> {
    let root = area(id)?;
    let exports = root.join("exports");
    if a["op"] == "openLocal" {
        let export = uuid(a["exportId"].as_str().ok_or("BAD_INPUT")?)?;
        let record: Export = read(&exports.join(export)).map_err(|_| "NOT_FOUND")?;
        if record.id != export || !safe_name(&record.name) {
            return Err("NOT_FOUND");
        }
        let ext = record
            .name
            .rsplit_once('.')
            .map(|(_, s)| s.to_ascii_lowercase())
            .ok_or("UNSUPPORTED")?;
        match ext.as_str() {
            "txt" | "md" | "png" | "jpg" | "jpeg" | "webp" => (),
            "bat" | "ps1" | "exe" | "com" | "cmd" | "vbs" | "js" | "msi" | "scr" | "lnk" => {
                return Err("EXECUTABLE")
            }
            _ => return Err("UNSUPPORTED"),
        }
        record.folder.verify().map_err(|_| "CHANGED")?;
        protected(&record.folder.canonical_path, &private(&w)?)?;
        let cap = CheckedRoot::open(&record.folder.canonical_path)?;
        let mut f = cap.file(Path::new(&record.name)).map_err(|_| "CHANGED")?;
        if snapshot::identity(&f)? != record.file || hash(&mut f)? != record.digest {
            return Err("CHANGED");
        }
        use std::io::Seek;
        f.rewind().map_err(|_| "IO")?;
        let mut bytes = Zeroizing::new(vec![]);
        f.take((8 << 20) + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| "IO")?;
        inspect(&record.name, &bytes)?;
        check(&w, g)?;
        return crate::workspace_files::system_open::spawn_reveal(
            &record.folder.canonical_path.join(&record.name),
        )
        .map_err(|_| "IO");
    }
    let mode = a["mode"].as_str().ok_or("BAD_INPUT")?;
    if mode == "cancel" {
        return Err("CANCELLED");
    }
    let item = uuid(a["id"].as_str().ok_or("BAD_INPUT")?)?;
    let dir = root.join("inbox/ready").join(item);
    let i: Item = read(&dir.join("item.json")).map_err(|_| "NOT_READY")?;
    if i.id != item || !safe_name(&i.name) || i.size > 1 << 30 {
        return Err("CHANGED");
    }
    let mut src = File::open(dir.join("payload")).map_err(|_| "CHANGED")?;
    if src.metadata().map_err(|_| "IO")?.len() != i.size || hash(&mut src)? != i.digest {
        return Err("CHANGED");
    }
    use std::io::Seek;
    src.rewind().map_err(|_| "IO")?;
    let path = select(w.clone()).await?;
    let cap = CheckedRoot::open(&path)?;
    space(
        &path,
        allocation(
            i.size,
            fs4::allocation_granularity(&path).map_err(|_| "NO_SPACE")?,
        )?,
        1,
    )?;
    let mut tmp = tempfile::NamedTempFile::new_in(&path).map_err(|_| "IO")?;
    let mut buf = Zeroizing::new(vec![0; BLOCK]);
    let mut remaining = i.size;
    while remaining > 0 {
        check(&w, g)?;
        space(&path, remaining, 1)?;
        let n = remaining.min(BLOCK as u64) as usize;
        src.read_exact(&mut buf[..n]).map_err(|_| "CHANGED")?;
        tmp.write_all(&buf[..n]).map_err(|_| "NO_SPACE")?;
        remaining -= n as u64;
    }
    tmp.as_file().sync_all().map_err(|_| "IO")?;
    tmp.rewind().map_err(|_| "IO")?;
    if hash(tmp.as_file_mut())? != i.digest {
        return Err("CHANGED");
    }
    #[cfg(windows)]
    if permit_volume(&volume(&path)?, mode)? {
        mark_download(tmp.path())?
    } else {
        crate::ulog_warn!("[device-link] MOTW_UNAVAILABLE")
    }
    let mut count = 0;
    let path_name = Path::new(&i.name);
    let stem = path_name
        .file_stem()
        .and_then(|s| s.to_str())
        .ok_or("BAD_INPUT")?;
    let suffix = path_name
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{s}"))
        .unwrap_or_default();
    loop {
        cap.verify()?;
        check(&w, g)?;
        let name = if count == 0 {
            i.name.clone()
        } else {
            format!("{stem} ({count}){suffix}")
        };
        match tmp.persist_noclobber(path.join(&name)) {
            Ok(file) => {
                let record = Export {
                    id: new_id(),
                    folder: cap.id,
                    file: snapshot::identity(&file)?,
                    name,
                    digest: i.digest,
                };
                fs::create_dir_all(&exports).map_err(|_| "IO")?;
                sync_pending(&exports, &record.id, &json!(record))?;
                return sync_pending(&dir, "export.json", &json!({"id":record.id}));
            }
            Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => {
                if mode != "both" || count >= 10000 {
                    return Err("EXISTS");
                }
                count += 1;
                tmp = err.file;
            }
            Err(_) => return Err("IO"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn components() {
        for name in ["a.txt", "报告.pdf", "normal.md"] {
            assert!(safe_name(name))
        }
        for name in [
            "",
            ".",
            "..",
            "a.",
            "a ",
            "a:b",
            "a/b",
            "aux.txt",
            "con",
            "COM1.zip",
            "Lpt9",
            "bad\u{0}name",
        ] {
            assert!(!safe_name(name))
        }
    }
    #[test]
    fn reject_executables() {
        for name in ["x.bat", "x.ps1", "x.exe", "x.lnk", "x.svg", "x.html"] {
            assert!(inspect(name, b"abc").is_err());
        }
        assert!(inspect("x.txt", b"a\0b").is_err());
        assert!(inspect("x.txt", &vec![b'a'; (1 << 20) + 1]).is_err());
        assert!(inspect("x.txt", b"hello").is_ok());
    }
    #[test]
    fn motw_volume_policy() {
        assert_eq!(permit_volume("NTFS", "confirmUnmarked"), Ok(true));
        for fs in ["exFAT", "FAT32"] {
            for mode in ["ask", "both"] {
                assert_eq!(permit_volume(fs, mode), Err("MOTW_UNAVAILABLE"))
            }
            assert_eq!(permit_volume(fs, "confirmUnmarked"), Ok(false));
        }
        assert!(permit_volume("other", "confirmUnmarked").is_err());
    }
    #[test]
    fn space_overflow() {
        assert_eq!(budget(500 << 30, 12 << 30, 1, 1), Err("NO_SPACE"));
        assert_eq!(
            budget(500 << 30, (25 << 30) + (16 << 20) + 8192, 4096, 1),
            Ok(())
        );
        assert_eq!(
            budget(500 << 30, (25 << 30) + (16 << 20) + 8191, 4096, 1),
            Err("NO_SPACE")
        );
        assert_eq!(allocation(4097, 4096), Ok(8192));
        assert!(allocation(u64::MAX, 4096).is_err());
        assert!(allocation(2, 0).is_err())
    }
}

#[test]
fn snapshot_and_tamper() {
    TEST_VOLUME.set(Some((500 << 30, 40 << 30)));
    let source = tempfile::tempdir_in(dirs::home_dir().unwrap()).unwrap();
    let target = tempfile::tempdir().unwrap();
    fs::write(source.path().join("one.txt"), b"one").unwrap();
    let root = CheckedRoot::open(source.path()).unwrap();
    let manifest = build(root, target.path(), &[], || Ok(())).unwrap();
    assert_eq!(manifest.entries.len(), 1);
    fs::write(source.path().join("one.txt"), b"two").unwrap();
    let copy = target.path().join(&manifest.entries[0].1);
    assert_eq!(fs::read(&copy).unwrap(), b"one");
    fs::write(copy, b"bad").unwrap();
    assert_eq!(manifest.verify(target.path()), Err("HASH"));
    assert_eq!(
        protected(source.path(), &[source.path().to_owned()]),
        Err("PRIVATE_ROOT")
    );
}
#[test]
fn ready_only_after_digest_and_lease() {
    TEST_VOLUME.set(Some((500 << 30, 40 << 30)));
    let tmp = tempfile::tempdir().unwrap();
    let item = Item {
        id: new_id(),
        name: "sample.txt".into(),
        size: 3,
        digest: format!("{:x}", Sha256::digest(b"abc")),
    };
    let mut wire = vec![];
    send_file(&b"abc"[..], &mut wire, item.size, &item.digest).unwrap();
    let ready = tmp.path().join("ready").join(&item.id);
    assert_eq!(
        receive(tmp.path(), &new_id(), &item, &mut wire.as_slice(), |_| Err(
            "LEASE_EXPIRED"
        )),
        Err("LEASE_EXPIRED")
    );
    assert!(!ready.exists());
    let mut bad = wire.clone();
    bad[10] ^= 1;
    assert_eq!(
        receive(
            tmp.path(),
            &new_id(),
            &item,
            &mut bad.as_slice(),
            |_| Ok(())
        ),
        Err("HASH")
    );
    assert!(!ready.exists());
    receive(tmp.path(), &new_id(), &item, &mut wire.as_slice(), |_| {
        Ok(())
    })
    .unwrap();
    assert_eq!(fs::read(ready.join("payload")).unwrap(), b"abc");
}
#[cfg(windows)]
#[test]
fn ads_write_failure() {
    let tmp = tempfile::tempdir().unwrap();
    let p = tmp.path().join("incoming");
    fs::write(&p, b"data").unwrap();
    fs::write(tmp.path().join("incoming:Zone.Identifier"), b"wrong").unwrap();
    assert_eq!(mark_download(&p), Err("MOTW_FAILED"));
}
