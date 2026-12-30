//! Organization LLM catalog (`GET /v1/me/llm-catalog`) → local provider projection.
//!
//! The Hub grants an organization's models through the signed-in account. Rust
//! owns both the account and this projection: it fetches the catalog, then
//! writes one read-only synthetic provider file per organization into
//! `~/.agenteam/providers/`, which the Renderer and the Node Sidecar already
//! treat as ordinary custom providers. The provider id is fixed by the ISS-008
//! contract (`org:<slug>`) and the local base URL points at the Rust loopback
//! proxy (`/api/hub/llm/<slug>`), so no Hub bearer ever reaches a child process.
//!
//! Projection files are marked with `managedBy: "hub-org-llm"`; only files with
//! that marker are ever removed here, which keeps user-authored providers intact.
//!
//! Windows cannot name a file `org:<slug>.json` (`:` is an alternate-data-stream
//! separator), so files use `org-llm__<slug>.json` while the JSON `id` inside
//! stays `org:<slug>` — provider loading keys on the content, not the file name.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::types::HubAccountStatus;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use tokio::sync::{watch, Notify};

use super::org_icon;
use super::types::{AccountState, HubAccountError};

/// Provider ids for organization models are `org:<slug>` (contract §4).
pub const ORG_PROVIDER_PREFIX: &str = "org:";
const PROVIDER_FILE_PREFIX: &str = "org-llm__";
const PROVIDER_FILE_MARKER: &str = "hub-org-llm";
const CATALOG_PATH: &str = "/v1/me/llm-catalog";
const SYNC_MIN_INTERVAL: Duration = Duration::from_secs(60);
static FOREGROUND: AtomicBool = AtomicBool::new(true);
static WINDOW_CHANGED: Notify = Notify::const_new();

// ------------------------------------------------------------- Hub wire types

