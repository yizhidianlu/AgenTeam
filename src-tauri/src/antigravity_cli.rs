//! Desktop-only Antigravity CLI maintenance. No executable, URL or arguments from IPC.
use crate::{egress_restriction, process_cmd, proxy_config};
use std::{
    io::Read,
    path::PathBuf,
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use tokio::sync::Mutex;

type Result<T> = std::result::Result<T, &'static str>;
const FAILED: &str = "AGY_INSTALL_FAILED";
const TIMEOUT: &str = "AGY_NETWORK_TIMEOUT";
const RESTRICTED: &str = "AGY_EGRESS_RESTRICTED";
const BUSY: &str = "AGY_ACTION_IN_PROGRESS";
const IN_USE: &str = "AGY_IN_USE";
const LIMIT: usize = 1024 * 1024;
static ACTION: Mutex<()> = Mutex::const_new(());

#[derive(serde::Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Install,
    Update,
    Login,
}

fn installer(windows: bool) -> (&'static str, &'static str) {
    if windows {
        ("https://antigravity.google/cli/install.ps1", "install.ps1")
    } else {
        ("https://antigravity.google/cli/install.sh", "install.sh")
    }
}

fn defaults(local: Option<PathBuf>, home: Option<PathBuf>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(root) = local {
        paths.push(root.join("agy/bin/agy.exe"));
    }
    if let Some(root) = home {
        paths.push(root.join(".local/bin/agy"));
        paths.push(root.join(".agy/bin/agy"));
    }
    paths
}

pub(crate) fn resolve() -> Option<PathBuf> {
    crate::system_binary::find("agy").or_else(|| {
        #[cfg(windows)]
        let paths = defaults(std::env::var_os("LOCALAPPDATA").map(PathBuf::from), None);
        #[cfg(not(windows))]
        let paths = defaults(None, crate::app_dirs::user_home_dir());
        paths.into_iter().find(|p| p.is_absolute() && p.is_file())
    })
}

fn configure_proxy(cmd: &mut Command, url: &str) {
    for key in ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] {
        cmd.env(key, url).env(key.to_ascii_lowercase(), url);
    }
    cmd.env("NO_PROXY", proxy_config::LOCALHOST_NO_PROXY)
        .env("no_proxy", proxy_config::LOCALHOST_NO_PROXY);
}

fn check_usage(active: bool) -> Result<()> {
    if active {
        Err(IN_USE)
    } else {
        Ok(())
    }
}

fn check_idle() -> Result<()> {
    #[cfg(windows)]
    {
        use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing(),
        );
        let active = system
            .processes()
            .values()
            .any(|p| p.name().to_string_lossy().eq_ignore_ascii_case("agy.exe"));
        check_usage(active)
    }
    #[cfg(not(windows))]
    check_usage(false)
}

// Drain both pipes even after the diagnostic prefix is full. Never forward
// raw output (which can include OAuth URLs or proxy credentials) to the UI.
fn drain(mut pipe: impl Read + Send + 'static) -> std::sync::mpsc::Receiver<String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = pipe.by_ref().take(4096).read_to_end(&mut bytes);
        let _ = std::io::copy(&mut pipe, &mut std::io::sink());
        let _ = tx.send(String::from_utf8_lossy(&bytes).to_ascii_lowercase());
    });
    rx
}

fn classify(success: bool, output: &str, failure: &'static str) -> Result<()> {
    if success {
        return Ok(());
    }
    if output.contains("timed out") || output.contains("timeout") {
        return Err(TIMEOUT);
    }
    if output.contains("access is denied") || output.contains("being used by another process") {
        return Err(IN_USE);
    }
    Err(failure)
}

fn run(mut cmd: Command, action: Action, timeout: Duration) -> Result<()> {
    let failure = if action == Action::Login {
        "AGY_LOGIN_FAILED"
    } else {
        FAILED
    };
    if let Some(settings) = proxy_config::read_proxy_settings_for_general_requests() {
        configure_proxy(
            &mut cmd,
            &proxy_config::get_proxy_url(&settings).map_err(|_| FAILED)?,
        );
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if action != Action::Login {
        check_idle()?;
    }
    egress_restriction::ensure_allowed().map_err(|_| RESTRICTED)?;
    let mut child = process_cmd::spawn_tree(&mut cmd).map_err(|_| failure)?;
    let out = drain(child.stdout.take().ok_or(failure)?);
    let err = drain(child.stderr.take().ok_or(failure)?);
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|_| failure)? {
            drop(child);
            let output = format!(
                "{}\n{}",
                out.recv_timeout(Duration::from_secs(1)).unwrap_or_default(),
                err.recv_timeout(Duration::from_secs(1)).unwrap_or_default()
            );
            if action == Action::Update
                && (output.contains("unknown subcommand") || output.contains("usage of agy"))
            {
                return Err(FAILED);
            }
            return classify(status.success(), &output, failure);
        }
        if start.elapsed() >= timeout || !egress_restriction::is_allowed() {
            let _ = child.kill_and_wait();
            return Err(if start.elapsed() >= timeout {
                TIMEOUT
            } else {
                RESTRICTED
            });
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

fn network_error(error: reqwest::Error) -> &'static str {
    if error.is_timeout() {
        TIMEOUT
    } else {
        FAILED
    }
}

async fn download(url: &'static str) -> Result<Vec<u8>> {
    let client = proxy_config::build_client_with_proxy(
        crate::local_http::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(45)),
    )
    .map_err(|_| FAILED)?;
    egress_restriction::ensure_allowed().map_err(|_| RESTRICTED)?;
    let mut response = client.get(url).send().await.map_err(network_error)?;
    if response.status() != reqwest::StatusCode::OK
        || response.content_length().is_some_and(|n| n > LIMIT as u64)
    {
        return Err(FAILED);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if chunk.len() > LIMIT - bytes.len() {
            return Err(FAILED);
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err(FAILED);
    }
    Ok(bytes)
}

fn install(name: &str, bytes: Vec<u8>) -> Result<()> {
    let dir = tempfile::Builder::new()
        .prefix("agenteam-agy-")
        .tempdir()
        .map_err(|_| FAILED)?;
    let script = dir.path().join(name);
    std::fs::write(&script, bytes).map_err(|_| FAILED)?;
    #[cfg(windows)]
    let mut cmd = {
        let root = std::env::var_os("SystemRoot").ok_or(FAILED)?;
        let mut cmd = process_cmd::new(
            std::path::Path::new(&root).join("System32/WindowsPowerShell/v1.0/powershell.exe"),
        );
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ]);
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = process_cmd::new("/bin/bash");
    cmd.arg(script).current_dir(dir.path());
    run(cmd, Action::Install, Duration::from_secs(180))?;
    resolve().ok_or(FAILED)?;
    Ok(())
}

