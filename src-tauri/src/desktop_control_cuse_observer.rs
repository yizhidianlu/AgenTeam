use super::*;
use notify_debouncer_full::notify::{self, RecursiveMode, Watcher};
use std::{
    collections::HashMap,
    ffi::OsString,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Instant, SystemTime},
};
use DesktopControlActivityPhase as Phase;

fn is_cuse(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| {
            name.eq_ignore_ascii_case("cuse.exe") || name.eq_ignore_ascii_case("cuse")
        })
}

fn discovery_phase<'a>(bind: bool, mut args: impl Iterator<Item = &'a str>) -> Phase {
    let mut seen = std::collections::HashSet::new();
    let mut target = false;
    while let Some(arg) = args.next() {
        if bind && !arg.starts_with('-') {
            let id = arg
                .strip_prefix("hwnd:")
                .or_else(|| arg.strip_prefix("cg:"))
                .unwrap_or(arg);
            if target || id.is_empty() || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Phase::Acting;
            }
            target = true;
            continue;
        }
        let (key, inline) = arg
            .split_once('=')
            .map_or((arg, None), |(k, v)| (k, Some(v)));
        if !seen.insert(key) {
            return Phase::Acting;
        }
        if matches!(
            (bind, key),
            (true, "--image" | "--full") | (false, "--titles")
        ) && inline.is_none()
        {
            continue;
        }
        let Some(value) = inline.or_else(|| args.next()) else {
            return Phase::Acting;
        };
        if value.trim().is_empty() || value.starts_with('-') {
            return Phase::Acting;
        }
        let valid = match (bind, key) {
            (true, "--app") if !target => {
                target = true;
                true
            }
            (true, "--control" | "--label") | (false, "--query") => true,
            (true, "--mode") => value == "background",
            (true, "--lease-secs") => matches!(value.parse::<u64>(), Ok(10..=1800)),
            (false, "--source") => {
                matches!(value, "all" | "windows" | "apps" | "displays" | "providers")
            }
            (false, "--offset") => value.parse::<u64>().is_ok(),
            (false, "--limit") => matches!(value.parse::<u64>(), Ok(1..=100)),
            _ => false,
        };
        if !valid {
            return Phase::Acting;
        }
    }
    if bind && (!target || (seen.contains("--full") && seen.contains("--control"))) {
        Phase::Acting
    } else if seen.contains("--image") {
        Phase::CaptureStart
    } else {
        Phase::Observing
    }
}

fn classify(args: &[OsString]) -> Option<Phase> {
    let raw = args;
    let mut args = args.iter().filter_map(|a| a.to_str()).peekable();
    while matches!(args.peek(), Some(&"--json" | &"--quiet")) {
        args.next();
    }
    Some(match args.next()? {
        sub @ ("discover" | "bind") => {
            if raw.iter().any(|a| a.to_str().is_none()) {
                return Some(Phase::Acting);
            }
            discovery_phase(sub == "bind", args)
        }
        "capture" | "scroll-capture" | "screenshot" => Phase::CaptureStart,
        "act" | "click" | "double-click" | "right-click" | "type" | "key" | "press" | "hotkey"
        | "set-value" | "scroll" | "move" | "drag" | "batch" | "stroke" | "focus" | "open" => {
            Phase::Acting
        }
        "observe" | "read-tree" | "action-status" | "capture-status" | "apps" | "displays"
        | "cursor" | "info" | "doctor" | "schema" | "readme" => Phase::Observing,
        "window" => match args.next()? {
            "focus" | "activate" | "close" | "minimize" | "maximize" | "restore" | "resize"
            | "move" => Phase::Acting,
            "list" | "info" | "get" | "find" | "inspect" => Phase::Observing,
            _ => return None,
        },
        "session" => match args.next()? {
            "status" => Phase::Observing,
            "open" => {
                while let Some(arg) = args.next() {
                    if arg == "--mode=foreground"
                        || (arg == "--mode" && args.next() == Some("foreground"))
                    {
                        return Some(Phase::Acting);
                    }
                }
                Phase::Observing
            }
            _ => return None,
        },
        flag if flag.starts_with('-') && args.any(|a| matches!(a, "bind" | "discover")) => {
            Phase::Acting
        }
        _ => return None,
    })
}