#[derive(Debug, Clone, Default, Deserialize)]
struct WireCatalog {
    orgs: Vec<WireOrg>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct WireOrg {
    #[serde(default)]
    team_id: String,
    #[serde(deserialize_with = "read_slug")]
    slug: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    joined_at: String,
    #[serde(default)]
    icon_mode: Option<String>,
    #[serde(default)]
    icon_preset: Option<String>,
    #[serde(default)]
    icon_sha256: Option<String>,
    #[serde(default)]
    icon_content_type: Option<String>,
    #[serde(default)]
    quota: WireQuota,
    models: Vec<WireModel>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
struct QuotaBucket {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    period: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    used_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cap_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remaining_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    used_pct: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exhausted: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all(serialize = "camelCase"))]
struct MemberPoints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    points_per_cny: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    resets_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    member_daily_used_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    member_daily_cap_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    member_daily_remaining_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    member_monthly_used_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    member_monthly_cap_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    member_monthly_remaining_points: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    buckets: Vec<QuotaBucket>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct WireQuota {
    #[serde(default)]
    currency: String,
    #[serde(default)]
    day: String,
    #[serde(default)]
    member_daily_used_pct: f64,
    #[serde(flatten)]
    points: MemberPoints,
    #[serde(default)]
    exhausted: bool,
    #[serde(default)]
    exhausted_scope: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct WireModel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quota_group_key: Option<String>,
    #[serde(deserialize_with = "read_model_id")]
    model_id: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    vendor: String,
    #[serde(default)]
    context_window: Option<i64>,
    #[serde(default)]
    max_output_tokens: Option<i64>,
    #[serde(default)]
    supports_vision: bool,
    #[serde(default)]
    supports_thinking: Option<bool>,
    #[serde(default)]
    hide_reasoning_effort: bool,
    #[serde(default)]
    supported_reasoning_efforts: Option<Vec<String>>,
    #[serde(default)]
    default_reasoning_effort: Option<String>,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    sort_order: i32,
}

// ------------------------------------------------------------- provider files

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct ProviderReasoningEffortOption {
    reasoning_effort: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderModel {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    quota_group_key: Option<String>,
    model: String,
    model_name: String,
    model_series: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_length: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_output_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_modalities: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supports_thinking: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hide_reasoning_effort: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supported_reasoning_efforts: Option<Vec<ProviderReasoningEffortOption>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    default_reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_modalities: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderConfig {
    base_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderQuota {
    day: String,
    currency: String,
    member_daily_used_pct: f64,
    #[serde(flatten)]
    points: MemberPoints,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    observed_at: Option<i64>,
    exhausted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    exhausted_scope: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProviderFile {
    id: String,
    name: String,
    vendor: String,
    cloud_provider: String,
    #[serde(rename = "type")]
    provider_type: &'static str,
    primary_model: String,
    is_builtin: bool,
    config: ProviderConfig,
    auth_type: &'static str,
    api_protocol: &'static str,
    models: Vec<ProviderModel>,
    managed_by: &'static str,
    org_slug: String,
    team_id: String,
    joined_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_preset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_content_type: Option<String>,
    org_quota: ProviderQuota,
}

fn vendor_display(vendor: &str) -> String {
    match vendor.trim().to_ascii_lowercase().as_str() {
        "deepseek" => "DeepSeek".to_string(),
        "qwen" | "bailian" | "dashscope" => "Qwen".to_string(),
        "" => "组织模型".to_string(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_ascii_uppercase(), chars.as_str()),
                None => "组织模型".to_string(),
            }
        }
    }
}

/// Slugs become path segments on both the loopback proxy and the Hub. Anything
/// outside this set is rejected rather than escaped — Hub slugs are lowercase
/// ASCII words.
fn slug_is_safe(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn read_slug<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let slug = String::deserialize(de)?;
    if !slug_is_safe(&slug) {
        return Err(serde::de::Error::custom("invalid organization slug"));
    }
    Ok(slug)
}

fn read_model_id<'de, D: serde::Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let id = String::deserialize(de)?;
    if id.trim().is_empty() {
        return Err(serde::de::Error::custom("empty model id"));
    }
    Ok(id)
}

fn provider_file_name(slug: &str) -> String {
    format!("{}{}.json", PROVIDER_FILE_PREFIX, slug)
}

fn provider_file_for(org: &WireOrg, mgmt_port: u16) -> Option<(String, ProviderFile)> {
    let slug = org.slug.trim();
    if !slug_is_safe(slug) {
        crate::ulog_warn!("[hub-llm] skipping organization with unsafe slug");
        return None;
    }
    let mut wire_models: Vec<&WireModel> = org
        .models
        .iter()
        .filter(|model| !model.model_id.trim().is_empty())
        .collect();
    wire_models.sort_by_key(|model| model.sort_order);
    if wire_models.is_empty() {
        return None;
    }
    let models: Vec<ProviderModel> = wire_models
        .iter()
        .map(|model| {
            let mut input_modalities = vec!["text".to_string()];
            if model.supports_vision {
                input_modalities.push("image".to_string());
            }
            let (hide_reasoning_effort, supported_reasoning_efforts, default_reasoning_effort) =
                if model.hide_reasoning_effort {
                    // Strip all selectable tiers and default tier so the UI never
                    // exposes or falls back to default effort levels.
                    (Some(true), Some(Vec::new()), None)
                } else {
                    let supported = model.supported_reasoning_efforts.as_ref().map(|levels| {
                        let mut seen = HashSet::new();
                        levels
                            .iter()
                            .filter_map(|level| {
                                let trimmed = level.trim();
                                if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                                    None
                                } else {
                                    Some(ProviderReasoningEffortOption {
                                        reasoning_effort: trimmed.to_string(),
                                    })
                                }
                            })
                            .collect::<Vec<_>>()
                    });
                    let raw_default_effort = model
                        .default_reasoning_effort
                        .as_deref()
                        .map(str::trim)
                        .filter(|value| !value.is_empty())
                        .map(str::to_string);
                    let default_effort = match (&supported, raw_default_effort) {
                        (Some(list), Some(def)) if !list.is_empty() => {
                            if list.iter().any(|opt| opt.reasoning_effort == def) {
                                Some(def)
                            } else {
                                list.first().map(|opt| opt.reasoning_effort.clone())
                            }
                        }
                        (Some(list), _) if list.is_empty() => None,
                        (_, other) => other,
                    };
                    (None, supported, default_effort)
                };
            ProviderModel {
                quota_group_key: model.quota_group_key.clone(),
                model: model.model_id.trim().to_string(),
                model_name: {
                    let display = model.display_name.trim();
                    if display.is_empty() {
                        model.model_id.trim().to_string()
                    } else {
                        display.to_string()
                    }
                },
                model_series: model.vendor.trim().to_ascii_lowercase(),
                context_length: model.context_window.filter(|value| *value > 0),
                max_output_tokens: model.max_output_tokens.filter(|value| *value > 0),
                input_modalities: Some(input_modalities),
                supports_thinking: model.supports_thinking,
                hide_reasoning_effort,
                supported_reasoning_efforts,
                default_reasoning_effort,
                output_modalities: Some(vec!["text".to_string()]),
            }
        })
        .collect();
    let primary_model = wire_models
        .iter()
        .find(|model| model.is_default)
        .map(|model| model.model_id.trim().to_string())
        .unwrap_or_else(|| models[0].model.clone());
    let vendor = wire_models
        .iter()
        .find(|model| model.is_default)
        .or_else(|| wire_models.first())
        .map(|model| model.vendor.clone())
        .unwrap_or_default();
    let name = {
        let trimmed = org.name.trim();
        if trimmed.is_empty() {
            slug.to_string()
        } else {
            trimmed.to_string()
        }
    };
    let base_url = format!("http://127.0.0.1:{mgmt_port}/api/hub/llm/{slug}");
    Some((
        provider_file_name(slug),
        ProviderFile {
            id: format!("{}{}", ORG_PROVIDER_PREFIX, slug),
            name,
            vendor: vendor_display(&vendor),
            cloud_provider: "组织".to_string(),
            provider_type: "api",
            primary_model,
            is_builtin: false,
            config: ProviderConfig { base_url },
            auth_type: "api_key",
            api_protocol: "anthropic",
            models,
            managed_by: PROVIDER_FILE_MARKER,
            org_slug: slug.to_string(),
            team_id: org.team_id.clone(),
            joined_at: org.joined_at.clone(),
            icon_mode: org_icon::normalize_icon_mode(org.icon_mode.as_deref()),
            icon_preset: org_icon::normalize_icon_preset(org.icon_preset.as_deref()),
            icon_sha256: org_icon::normalize_icon_sha256(org.icon_sha256.as_deref()),
            icon_content_type: org_icon::normalize_icon_content_type(
                org.icon_content_type.as_deref(),
            ),
            org_quota: ProviderQuota {
                day: org.quota.day.clone(),
                currency: {
                    let currency = org.quota.currency.trim();
                    if currency.is_empty() {
                        "CNY".to_string()
                    } else {
                        currency.to_string()
                    }
                },
                member_daily_used_pct: org.quota.member_daily_used_pct,
                points: org.quota.points.clone(),
                observed_at: org
                    .quota
                    .points
                    .points_per_cny
                    .map(|_| chrono::Utc::now().timestamp_millis()),
                exhausted: org.quota.exhausted,
                exhausted_scope: org.quota.exhausted_scope.clone(),
            },
        },
    ))
}

fn providers_dir() -> Option<PathBuf> {
    crate::app_dirs::agenteam_data_dir().map(|dir| dir.join("providers"))
}

fn write_atomic(dir: &Path, file_name: &str, file: &ProviderFile) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{file_name}.{}.tmp", std::process::id()));
    let bytes = serde_json::to_vec_pretty(file).map_err(std::io::Error::other)?;
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, dir.join(file_name))?;
    crate::durable_fs::sync_directory(dir)
}

