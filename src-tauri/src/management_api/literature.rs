//! Internal Management API endpoints for ISS-042 Literature v2.0 host secret
//! bridge (Sidecar -> Rust IPC only).
//!
//! Mounted inside `internal_routes` in `management_api.rs`, so every request is
//! strictly guarded by `require_internal_cli_request` (401 without valid
//! internal host token) and `egress_restricted_response`.

use axum::{http::StatusCode, response::IntoResponse, Json};
use serde::Deserialize;
use std::collections::BTreeMap;

use crate::literature_host::keychain;

pub(super) async fn global_sidecar_handler() -> impl IntoResponse {
    let port = super::get_sidecar_state().and_then(|state| {
        let mut manager = state.lock().ok()?;
        let instance = manager.get_instance_mut(crate::sidecar::GLOBAL_SIDECAR_ID)?;
        (instance.is_global && instance.dispatch_gate.is_accepting() && instance.is_running())
            .then_some(instance.port)
    });
    global_sidecar_response(port)
}

fn global_sidecar_response(port: Option<u16>) -> (StatusCode, Json<serde_json::Value>) {
    match port {
        Some(port) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true, "port": port, "origin": format!("http://127.0.0.1:{port}")
            })),
        ),
        None => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({ "ok": false })),
        ),
    }
}

#[test]
fn global_sidecar_reports_only_a_ready_loopback_origin() {
    let (status, Json(body)) = global_sidecar_response(None);
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["ok"], false);
    assert!(body.get("origin").is_none());
    let (status, Json(body)) = global_sidecar_response(Some(41002));
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["port"], 41002);
    assert_eq!(body["origin"], "http://127.0.0.1:41002");
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LiteratureSecretsUpdateRequest {
    #[serde(default)]
    pub set: BTreeMap<String, String>,
    #[serde(default)]
    pub delete: Vec<String>,
    #[serde(default)]
    pub migrate_legacy: bool,
}

pub(super) async fn literature_internal_secrets_handler() -> impl IntoResponse {
    let data = tokio::task::spawn_blocking(keychain::read_internal_secrets_for_sidecar)
        .await
        .unwrap_or_default();
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "ok": true,
            "secrets": data.secrets,
        })),
    )
}

pub(super) async fn literature_secrets_status_handler() -> impl IntoResponse {
    let status = tokio::task::spawn_blocking(keychain::read_secrets_status)
        .await
        .ok();
    match status {
        Some(s) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "keychainAvailable": s.keychain_available,
                "secrets": s.secrets,
            })),
        ),
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "error": "failed to query literature secrets status",
            })),
        ),
    }
}

pub(super) async fn literature_secrets_migrate_handler() -> impl IntoResponse {
    let report = tokio::task::spawn_blocking(keychain::migrate_plaintext_secrets)
        .await
        .ok();
    match report {
        Some(r) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "report": r,
            })),
        ),
        None => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "error": "failed to migrate literature secrets",
            })),
        ),
    }
}

pub(super) async fn literature_secrets_update_handler(
    Json(payload): Json<LiteratureSecretsUpdateRequest>,
) -> impl IntoResponse {
    let result = tokio::task::spawn_blocking(move || {
        keychain::update_secrets_for_sidecar(&payload.set, &payload.delete, payload.migrate_legacy)
    })
    .await;

    match result {
        Ok(Ok(status)) => (
            StatusCode::OK,
            Json(serde_json::json!({
                "ok": true,
                "keychainAvailable": status.keychain_available,
                "secrets": status.secrets,
            })),
        ),
        Ok(Err(err)) => {
            crate::ulog_warn!("[management_api] literature secrets update failed: {}", err);
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({
                    "ok": false,
                    "code": "KEYCHAIN_UNAVAILABLE",
                    "error": err,
                })),
            )
        }
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "ok": false,
                "code": "KEYCHAIN_UNAVAILABLE",
                "error": "failed to execute literature secrets update task",
            })),
        ),
    }
}