fn strongest(a: Option<Phase>, b: Option<Phase>) -> Option<Phase> {
    [a, b].into_iter().flatten().max_by_key(|p| match p {
        Phase::CaptureStart => 3,
        Phase::Acting => 2,
        _ => 1,
    })
}

// Restrict command-line collection to matching processes of our own user.
fn processes(stop: bool) -> Option<Phase> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let me = sysinfo::get_current_pid().ok()?;
    let mut ids: Vec<_> = sys
        .processes()
        .iter()
        .filter_map(|(pid, p)| (*pid != me && is_cuse(Path::new(p.name()))).then_some(*pid))
        .collect();
    if ids.is_empty() {
        return None;
    }
    ids.push(me);
    let kind = ProcessRefreshKind::nothing()
        .with_user(UpdateKind::Always)
        .with_exe(UpdateKind::Always);
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&ids), true, kind);
    let uid = sys.process(me)?.user_id()?.clone();
    ids.retain(|pid| {
        *pid != me
            && sys
                .process(*pid)
                .is_some_and(|p| p.user_id() == Some(&uid) && p.exe().is_some_and(is_cuse))
    });
    if !stop && !ids.is_empty() {
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&ids),
            true,
            kind.with_cmd(UpdateKind::Always),
        );
    }
    let mut activity = None;
    for pid in ids {
        let Some(p) = sys.process(pid) else { continue };
        if p.user_id() != Some(&uid) || !p.exe().is_some_and(is_cuse) {
            continue;
        }
        if stop {
            terminate(p);
        } else if let Some(args) = p.cmd().get(1..) {
            activity = strongest(activity, classify(args));
        }
    }
    activity
}

#[cfg(windows)]
fn terminate(process: &sysinfo::Process) -> bool {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_TERMINATE,
    };

    // Use the same kernel process object for the birth-time check and the
    // termination so PID reuse cannot redirect the signal after that check.
    let raw = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
            0,
            process.pid().as_u32(),
        )
    };
    if raw.is_null() {
        return false;
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(raw) };
    let raw = handle.as_raw_handle();
    let [mut creation, mut exit, mut kernel, mut user] = [FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    }; 4];
    if unsafe { GetProcessTimes(raw, &mut creation, &mut exit, &mut kernel, &mut user) } == 0 {
        return false;
    }
    let filetime = (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
    const WINDOWS_EPOCH_OFFSET_SECONDS: u64 = 11_644_473_600;
    let start_time = (filetime / 10_000_000).checked_sub(WINDOWS_EPOCH_OFFSET_SECONDS);
    start_time == Some(process.start_time()) && unsafe { TerminateProcess(raw, 1) != 0 }
}

#[cfg(not(windows))]
fn terminate(process: &sysinfo::Process) -> bool {
    process.kill()
}

const LIMIT: u64 = 256 * 1024;
const POLL: Duration = Duration::from_millis(250);

fn status(exe: &Path, file: &Path) -> Option<u64> {
    use std::process::Stdio;
    let mut child = crate::process_cmd::new(exe)
        .args(["session", "status", "--session"])
        .arg(file)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(result)) if result.success() => break,
            Ok(None) if start.elapsed() < Duration::from_millis(600) => {
                std::thread::sleep(Duration::from_millis(15))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let doc: serde_json::Value = serde_json::from_reader(child.stdout.take()?.take(LIMIT)).ok()?;
    doc.pointer("/result/next_sequence")
        .or_else(|| doc.pointer("/result/status/next_sequence"))?
        .as_u64()
}

#[derive(Default)]
struct Files {
    stamps: HashMap<PathBuf, (SystemTime, u64)>,
    seq: HashMap<PathBuf, u64>,
    credentials: Vec<PathBuf>,
    pending: Vec<PathBuf>,
    last_probe: Option<Instant>,
    exe: Option<PathBuf>,
}