/// Remove projection files we wrote earlier that are no longer in the catalog.
/// Files without our marker are never touched.
fn remove_stale_projections(dir: &Path, keep: &HashSet<String>) -> std::io::Result<bool> {
    let entries = match fs::read_dir(dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        other => other?,
    };
    let mut changed = false;
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json")
            || !entry.file_type()?.is_file()
        {
            continue;
        }
        let bytes = fs::read(&path)?;
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            continue;
        };
        if value["managedBy"] == PROVIDER_FILE_MARKER
            && value["id"].as_str().is_some_and(|id| !keep.contains(id))
        {
            fs::remove_file(path)?;
            changed = true;
        }
    }
    Ok(changed)
}

// observedAt timestamps the last changed points snapshot, not every poll.
fn matches_projection(path: &Path, file: &ProviderFile) -> std::io::Result<bool> {
    let bytes = match fs::read(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        other => other?,
    };
    let Ok(mut old) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return Ok(false);
    };
    let new = serde_json::to_value(file)?;
    if let Some(at) = old.pointer_mut("/orgQuota/observedAt") {
        if at.is_i64() && file.org_quota.observed_at.is_some() {
            *at = new["orgQuota"]["observedAt"].clone();
        }
    }
    Ok(old == new)
}

fn apply_projections(dir: &Path, orgs: &[WireOrg], port: u16) -> std::io::Result<bool> {
    if port == 0 {
        return Err(std::io::Error::other("management port unavailable"));
    }
    let mut keep = HashSet::new();
    let mut changed = false;
    for org in orgs {
        let Some((name, file)) = provider_file_for(org, port) else {
            continue;
        };
        keep.insert(file.id.clone());
        if !matches_projection(&dir.join(&name), &file)? {
            write_atomic(dir, &name, &file)?;
            changed = true;
        }
    }
    Ok(remove_stale_projections(dir, &keep)? || changed)
}

fn emit_providers_changed() {
    let Some(app) = crate::logger::get_app_handle() else {
        return;
    };
    use tauri::Emitter;
    if let Err(error) = app.emit("app:config-changed", ()) {
        crate::ulog_warn!("[hub-llm] failed to emit provider refresh: {}", error);
    }
}

// ---------------------------------------------------------------- sync driver