fn needs_installer(action: Action, result: Result<()>) -> Result<bool> {
    match (action, result) {
        (Action::Install, Ok(())) | (Action::Update, Err(FAILED)) => Ok(true),
        (_, Ok(())) => Ok(false),
        (_, Err(e)) => Err(e),
    }
}

async fn perform(action: Action) -> Result<()> {
    egress_restriction::admit_async(Duration::from_secs(8))
        .await
        .map_err(|_| RESTRICTED)?;
    let direct = tauri::async_runtime::spawn_blocking(move || {
        if action == Action::Install {
            return check_idle();
        }
        let mut cmd = process_cmd::new(resolve().ok_or(FAILED)?);
        cmd.arg(if action == Action::Login {
            "login"
        } else {
            "update"
        });
        run(cmd, action, Duration::from_secs(180))
    })
    .await
    .map_err(|_| FAILED)?;
    if needs_installer(action, direct)? {
        let (url, name) = installer(cfg!(windows));
        let bytes = download(url).await?;
        tauri::async_runtime::spawn_blocking(move || install(name, bytes))
            .await
            .map_err(|_| FAILED)??;
    }
    tauri::async_runtime::spawn_blocking(crate::commands::invalidate_runtime_detection)
        .await
        .map_err(|_| FAILED)?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn cmd_antigravity_cli_action(action: Action) -> Result<()> {
    if !crate::runtime_distribution_policy::policy().allows_external("antigravity") {
        return Err(RESTRICTED);
    }
    let guard = ACTION.try_lock().map_err(|_| BUSY)?;
    tauri::async_runtime::spawn(async move {
        let _guard = guard;
        perform(action).await
    })
    .await
    .map_err(|_| FAILED)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pinned_scripts_and_paths() {
        assert_eq!(
            installer(true),
            ("https://antigravity.google/cli/install.ps1", "install.ps1")
        );
        assert_eq!(
            installer(false),
            ("https://antigravity.google/cli/install.sh", "install.sh")
        );
        assert_eq!(
            defaults(Some("local".into()), Some("home".into())),
            [
                "local/agy/bin/agy.exe",
                "home/.local/bin/agy",
                "home/.agy/bin/agy"
            ]
            .map(PathBuf::from)
        );
    }

    #[test]
    fn fallback_only_for_failed_updates() {
        assert_eq!(needs_installer(Action::Update, Ok(())), Ok(false));
        assert_eq!(
            needs_installer(
                Action::Update,
                classify(false, "unknown subcommand update", FAILED)
            ),
            Ok(true)
        );
        assert_eq!(
            needs_installer(Action::Update, classify(false, "timed out", FAILED)),
            Err(TIMEOUT)
        );
        assert_eq!(
            needs_installer(Action::Update, check_usage(true)),
            Err(IN_USE)
        );
        assert_eq!(needs_installer(Action::Login, Err(FAILED)), Err(FAILED));
        assert_eq!(
            needs_installer(Action::Install, check_usage(true)),
            Err(IN_USE)
        );
    }

    #[test]
    fn proxy_environment_is_scoped_to_command() {
        let mut cmd = process_cmd::new("agy");
        configure_proxy(&mut cmd, "http://localhost:7890");
        let env: std::collections::HashMap<_, _> = cmd
            .get_envs()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().to_ascii_lowercase(),
                    v.unwrap().to_string_lossy().into_owned(),
                )
            })
            .collect();
        for key in ["http_proxy", "https_proxy", "all_proxy"] {
            assert_eq!(env[key], "http://localhost:7890");
        }
        assert!(env["no_proxy"].contains("localhost"));
    }

    #[test]
    fn rejects_concurrent_actions() {
        let _held = ACTION.try_lock().unwrap();
        assert_eq!(ACTION.try_lock().map(|_| ()).map_err(|_| BUSY), Err(BUSY));
    }
}