impl Files {
    fn changed(&mut self, path: &Path, baseline: bool) -> Option<Phase> {
        let Ok(meta) = fs::symlink_metadata(path) else {
            self.stamps.retain(|p, _| !p.starts_with(path));
            self.seq.retain(|p, _| !p.starts_with(path));
            self.credentials.retain(|p| !p.starts_with(path));
            self.pending.retain(|p| !p.starts_with(path));
            return None;
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return None;
            } // reparse point
        }
        if meta.is_symlink() {
            return None;
        }
        if meta.is_dir() {
            return fs::read_dir(path)
                .ok()?
                .flatten()
                .filter(|e| {
                    let name = e.file_name();
                    let name = name.to_string_lossy();
                    name.starts_with("session-") || name == "images" || path.ends_with("images")
                })
                .fold(None, |best, e| {
                    strongest(best, self.changed(&e.path(), baseline))
                });
        }
        if !meta.is_file() {
            return None;
        }
        let name = path.file_name()?.to_str()?;
        let image = path.parent()?.ends_with("images")
            && matches!(path.extension()?.to_str()?, "png" | "jpg" | "webp");
        if !(image || name.starts_with("session-") && name.ends_with(".json")) {
            return None;
        }
        let stamp = (meta.modified().ok()?, meta.len());
        if self.stamps.get(path) == Some(&stamp) {
            return None;
        }
        if image {
            self.stamps.insert(path.into(), stamp);
            if baseline {
                return None;
            }
            let host = path.parent()?.parent()?;
            for file in &self.credentials {
                if self.exe.is_some() && file.parent() == Some(host) && !self.pending.contains(file)
                {
                    self.pending.push(file.clone());
                }
            }
            return Some(Phase::Observing);
        }
        if meta.len() > LIMIT {
            return None;
        }
        let doc: serde_json::Value =
            serde_json::from_reader(fs::File::open(path).ok()?.take(LIMIT)).ok()?;
        let seq = doc
            .pointer("/status/next_sequence")
            .or_else(|| doc.get("next_sequence"))
            .and_then(|v| v.as_u64());
        let new = self.stamps.insert(path.into(), stamp).is_none();
        if let Some(n) = seq {
            if self.seq.insert(path.into(), n).is_some_and(|old| n > old) {
                return Some(Phase::Acting);
            }
        } else if doc.get("session_id").is_some() && doc.get("token").is_some() {
            self.credentials.retain(|p| p != path);
            self.credentials.insert(0, path.into());
            self.credentials
                .sort_by_key(|p| std::cmp::Reverse(self.stamps.get(p).copied()));
            self.credentials.truncate(4);
            self.pending.retain(|p| self.credentials.contains(p));
            if !baseline && self.exe.is_some() && !self.pending.iter().any(|p| p == path) {
                self.pending.push(path.into());
            }
        }
        if baseline {
            return None;
        }
        let action = doc
            .get("last_action")
            .or_else(|| doc.get("state"))
            .and_then(|v| v.as_str());
        if matches!(action, Some("act" | "acting" | "click" | "type")) {
            return Some(Phase::Acting);
        }
        new.then_some(Phase::Observing)
    }

    fn probe(&mut self) -> Option<Phase> {
        let exe = self.exe.as_ref()?;
        if self
            .last_probe
            .is_some_and(|t| t.elapsed() < Duration::from_millis(400))
        {
            return None;
        }
        let file = self.pending.pop()?;
        self.last_probe = Some(Instant::now());
        if !self.credentials.contains(&file)
            || file.canonicalize().ok()
                != file
                    .parent()?
                    .canonicalize()
                    .ok()
                    .map(|p| p.join(file.file_name().unwrap_or_default()))
        {
            return None;
        }
        let n = status(exe, &file)?;
        self.seq
            .insert(file, n)
            .is_some_and(|old| n > old)
            .then_some(Phase::Acting)
    }
}

pub(super) type Scan = fn(bool) -> Option<Phase>;
pub(super) enum Signal {
    Event(Vec<PathBuf>),
    Wake,
    Shutdown,
}