type Outcome = Result<(), HubAccountError>;
type Scheduler = Arc<Mutex<Schedule>>;
#[derive(Default)]
struct Schedule {
    flight: Option<watch::Receiver<Option<Outcome>>>,
    pending_recheck: bool,
    last: Option<Instant>,
    failures: usize,
    failure: Option<(Instant, Duration, HubAccountError)>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Trigger {
    Normal,
    Focus,
    Force,
}

// The account callback and the final disk commit serialize here. Never call
// the account manager under this lock (the callback may hold its locks).
static ACTIVE: Mutex<Option<(HubAccountStatus, Scheduler)>> = Mutex::new(None);

fn same_account(a: &HubAccountStatus, b: &HubAccountStatus) -> bool {
    a.generation == b.generation
        && a.base_url == b.base_url
        && a.user_id == b.user_id
        && a.state == b.state
}

fn stale() -> HubAccountError {
    HubAccountError::new("catalog_obsolete", "组织目录已过期")
}

async fn fetch_and_project(scheduler: Scheduler) -> Outcome {
    let manager = super::ready().await?;
    let status = manager.status().await;
    if status.state != AccountState::SignedIn || !is_active(&status, &scheduler) {
        return Err(stale());
    }
    fetch_then_project(
        manager.authorized(Method::GET, CATALOG_PATH, None),
        |catalog| project_catalog(&manager, scheduler, status, catalog),
    )
    .await
}

// Only an authoritative, successfully decoded response can reach the disk
// commit. In particular a transport error must never become an empty catalog.
async fn fetch_then_project<Fut>(
    request: impl std::future::Future<Output = Result<WireCatalog, HubAccountError>>,
    project: impl FnOnce(WireCatalog) -> Fut,
) -> Outcome
where
    Fut: std::future::Future<Output = Outcome>,
{
    let catalog = request.await.inspect_err(|error| {
        crate::ulog_info!("[hub-llm] catalogue sync failed code={}", error.code);
    })?;
    project(catalog).await
}

async fn project_catalog(
    manager: &super::HubAccountManager,
    scheduler: Scheduler,
    status: HubAccountStatus,
    catalog: WireCatalog,
) -> Outcome {
    let port = crate::management_api::get_management_port();
    let current = manager.status().await;
    if !same_account(&current, &status) {
        return Err(stale());
    }
    let orgs: Vec<_> = catalog
        .orgs
        .into_iter()
        .filter_map(|mut org| {
            let matched = current.teams.iter().find(|team| {
                team.slug == org.slug && (org.team_id.is_empty() || org.team_id == team.id)
            })?;
            if org.team_id.is_empty() {
                org.team_id = matched.id.clone();
            }
            if org.icon_mode.is_none() {
                org.icon_mode = matched.icon_mode.clone();
            }
            if org.icon_preset.is_none() {
                org.icon_preset = matched.icon_preset.clone();
            }
            if org.icon_sha256.is_none() {
                org.icon_sha256 = matched.icon_sha256.clone();
            }
            if org.icon_content_type.is_none() {
                org.icon_content_type = matched.icon_content_type.clone();
            }
            Some(org)
        })
        .collect();
    let changed = tauri::async_runtime::spawn_blocking(move || {
        let active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if !active.as_ref().is_some_and(|(latest, owner)| {
            Arc::ptr_eq(owner, &scheduler)
                && same_account(latest, &current)
                && latest.teams == current.teams
        }) || port != crate::management_api::get_management_port()
        {
            return Err(stale());
        }
        let dir = providers_dir().ok_or_else(projection_error)?;
        apply_projections(&dir, &orgs, port).map_err(|error| {
            crate::ulog_warn!("[hub-llm] projection failed: {}", error);
            projection_error()
        })
    })
    .await
    .map_err(|_| projection_error())??;
    if changed {
        emit_providers_changed();
    }
    Ok(())
}

fn projection_error() -> HubAccountError {
    HubAccountError::new("catalog_projection_failed", "组织目录保存失败")
}

fn is_active(status: &HubAccountStatus, scheduler: &Scheduler) -> bool {
    ACTIVE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .is_some_and(|(latest, owner)| {
            Arc::ptr_eq(owner, scheduler) && same_account(latest, status)
        })
}

async fn run_sync<F, Fut>(scheduler: Scheduler, trigger: Trigger, fetch: F) -> Outcome
where
    F: Fn() -> Fut + Send + 'static,
    Fut: std::future::Future<Output = Outcome> + Send,
{
    let mut rx = {
        let mut state = scheduler.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, delay, error)) = &state.failure {
            if at.elapsed() < *delay {
                return Err(error.clone());
            }
        }
        if let Some(rx) = state.flight.clone() {
            state.pending_recheck |= trigger == Trigger::Force;
            rx
        } else {
            let min = match trigger {
                Trigger::Normal => SYNC_MIN_INTERVAL,
                Trigger::Focus => Duration::from_secs(15),
                Trigger::Force => Duration::ZERO,
            };
            if state.failure.is_none() && state.last.is_some_and(|at| at.elapsed() < min) {
                return Ok(());
            }
            let (tx, rx) = watch::channel(None);
            state.flight = Some(rx.clone());
            let worker = scheduler.clone();
            // The worker survives cancellation of the IPC that started it.
            tauri::async_runtime::spawn(async move {
                for attempt in 0..2 {
                    let result = fetch().await;
                    let mut state = worker.lock().unwrap_or_else(|e| e.into_inner());
                    match &result {
                        Ok(()) => {
                            state.last = Some(Instant::now());
                            state.failures = 0;
                            state.failure = None;
                            if attempt == 0 && state.pending_recheck {
                                continue;
                            }
                        }
                        Err(error) => {
                            let seconds = [5, 15, 45, 120][state.failures.min(3)]
                                .max(error.retry_after_seconds.unwrap_or_default());
                            state.failures = state.failures.saturating_add(1);
                            state.failure =
                                Some((Instant::now(), Duration::from_secs(seconds), error.clone()));
                        }
                    }
                    state.pending_recheck = false;
                    state.flight = None;
                    let _ = tx.send(Some(result));
                    break;
                }
            });
            rx
        }
    };
    rx.changed().await.map_err(|_| projection_error())?;
    let result = rx.borrow().clone();
    result.ok_or_else(projection_error)?
}

async fn refresh(trigger: Trigger) -> Outcome {
    let status = super::ready().await?.status().await;
    if status.state != AccountState::SignedIn {
        return Ok(());
    }
    let scheduler = {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        let (latest, owner) = active.get_or_insert_with(|| (status.clone(), Scheduler::default()));
        if !same_account(latest, &status) {
            return Err(stale());
        }
        owner.clone()
    };
    run_sync(scheduler.clone(), trigger, move || {
        fetch_and_project(scheduler.clone())
    })
    .await
}

pub async fn sync(force: bool) -> Outcome {
    refresh(if force {
        Trigger::Force
    } else {
        Trigger::Normal
    })
    .await
}

