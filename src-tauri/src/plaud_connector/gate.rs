use super::http::{Request, Response};
use super::*;
use crate::workspace_files::path_safety::read_app_data_file_no_follow;
use serde_json::Value;

pub(super) fn flags(file: &Mutex<StateFile>) -> PlaudResult<(bool, bool)> {
    let bad = || err(PlaudErrorCode::StateCorrupt, "invalid Plaud sync policy");
    let file = file.lock().unwrap();
    let root = file.path().parent().ok_or_else(bad)?;
    let load = |path: &str, default: Value| {
        if std::fs::symlink_metadata(root.join(path))
            .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return Ok(default);
        }
        let (_, bytes) =
            read_app_data_file_no_follow(root, path, 8 * 1024 * 1024).map_err(|_| bad())?;
        serde_json::from_slice(bytes.strip_prefix(&[239, 187, 191]).unwrap_or(&bytes))
            .map_err(|_| bad())
    };
    let config = load("config.json", serde_json::json!({}))?;
    let config = config.as_object().ok_or_else(bad)?;
    let contains_plaud = |key: &str| -> PlaudResult<bool> {
        let mut found = false;
        if let Some(ids) = config.get(key) {
            for id in ids.as_array().ok_or_else(bad)? {
                found |= id.as_str().ok_or_else(bad)? == "plaud";
            }
        }
        Ok(found)
    };
    let disabled = contains_plaud("disabledOfficialPlugins")?;
    let opted_in = contains_plaud("enabledOfficialPlugins")?;
    let state = load("plaud_connector.json", serde_json::json!({}))?;
    let connected = state
        .as_object()
        .ok_or_else(bad)?
        .get("region")
        .and_then(Value::as_str)
        .is_some_and(|region| !region.is_empty());
    let enabled = !disabled && (opted_in || connected);
    let mut paused = false;
    for feed in load("knowledge/feeds.json", serde_json::json!([]))?
        .as_array()
        .ok_or_else(bad)?
    {
        let id = feed["id"].as_str().ok_or_else(bad)?;
        let on = feed["enabled"].as_bool().ok_or_else(bad)?;
        paused |= id == "plaud" && !on;
    }
    Ok((enabled, paused))
}

// Pausing the memory feed stops imports, but still allows sign-in and reauthorization.
pub(super) fn check_sign_in(file: &Mutex<StateFile>) -> PlaudResult<()> {
    if !flags(file)?.0 {
        return Err(err(
            PlaudErrorCode::PluginDisabled,
            "the Plaud plugin is disabled",
        ));
    }
    Ok(())
}

// Re-check at each request, including the token exchange after the browser redirect.
pub(super) struct SignInTransport<'a>(pub &'a dyn PlaudHttp, pub &'a Mutex<StateFile>);
impl PlaudHttp for SignInTransport<'_> {
    fn send(&self, request: Request) -> PlaudResult<Response> {
        check_sign_in(self.1)?;
        self.0.send(request)
    }
}

pub(super) fn check(file: &Mutex<StateFile>) -> PlaudResult<()> {
    match flags(file)? {
        (false, _) => Err(err(
            PlaudErrorCode::PluginDisabled,
            "the Plaud plugin is disabled",
        )),
        (_, true) => Err(err(
            PlaudErrorCode::FeedPaused,
            "the Plaud memory feed is paused",
        )),
        _ => Ok(()),
    }
}

pub(super) struct Transport<'a>(pub &'a dyn PlaudHttp, pub &'a Mutex<StateFile>);
impl PlaudHttp for Transport<'_> {
    fn before_write(&self) -> PlaudResult<()> {
        check(self.1)
    }
    fn send(&self, request: Request) -> PlaudResult<Response> {
        check(self.1)?;
        self.0.send(request)
    }
}