impl DesktopControlCoordinator {
    pub(crate) fn start_cuse_observer(&self, app: AppHandle) {
        use tauri::Manager;
        let Ok(resources) = app.path().resource_dir() else {
            return;
        };
        let exe = resources
            .join("bundled-skills/cuse/scripts")
            .join(if cfg!(windows) { "cuse.exe" } else { "cuse" });
        let Some(base) = dirs::data_local_dir() else {
            return;
        };
        let mut roots = vec![base.join("Cuse")];
        if cfg!(target_os = "macos") {
            if let Some(home) = dirs::home_dir() {
                roots.push(home.join(".local/share/Cuse"));
            }
        }
        self.observe(Some(app), roots, Some(exe), processes);
    }

    pub(super) fn observe<R: Runtime>(
        &self,
        app: Option<AppHandle<R>>,
        roots: Vec<PathBuf>,
        exe: Option<PathBuf>,
        scan: Scan,
    ) {
        let (tx, rx) = mpsc::channel();
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        inner.observer = Some((tx.clone(), scan));
        drop(inner);
        let coord = self.clone();
        let _ = std::thread::Builder::new()
            .name("cuse-companion-observer".into())
            .spawn(move || {
                let mut files = Files {
                    exe,
                    ..Default::default()
                };
                let filter = roots.clone();
                let mut watcher =
                    notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
                        if let Ok(event) = result {
                            if event.kind.is_access() {
                                return;
                            }
                            let paths: Vec<_> = event
                                .paths
                                .into_iter()
                                .filter(|p| filter.iter().any(|r| p.starts_with(r)))
                                .collect();
                            if !paths.is_empty() {
                                let _ = tx.send(Signal::Event(paths));
                            }
                        }
                    })
                    .ok();
                let mut mounted = std::collections::HashSet::new();
                let mut mount = |root: &Path| {
                    let Some(w) = watcher.as_mut() else { return };
                    if root.is_dir() {
                        if !mounted.contains(root)
                            && w.watch(root, RecursiveMode::Recursive).is_ok()
                        {
                            mounted.insert(root.to_owned());
                        }
                    } else if let Some(parent) = root.parent() {
                        if mounted.remove(root) {
                            let _ = w.unwatch(root);
                        }
                        let _ = w.watch(parent, RecursiveMode::NonRecursive);
                    }
                };
                for root in &roots {
                    mount(root);
                    files.changed(root, true);
                }
                // No periodic wakeups unless leased, stopped, probing or settling.
                let mut active = false;
                let mut last = None;
                loop {
                    let signal = if active {
                        match rx.recv_timeout(POLL) {
                            Ok(s) => s,
                            Err(mpsc::RecvTimeoutError::Timeout) => Signal::Wake,
                            Err(_) => break,
                        }
                    } else if let Ok(s) = rx.recv() {
                        s
                    } else {
                        break;
                    };
                    let mut phase = None;
                    match signal {
                        Signal::Shutdown => break,
                        Signal::Event(paths) => {
                            for path in paths {
                                if roots.contains(&path) {
                                    mount(&path);
                                }
                                phase = strongest(phase, files.changed(&path, false));
                            }
                        }
                        Signal::Wake => {}
                    }
                    let (stopped, leased, capture, seq, current, expired) = {
                        let Ok(mut i) = coord.inner.lock() else { break };
                        if i.shutting_down {
                            break;
                        }
                        let before = i.leases.len();
                        i.prune();
                        (
                            i.emergency_stopped,
                            !i.leases.is_empty(),
                            i.capture,
                            i.idle_hide_seq,
                            i.phase,
                            before > 0 && i.leases.is_empty(),
                        )
                    };
                    if stopped {
                        scan(true);
                        active = true;
                        last = None;
                        files.pending.clear();
                        continue;
                    }
                    // A status subprocess is synchronous; never sample our own probe.
                    let sampled = scan(false);
                    phase = strongest(phase, sampled);
                    phase = strongest(phase, files.probe());
                    let report = |phase: Phase| {
                        coord.apply_activity(
                            app.as_ref(),
                            DesktopControlActivityRequest {
                                phase,
                                session_id: None,
                                tool_name: None,
                                subcommand: Some(
                                    match phase {
                                        Phase::Acting => "act",
                                        Phase::CaptureStart => "screenshot",
                                        _ => "observe",
                                    }
                                    .into(),
                                ),
                                lease_id: None,
                                lease_action: None,
                            },
                            Some(seq),
                        )
                    };
                    if let Some(start) = capture {
                        if start.0.elapsed() >= Duration::from_secs(5)
                            || (start.1 && sampled != Some(Phase::CaptureStart))
                        {
                            report(Phase::CaptureEnd);
                            last = Some(Instant::now());
                        }
                        active = true;
                        continue;
                    }
                    if let Some(p) = phase {
                        report(p);
                        last = Some(Instant::now());
                    } else if expired
                        || (!leased
                            && last.is_some_and(|t: Instant| t.elapsed() >= coord.idle_hide_delay))
                    {
                        if matches!(
                            current,
                            DesktopControlPhase::Observing | DesktopControlPhase::Acting
                        ) {
                            report(Phase::Idle);
                            coord.hide_if_idle_seq_matches(app.as_ref(), seq.saturating_add(1));
                        }
                        last = None;
                    }
                    active = leased || last.is_some() || !files.pending.is_empty();
                }
            });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_exact_targets_and_closed_actions() {
        assert!(is_cuse(Path::new("cuse.exe")));
        assert!(is_cuse(Path::new("cuse")));
        assert!(!is_cuse(Path::new("excuse.exe")));
        assert!(!is_cuse(Path::new("AgenTeam.exe")));
        for (cmd, expected) in [
            ("discover", Some(Phase::Observing)),
            ("bind hwnd:123", Some(Phase::Observing)),
            ("bind hwnd:123 --mode background", Some(Phase::Observing)),
            ("bind --mode=background hwnd:123", Some(Phase::Observing)),
            ("discover --unexpected", Some(Phase::Acting)),
            ("bind", Some(Phase::Acting)),
            ("bind hwnd:123 --mode foreground", Some(Phase::Acting)),
            ("bind hwnd:123 --mode=foreground", Some(Phase::Acting)),
            ("bind hwnd:123 --foreground", Some(Phase::Acting)),
            ("bind hwnd:123 --mode", Some(Phase::Acting)),
            ("bind hwnd:123 --mode surprise", Some(Phase::Acting)),
            (
                "bind hwnd:123 --mode background --mode foreground",
                Some(Phase::Acting),
            ),
            ("bind hwnd:123 --unknown", Some(Phase::Acting)),
            ("bind hwnd:123 extra", Some(Phase::Acting)),
            ("bind --mode background", Some(Phase::Acting)),
            ("bind hwnd:123 --mode=$mode", Some(Phase::Acting)),
            (
                "discover --source windows --query Editor --titles --offset 0 --limit 25",
                Some(Phase::Observing),
            ),
            (
                "bind --app Editor --lease-secs 100 --control Title --label test",
                Some(Phase::Observing),
            ),
            ("bind hwnd:123 --image", Some(Phase::CaptureStart)),
            ("bind --app Editor hwnd:123", Some(Phase::Acting)),
            ("discover --limit 101", Some(Phase::Acting)),
            ("discover --source bad", Some(Phase::Acting)),
            ("--mode foreground bind hwnd:123", Some(Phase::Acting)),
            (
                "bind hwnd:123 --mode=background --mode=background",
                Some(Phase::Acting),
            ),
            ("bind hwnd:123 --full --control name", Some(Phase::Acting)),
            ("__host", None),
            ("__worker", None),
            ("mcp", None),
            ("--help", None),
            ("act --session TOKEN", Some(Phase::Acting)),
            ("observe --session TOKEN", Some(Phase::Observing)),
            ("window list", Some(Phase::Observing)),
            ("window focus 60010a0", Some(Phase::Acting)),
            ("session open --mode foreground", Some(Phase::Acting)),
            ("session open", Some(Phase::Observing)),
            ("screenshot", Some(Phase::CaptureStart)),
        ] {
            assert_eq!(
                classify(
                    &cmd.split_whitespace()
                        .map(OsString::from)
                        .collect::<Vec<_>>()
                ),
                expected
            );
        }
    }
}