pub(crate) fn spawn_refresh(trigger: Trigger) {
    if crate::qa_sandbox::is_qa_sandbox() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(error) = refresh(trigger).await {
            crate::ulog_info!("[hub-llm] background sync failed code={}", error.code);
        }
    });
}
pub fn spawn_sync() {
    spawn_refresh(Trigger::Normal);
}

fn prune(keep: &HashSet<String>) -> bool {
    let Some(dir) = providers_dir() else {
        return false;
    };
    remove_stale_projections(&dir, keep).unwrap_or_else(|error| {
        crate::ulog_warn!("[hub-llm] pruning failed: {}", error);
        false
    })
}

pub(super) fn retain_memberships(status: &HubAccountStatus) {
    let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    if active
        .as_ref()
        .is_some_and(|(old, _)| old.generation > status.generation)
    {
        return;
    }
    let switched = active
        .as_ref()
        .is_some_and(|(old, _)| !same_account(old, status));
    if switched || active.is_none() {
        *active = Some((status.clone(), Scheduler::default()));
    } else if let Some((old, _)) = active.as_mut() {
        *old = status.clone();
    }
    let keep = status
        .teams
        .iter()
        .filter(|_| !switched && status.state == AccountState::SignedIn)
        .map(|team| format!("{ORG_PROVIDER_PREFIX}{}", team.slug))
        .collect();
    let changed = prune(&keep);
    drop(active);
    if changed {
        emit_providers_changed();
    }
}

pub fn clear_projections() {
    let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    *active = None;
    let changed = prune(&HashSet::new());
    drop(active);
    if changed {
        emit_providers_changed();
    }
}

pub fn set_foreground(foreground: bool) {
    if FOREGROUND.swap(foreground, Ordering::Relaxed) != foreground {
        WINDOW_CHANGED.notify_one();
        if foreground {
            spawn_refresh(Trigger::Focus);
        }
    }
}

fn jitter(base: u64, spread: u64) -> Duration {
    Duration::from_secs(base + (uuid::Uuid::new_v4().as_u128() % u128::from(spread + 1)) as u64)
}

pub fn start_background_sync() {
    tauri::async_runtime::spawn(async {
        tokio::time::sleep(jitter(3, 5)).await;
        loop {
            if let Ok(manager) = super::ready().await {
                manager.pre_refresh().await;
            }
            if let Err(error) = sync(false).await {
                crate::ulog_info!("[hub-llm] periodic sync failed code={}", error.code);
            }
            loop {
                let delay = if FOREGROUND.load(Ordering::Relaxed) {
                    jitter(60, 60)
                } else {
                    jitter(285, 30)
                };
                tokio::select! {
                    _=tokio::time::sleep(delay)=>break,
                    _=WINDOW_CHANGED.notified()=>{}
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_projection_noop() {
        let d = tempfile::tempdir().unwrap();
        let orgs = [org("abc", vec![model("m", "deepseek", true, 0)])];
        assert!(apply_projections(d.path(), &orgs, 1).unwrap());
        assert!(!apply_projections(d.path(), &orgs, 1).unwrap());
        assert!(apply_projections(d.path(), &orgs, 2).unwrap());
        fs::remove_file(d.path().join(provider_file_name("abc"))).unwrap();
        assert!(apply_projections(d.path(), &orgs, 2).unwrap());
        assert!(apply_projections(d.path(), &[], 2).unwrap());
        assert!(!apply_projections(d.path(), &[], 2).unwrap());
    }
    #[test]
    fn catalog_projection_errors() {
        let d = tempfile::tempdir().unwrap();
        assert!(apply_projections(d.path(), &[], 0).is_err());
    }
    #[test]
    fn catalog_write_errors() {
        let d = tempfile::tempdir().unwrap();
        fs::create_dir(d.path().join(provider_file_name("abc"))).unwrap();
        assert!(apply_projections(
            d.path(),
            &[org("abc", vec![model("m", "deepseek", true, 0)])],
            1
        )
        .is_err());
    }
    #[tokio::test]
    async fn catalog_concurrent() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for force in [false, true] {
            let scheduler = Scheduler::default();
            let count = Arc::new(AtomicUsize::new(0));
            let calls = count.clone();
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let app = axum::Router::new().route(
                CATALOG_PATH,
                axum::routing::get(move || {
                    let count = calls.clone();
                    async move {
                        count.fetch_add(1, Ordering::Relaxed);
                        tokio::time::sleep(Duration::from_millis(20)).await;
                        r#"{"orgs":[]}"#
                    }
                }),
            );
            let server = tauri::async_runtime::spawn(async move {
                axum::serve(listener, app).await.unwrap();
            });
            let fetch = move || async move {
                crate::local_http::json_client(Duration::from_secs(5))
                    .get(format!("http://{addr}{CATALOG_PATH}"))
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap();
                Ok(())
            };
            futures::future::try_join_all((0..20).map(|_| {
                run_sync(
                    scheduler.clone(),
                    if force {
                        Trigger::Force
                    } else {
                        Trigger::Normal
                    },
                    fetch,
                )
            }))
            .await
            .unwrap();
            server.abort();
            assert_eq!(count.load(Ordering::Relaxed), if force { 2 } else { 1 });
        }
    }
    #[tokio::test]
    async fn catalog_fetch_errors_preserve_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(provider_file_name("abc"));
        let orgs = [org("abc", vec![model("m", "deepseek", true, 0)])];
        apply_projections(dir.path(), &orgs, 1).unwrap();
        let initial = fs::read(&path).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}{CATALOG_PATH}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            CATALOG_PATH,
            axum::routing::get(|| async {
                (
                    axum::http::StatusCode::SERVICE_UNAVAILABLE,
                    r#"{"orgs":[]}"#,
                )
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let root = dir.path();
        let mut server = Some(server);
        for offline in [false, true] {
            let request = async {
                let result = crate::local_http::json_client(Duration::from_secs(5))
                    .get(&url)
                    .send()
                    .await
                    .and_then(reqwest::Response::error_for_status);
                let response = result.map_err(|error| {
                    if offline {
                        assert!(error.is_connect());
                    } else {
                        assert_eq!(
                            error.status(),
                            Some(reqwest::StatusCode::SERVICE_UNAVAILABLE)
                        );
                    }
                    HubAccountError::new("network", "catalog unavailable")
                })?;
                response
                    .json::<WireCatalog>()
                    .await
                    .map_err(|_| HubAccountError::new("invalid_response", "catalog invalid"))
            };
            let result = fetch_then_project(request, |catalog| async move {
                apply_projections(root, &catalog.orgs, 1).unwrap();
                Ok(())
            })
            .await;
            assert_eq!(result.unwrap_err().code, "network");
            assert_eq!(fs::read(&path).unwrap(), initial);
            if let Some(task) = server.take() {
                task.abort();
                let _ = task.await;
            }
        }
    }

    #[tokio::test]
    async fn catalog_proxy_denials_bypass_recent_success() {
        use axum::http::StatusCode;
        use std::sync::atomic::AtomicUsize;
        let scheduler = Scheduler::default();
        let calls = Arc::new(AtomicUsize::new(0));
        let count = calls.clone();
        let fetch = move || {
            count.fetch_add(1, Ordering::Relaxed);
            async { Ok(()) }
        };
        run_sync(scheduler.clone(), Trigger::Normal, fetch.clone())
            .await
            .unwrap();
        for (body, expected) in [
            (r#"{"error":{"code":"device_pop_invalid"}}"#, 1),
            (
                r#"{"error":{"code":"forbidden","message":"permission denied"}}"#,
                1,
            ),
            (r#"{"error":{"code":"model_not_allowed"}}"#, 2),
            (
                r#"{"error":{"code":"forbidden","message":"You are not a member of this organization"}}"#,
                3,
            ),
        ] {
            let upstream = axum::http::Response::builder()
                .status(StatusCode::FORBIDDEN)
                .body(body)
                .unwrap();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let response =
                crate::hub_llm_proxy::upstream_response(upstream.into(), move |trigger| {
                    tx.send(trigger).unwrap()
                })
                .await;
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            assert_eq!(
                axum::body::to_bytes(response.into_body(), 4096)
                    .await
                    .unwrap(),
                body
            );
            while let Ok(trigger) = rx.try_recv() {
                run_sync(scheduler.clone(), trigger, fetch.clone())
                    .await
                    .unwrap();
            }
            assert_eq!(calls.load(Ordering::Relaxed), expected, "{body}");
        }
    }

    #[tokio::test]
    async fn catalog_priority_and_backoff() {
        let scheduler = Scheduler::default();
        run_sync(scheduler.clone(), Trigger::Normal, || async { Ok(()) })
            .await
            .unwrap();
        let before = scheduler.lock().unwrap().last;
        run_sync(scheduler.clone(), Trigger::Normal, || async {
            Err(stale())
        })
        .await
        .unwrap();
        let error = run_sync(scheduler.clone(), Trigger::Force, || async {
            let mut error = projection_error();
            error.retry_after_seconds = Some(90);
            Err(error)
        })
        .await
        .unwrap_err();
        assert_eq!(error.code, "catalog_projection_failed");
        assert_eq!(
            run_sync(scheduler.clone(), Trigger::Force, || async { Ok(()) }).await,
            Err(error)
        );
        let state = scheduler.lock().unwrap();
        assert_eq!(state.last, before);
        assert_eq!(state.failure.as_ref().unwrap().1, Duration::from_secs(90));
    }

    #[test]
    fn catalog_points_ignore_only_observation_time() {
        let d = tempfile::tempdir().unwrap();
        let mut orgs = [org("abc", vec![model("m", "deepseek", true, 0)])];
        orgs[0].quota.points.points_per_cny = Some(100);
        assert!(apply_projections(d.path(), &orgs, 1).unwrap());
        let path = d.path().join(provider_file_name("abc"));
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        value["orgQuota"]["observedAt"] = 1.into();
        let bytes = serde_json::to_vec(&value).unwrap();
        fs::write(&path, &bytes).unwrap();
        assert!(!apply_projections(d.path(), &orgs, 1).unwrap());
        assert_eq!(fs::read(path).unwrap(), bytes);
        orgs[0].quota.points.points_per_cny = Some(101);
        assert!(apply_projections(d.path(), &orgs, 1).unwrap());
        orgs[0].models[0].hide_reasoning_effort = true;
        assert!(apply_projections(d.path(), &orgs, 1).unwrap());
    }

    fn org(slug: &str, models: Vec<WireModel>) -> WireOrg {
        WireOrg {
            team_id: "team-1".into(),
            slug: slug.into(),
            name: "EENT 麻醉科".into(),
            joined_at: "2026-12-06T10:00:00Z".into(),
            icon_mode: None,
            icon_preset: None,
            icon_sha256: None,
            icon_content_type: None,
            quota: WireQuota {
                currency: "CNY".into(),
                day: "2026-12-08".into(),
                member_daily_used_pct: 12.5,
                points: MemberPoints::default(),
                exhausted: false,
                exhausted_scope: None,
            },
            models,
        }
    }

    fn model(id: &str, vendor: &str, is_default: bool, sort: i32) -> WireModel {
        WireModel {
            quota_group_key: None,
            model_id: id.into(),
            display_name: "DeepSeek Chat".into(),
            vendor: vendor.into(),
            context_window: Some(131_072),
            max_output_tokens: Some(8_192),
            supports_vision: false,
            supports_thinking: Some(false),
            hide_reasoning_effort: false,
            supported_reasoning_efforts: None,
            default_reasoning_effort: None,
            is_default,
            sort_order: sort,
        }
    }

    #[test]
    fn projects_member_points_without_team_usage() {
        let mut team = org("demo", vec![model("a", "deepseek", true, 0)]);
        for quota in [
            serde_json::json!({"team_daily_used_pct":45}),
            serde_json::json!({
                "points_per_cny":100,"member_daily_cap_points":500,"member_monthly_remaining_points":30,
                "buckets":[{"group_key":"k","period":"month","used_pct":85.33,"remaining_points":12}]
            }),
        ] {
            team.quota = serde_json::from_value(quota.clone()).unwrap();
            team.models[0] =
                serde_json::from_value(serde_json::json!({"model_id":"a","quota_group_key":"k"}))
                    .unwrap();
            let (_, file) = provider_file_for(&team, 43123).unwrap();
            let value = serde_json::to_value(file).unwrap();
            let q = &value["orgQuota"];
            assert!(q.get("teamDailyUsedPct").is_none());
            assert_eq!(value["models"][0]["quotaGroupKey"], "k");
            if quota.get("points_per_cny").is_some() {
                assert_eq!(q["pointsPerCny"], 100);
                assert_eq!(q["memberMonthlyRemainingPoints"], 30);
                assert_eq!(q["buckets"][0]["usedPct"], 85.33);
                assert_eq!(q["buckets"][0]["groupKey"], "k");
            } else {
                assert!(q.get("pointsPerCny").is_none() && q.get("buckets").is_none());
            }
        }
    }

    #[test]
    fn projects_contract_provider_id_and_base_url() {
        let (file_name, file) = provider_file_for(
            &org("eentmzk", vec![model("deepseek-chat", "deepseek", true, 0)]),
            43123,
        )
        .expect("projection");
        assert_eq!(file_name, "org-llm__eentmzk.json");
        assert_eq!(file.id, "org:eentmzk");
        assert_eq!(file.name, "EENT 麻醉科");
        assert_eq!(file.vendor, "DeepSeek");
        assert_eq!(
            file.config.base_url,
            "http://127.0.0.1:43123/api/hub/llm/eentmzk"
        );
        assert_eq!(file.primary_model, "deepseek-chat");
        assert_eq!(file.auth_type, "api_key");
        assert_eq!(file.api_protocol, "anthropic");
        assert_eq!(file.models[0].model_series, "deepseek");
        assert_eq!(file.models[0].supports_thinking, Some(false));
        assert_eq!(file.org_quota.member_daily_used_pct, 12.5);
    }

    #[test]
    fn rejects_unsafe_slugs_and_empty_model_lists() {
        assert!(
            provider_file_for(&org("bad/slug", vec![model("m", "deepseek", true, 0)]), 1).is_none()
        );
        assert!(provider_file_for(&org("ok", vec![]), 1).is_none());
    }

    #[test]
    fn primary_model_prefers_default_flag() {
        let (_name, file) = provider_file_for(
            &org(
                "eentmzk",
                vec![
                    model("deepseek-chat", "deepseek", false, 2),
                    model("deepseek-reasoner", "deepseek", true, 1),
                ],
            ),
            1,
        )
        .expect("projection");
        assert_eq!(file.primary_model, "deepseek-reasoner");
        assert_eq!(file.models[0].model, "deepseek-reasoner");
    }

    #[test]
    fn projects_icon_metadata_and_sanitizes_svg_content_type() {
        let mut o = org("eentmzk", vec![model("deepseek-chat", "deepseek", true, 0)]);
        o.icon_mode = Some("uploaded".into());
        o.icon_preset = Some("hospital".into());
        o.icon_sha256 = Some("A".repeat(64));
        o.icon_content_type = Some("image/svg+xml".into());

        let (_name, file) = provider_file_for(&o, 43123).expect("projection");
        assert_eq!(file.icon_mode.as_deref(), Some("uploaded"));
        assert_eq!(file.icon_preset.as_deref(), Some("hospital"));
        assert_eq!(file.icon_sha256.as_deref(), Some("a".repeat(64).as_str()));
        assert_eq!(
            file.icon_content_type, None,
            "SVG content type must be dropped"
        );
    }

    #[test]
    fn projects_hidden_reasoning_effort_strips_choices_and_default() {
        let mut hidden_model = model("deepseek-reasoner", "deepseek", true, 0);
        hidden_model.supports_thinking = Some(true);
        hidden_model.hide_reasoning_effort = true;
        hidden_model.supported_reasoning_efforts = Some(vec!["low".into(), "high".into()]);
        hidden_model.default_reasoning_effort = Some("high".into());

        let (_name, file) =
            provider_file_for(&org("eentmzk", vec![hidden_model]), 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.hide_reasoning_effort, Some(true));
        assert_eq!(projected.supported_reasoning_efforts, Some(Vec::new()));
        assert_eq!(projected.default_reasoning_effort, None);

        let serialized = serde_json::to_value(projected).expect("serialize model");
        assert_eq!(serialized["hideReasoningEffort"], serde_json::json!(true));
        assert_eq!(
            serialized["supportedReasoningEfforts"],
            serde_json::json!([])
        );
        assert!(serialized.get("defaultReasoningEffort").is_none());
    }

    #[test]
    fn projects_restricted_reasoning_effort_allowlist_and_default() {
        let mut restricted_model = model("claude-sonnet", "anthropic", true, 0);
        restricted_model.supports_thinking = Some(true);
        restricted_model.hide_reasoning_effort = false;
        restricted_model.supported_reasoning_efforts = Some(vec![
            "low".into(),
            " medium ".into(),
            "".into(),
            "low".into(),
        ]);
        restricted_model.default_reasoning_effort = Some(" medium ".into());

        let (_name, file) =
            provider_file_for(&org("eentmzk", vec![restricted_model]), 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.hide_reasoning_effort, None);
        assert_eq!(
            projected.supported_reasoning_efforts,
            Some(vec![
                ProviderReasoningEffortOption {
                    reasoning_effort: "low".into(),
                },
                ProviderReasoningEffortOption {
                    reasoning_effort: "medium".into(),
                },
            ])
        );
        assert_eq!(
            projected.default_reasoning_effort.as_deref(),
            Some("medium")
        );

        let serialized = serde_json::to_value(projected).expect("serialize model");
        assert!(serialized.get("hideReasoningEffort").is_none());
        assert_eq!(
            serialized["supportedReasoningEfforts"],
            serde_json::json!([
                { "reasoningEffort": "low" },
                { "reasoningEffort": "medium" }
            ])
        );
        assert_eq!(
            serialized["defaultReasoningEffort"],
            serde_json::json!("medium")
        );
    }

    #[test]
    fn legacy_hub_catalog_omitting_effort_fields_remains_backward_compatible() {
        let legacy_json = serde_json::json!({
            "orgs": [
                {
                    "team_id": "team-1",
                    "slug": "eentmzk",
                    "name": "EENT 麻醉科",
                    "joined_at": "2026-12-06T10:00:00Z",
                    "quota": { "currency": "CNY", "day": "2026-12-08" },
                    "models": [
                        {
                            "model_id": "deepseek-chat",
                            "display_name": "DeepSeek Chat",
                            "vendor": "deepseek",
                            "supports_thinking": true,
                            "is_default": true
                        }
                    ]
                }
            ]
        });
        let catalog: WireCatalog =
            serde_json::from_value(legacy_json).expect("deserialize legacy catalog");
        let (_name, file) = provider_file_for(&catalog.orgs[0], 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.hide_reasoning_effort, None);
        assert_eq!(projected.supported_reasoning_efforts, None);
        assert_eq!(projected.default_reasoning_effort, None);
        let serialized = serde_json::to_value(projected).expect("serialize model");
        assert!(serialized.get("hideReasoningEffort").is_none());
        assert!(serialized.get("supportedReasoningEfforts").is_none());
        assert!(serialized.get("defaultReasoningEffort").is_none());
    }

    #[test]
    fn projects_out_of_allowlist_default_reasoning_effort_falls_back_to_first_allowed() {
        let mut restricted_model = model("claude-sonnet", "anthropic", true, 0);
        restricted_model.supports_thinking = Some(true);
        restricted_model.hide_reasoning_effort = false;
        restricted_model.supported_reasoning_efforts = Some(vec!["low".into(), "medium".into()]);
        restricted_model.default_reasoning_effort = Some("xhigh".into());

        let (_name, file) =
            provider_file_for(&org("eentmzk", vec![restricted_model]), 43123).expect("projection");
        let projected = &file.models[0];
        assert_eq!(projected.default_reasoning_effort.as_deref(), Some("low"));
    }
}
#[cfg(test)]
#[test]
fn malformed_catalog_is_not_revocation() {
    for bad in [
        r#"{}"#,
        r#"{"orgs":[{"slug":"a"}]}"#,
        r#"{"orgs":[{"slug":"","models":[]}]}"#,
    ] {
        assert!(serde_json::from_str::<WireCatalog>(bad).is_err(), "{bad}");
    }
    for good in [r#"{"orgs":[]}"#, r#"{"orgs":[{"slug":"abc","models":[]}]}"#] {
        assert!(serde_json::from_str::<WireCatalog>(good).is_ok());
    }
}
