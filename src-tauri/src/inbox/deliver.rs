// Session Inbox 跨 sidecar 投递 (PRD 0.2.18)
//
// 入口:`cmd_inbox_deliver` Tauri command + `deliver_with_resume` 异步函数(由
// management API `/api/inbox/deliver` handler 调用)。流程:
//
//   1. 找 target_session_id 对应的 SessionSidecar(SidecarManager 查询)
//   2. 如果不存在或 unhealthy:
//      - 有 resume_workspace_path → spawn 临时 owner + ensure_session_sidecar
//        唤起,投递结束后**显式 release**(避免 owner 永久泄漏)
//      - 无 resume_workspace_path → 返回 SessionNotFound
//   3. HTTP POST `/api/inbox/drain` (via local_http) body 携带 message
//   4. HTTP 2xx + drain accepted → Delivered
//   5. 显式 accepted=false → Rejected；无法确认 ACK → Unconfirmed(External CLI)
//
// fire-and-forget 设计:失败由 caller AI 自决重试,不做 at-least-once 重试,
// 不在 sidecar 上保留队列(早期版本里 SessionSidecar.pending_inbox_messages
// 是 reinvention,已删除——push/pop 没有 consumer,反而是 leak surface)。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::sidecar::{ManagedSidecarManager, SidecarOwner};
use crate::{ulog_error, ulog_info, ulog_warn};

use super::types::{InboxMessageKind, InboxSourceKind, PendingInboxMessage};

/// Drain handler 投递结果(对应 sidecar /api/inbox/drain 的响应)
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrainResponse {
    /// Whether the sidecar accepted the messages (e.g., enqueueUserMessage returned queued)
    pub accepted: bool,
    /// Optional reason if accepted=false (e.g., 'external_busy', 'queue_full')
    #[serde(default)]
    pub reason: Option<String>,
}

/// `cmd_inbox_deliver` 的响应:可能 success(投递成功)或 error(失败原因)
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum DeliverOutcome {
    /// 投递成功:HTTP POST 拿到 2xx + accepted=true
    Delivered { message_id: String },
    /// Target session 不存在或不健康(sidecar 没起 / dead state)
    SessionNotFound,
    /// HTTP 投递失败(网络/sidecar 5xx 等)。`ambiguous` 仅在请求可能已到达目标、
    /// 但未确认结果时为 true；确定未送达的失败必须保持 false 供上层安全重试。
    DeliveryFailed {
        reason: String,
        #[serde(default)]
        ambiguous: bool,
    },
    /// Request may have reached the target, but no valid acknowledgement was read.
    Unconfirmed { reason: String },
    /// Target sidecar 拒绝接收(例如 external runtime busy)
    Rejected { reason: String },
}

#[cfg(test)]
fn drain_outcome(message_id: &str, response: Result<DrainResponse, String>) -> DeliverOutcome {
    match response {
        Ok(response) if response.accepted => DeliverOutcome::Delivered {
            message_id: message_id.to_string(),
        },
        Ok(response) => DeliverOutcome::Rejected {
            reason: response.reason.unwrap_or_else(|| "unknown".to_string()),
        },
        Err(error) => DeliverOutcome::DeliveryFailed {
            reason: format!("invalid drain acknowledgement: {error}"),
            ambiguous: true,
        },
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshSessionStartRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_mode: Option<super::types::InboxResultMode>,
    pub agent_id: String,
    pub workspace_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_session_id: Option<String>,
    #[serde(default)]
    pub source_kind: InboxSourceKind,
    pub from_label: String,
    pub prompt: String,
    pub reply_back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FreshSessionStartOutcome {
    pub status: String,
    pub agent_id: String,
    pub session_id: String,
    pub message_id: String,
    pub reply_back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FreshStartTargetResponse {
    accepted: Option<bool>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    reasoning_effort: Option<String>,
}

/// Tauri command 接收 inbox message 并投递到 target sidecar。
///
/// 命名 snake_case 是因为 Tauri 自动会把命令名按 generate_handler! 时的写法
/// 暴露给前端(我们 ts 端实际不调用此命令——它由 sidecar admin handler 通过
/// management API 投递,见 `crate::management_api::inbox_deliver_handler`)。
///
/// 留出 #[tauri::command] 仍允许将来手动 invoke 用于排查。
#[tauri::command]
#[allow(non_snake_case)]
pub async fn cmd_inbox_deliver(
    app_handle: AppHandle,
    state: tauri::State<'_, ManagedSidecarManager>,
    message: PendingInboxMessage,
) -> Result<DeliverOutcome, String> {
    Ok(deliver_with_resume(&app_handle, &state, message, None).await)
}

/// HTTP POST a single message (`messages.length == 1`) to target sidecar's
/// `/api/inbox/drain`. Each request owns its own HTTP status, `DrainResponse`,
/// and `x-agenteam-receipt-merged` header.
async fn http_post_drain_single(
    port: u16,
    message: &PendingInboxMessage,
    network_handoff: bool,
    receipt: bool,
) -> (DeliverOutcome, bool) {
    let url = format!("http://127.0.0.1:{}/api/inbox/drain", port);
    let client = crate::local_http::json_client(Duration::from_secs(30));
    let mut wire = serde_json::json!(message);
    if receipt {
        wire["matterReceipt"] = serde_json::Value::Bool(true);
    }
    match client
        .post(&url)
        .header(
            crate::external_cli::INTERNAL_TOKEN_HEADER,
            crate::external_cli::internal_token(),
        )
        .json(&serde_json::json!({ "messages": [wire] }))
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status();
            let merged = receipt
                && resp
                    .headers()
                    .get("x-agenteam-receipt-merged")
                    .is_some_and(|v| v == "1");
            let acknowledgement = resp
                .json::<DrainResponse>()
                .await
                .map_err(|error| error.to_string());
            let outcome = drain_ack_outcome_for_handoff(
                message,
                status.as_u16(),
                acknowledgement,
                network_handoff,
            );
            match &outcome {
                DeliverOutcome::Delivered { .. } => {
                    ulog_info!(
                        "[inbox] delivered msg_id={} (port {})",
                        message.message_id,
                        port
                    );
                }
                DeliverOutcome::Rejected { reason } => {
                    ulog_warn!(
                        "[inbox] target rejected message {} with HTTP {}: {}",
                        message.message_id,
                        status.as_u16(),
                        reason
                    );
                }
                DeliverOutcome::Unconfirmed { reason }
                | DeliverOutcome::DeliveryFailed { reason, .. } => {
                    ulog_warn!("[inbox] {} (msg_id={})", reason, message.message_id);
                }
                DeliverOutcome::SessionNotFound => {}
            }
            (outcome, merged)
        }
        Err(e) => {
            let reason = format!("network error: {}", e);
            let ambiguous = send_error_is_ambiguous(&e);
            ulog_error!(
                "[inbox] HTTP POST to {} failed: {} (msg_id={})",
                url,
                e,
                message.message_id
            );
            (
                ambiguous_handoff_outcome(message, reason, network_handoff, ambiguous),
                false,
            )
        }
    }
}

/// Dispatch a flushed batch of messages concurrently as independent
/// `messages.length == 1` requests to `/api/inbox/drain`.
///
/// The burst arrives within milliseconds so Node's `InboxEventCoalescer` merges
/// them into a single aggregated model Turn, while every message preserves its
/// own per-message acceptance/rejection outcome and `x-agenteam-receipt-merged`
/// header (eliminating partial-rejection message loss and delegation leaks).
pub(crate) async fn http_post_drain_batch(
    port: u16,
    messages: &[PendingInboxMessage],
    network_handoff: bool,
    receipt: bool,
) -> Vec<(DeliverOutcome, bool)> {
    if messages.is_empty() {
        return Vec::new();
    }
    futures_util::future::join_all(
        messages
            .iter()
            .map(|msg| http_post_drain_single(port, msg, network_handoff, receipt)),
    )
    .await
}

/// HTTP POST a single message to target sidecar's `/api/inbox/drain`.
#[cfg(test)]
async fn http_post_drain(
    port: u16,
    message: &PendingInboxMessage,
    network_handoff: bool,
    receipt: bool,
    merged: &mut bool,
) -> DeliverOutcome {
    let mut results =
        http_post_drain_batch(port, std::slice::from_ref(message), network_handoff, receipt).await;
    if let Some((outcome, was_merged)) = results.pop() {
        *merged = was_merged;
        outcome
    } else {
        *merged = false;
        DeliverOutcome::DeliveryFailed {
            reason: "empty drain batch".to_string(),
            ambiguous: false,
        }
    }
}

/// Classify a reqwest send failure structurally instead of matching free-form
/// error text. Connect failures (including connect timeouts) and invalid
/// builder errors happen before any request bytes can be sent, so they are
/// definite failures and stay safe to retry. Any other transport failure may
/// have reached the target and is ambiguous.
pub(crate) fn send_error_is_ambiguous(error: &reqwest::Error) -> bool {
    send_error_flags_are_ambiguous(error.is_connect(), error.is_builder())
}

fn send_error_flags_are_ambiguous(is_connect: bool, is_builder: bool) -> bool {
    !(is_connect || is_builder)
}

#[cfg(test)]
fn ambiguous_delivery_outcome(message: &PendingInboxMessage, reason: String) -> DeliverOutcome {
    ambiguous_handoff_outcome(message, reason, false, true)
}

fn ambiguous_handoff_outcome(
    message: &PendingInboxMessage,
    reason: String,
    network_handoff: bool,
    ambiguous: bool,
) -> DeliverOutcome {
    let channel_handoff = message.session_event.as_ref().is_some_and(|event|
        event["type"] == "send.request" && event["channelHandoff"].is_object());
    if network_handoff || channel_handoff || message.source_kind == InboxSourceKind::ExternalCli {
        DeliverOutcome::Unconfirmed { reason }
    } else {
        DeliverOutcome::DeliveryFailed { reason, ambiguous }
    }
}

#[cfg(test)]
fn drain_ack_outcome(
    message: &PendingInboxMessage,
    status: u16,
    acknowledgement: Result<DrainResponse, String>,
) -> DeliverOutcome {
    drain_ack_outcome_for_handoff(message, status, acknowledgement, false)
}

fn drain_ack_outcome_for_handoff(message: &PendingInboxMessage, status: u16, acknowledgement: Result<DrainResponse, String>, network_handoff: bool) -> DeliverOutcome {
    match acknowledgement {
        Ok(DrainResponse {
            accepted: false,
            reason,
        }) => DeliverOutcome::Rejected {
            reason: reason.unwrap_or_else(|| "unknown".to_string()),
        },
        Ok(DrainResponse { accepted: true, .. }) if (200..300).contains(&status) => {
            DeliverOutcome::Delivered {
                message_id: message.message_id.clone(),
            }
        }
        Ok(_) | Err(_) => {
            // 4xx responses are an explicit target-side rejection of the
            // request shape/auth, so no message was admitted. 2xx/5xx and
            // other statuses may follow admission and remain ambiguous.
            let ambiguous = !(400..500).contains(&status);
            ambiguous_handoff_outcome(
                message,
                format!("delivery acknowledgement was not confirmed (HTTP {status})"),
                network_handoff,
                ambiguous,
            )
        }
    }
}

async fn http_post_fresh_start(
    port: u16,
    agent_id: &str,
    message: &PendingInboxMessage,
    title: Option<&str>,
    model: Option<&str>,
    reasoning_effort: Option<&str>,
    temporary: Option<&(String, String)>,
) -> Result<FreshStartTargetResponse, String> {
    let url = format!("http://127.0.0.1:{}/api/inbox/start", port);
    let client = crate::local_http::json_client(Duration::from_secs(30));
    let mut payload = serde_json::json!({
        "agentId": agent_id,
        "message": message
    });
    if let Some(obj) = payload.as_object_mut() {
        if let Some((provider, permission)) = temporary {
            obj.insert("temporaryDispatch".into(), true.into());
            obj.insert("providerId".into(), provider.clone().into());
            obj.insert("permissionMode".into(), permission.clone().into());
        }
        if let Some(value) = title {
            obj.insert("title".to_string(), serde_json::json!(value));
        }
        if let Some(value) = model {
            obj.insert("model".to_string(), serde_json::json!(value));
        }
        if let Some(value) = reasoning_effort {
            obj.insert("reasoningEffort".to_string(), serde_json::json!(value));
        }
    }
    let response = client
        .post(&url)
        .header(
            crate::external_cli::INTERNAL_TOKEN_HEADER,
            crate::external_cli::internal_token(),
        )
        .json(&payload)
        .send()
        .await
        .map_err(|error| format!("admission acknowledgement was not confirmed: {error}"))?;
    let status = response.status();
    let parsed = response
        .json::<FreshStartTargetResponse>()
        .await
        .map_err(|error| {
            format!(
                "admission acknowledgement was not confirmed (HTTP {}): {error}",
                status.as_u16()
            )
        })?;
    Ok(parsed)
}

/// Start a new Session under one Agent and wait only for target dispatch
/// acceptance. The lifecycle fence spans ID birth, ensure, admission,
/// BackgroundCompletion handoff, and transient-owner release.
pub async fn start_fresh_session(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    request: FreshSessionStartRequest,
) -> FreshSessionStartOutcome {
    match prepare_fresh_session(app_handle, manager, request, None).await {
        Ok(prepared) => prepared.admit(app_handle, None, || Ok(())).await,
        Err(outcome) => outcome,
    }
}

/// Cold preparation belongs to the original Inbox/Session lifecycle owner.
/// Network callers release its lock while requesting remote permission and
/// reacquire it before the final local handoff. The owner token stays scoped to
/// this object and is released even if the connector future is cancelled.
pub(crate) struct PreparedFreshSession {
    pub(crate) temporary: Option<(String, String)>,
    request: FreshSessionStartRequest,
    session_id: String,
    message: PendingInboxMessage,
    port: u16,
    process_generation: u64,
    manager: ManagedSidecarManager,
    owner: Option<SidecarOwner>,
    lifecycle: Option<std::sync::Arc<crate::sidecar::SessionLifecycleGuard>>,
}
impl Drop for PreparedFreshSession {
    fn drop(&mut self) {
        // Never schedule an owner release while retaining the lifecycle lock.
        self.lifecycle.take();
        if let Some(owner) = self.owner.take() {
            crate::sidecar::schedule_release_session_sidecar(
                self.manager.clone(),
                self.session_id.clone(),
                owner,
            );
        }
    }
}
impl PreparedFreshSession {
    pub(crate) fn release_lifecycle_for_network(&mut self) {
        self.lifecycle.take();
    }
    pub(crate) fn session_id(&self) -> &str {
        &self.session_id
    }
    fn outcome(&self, status: &str, reason: Option<String>) -> FreshSessionStartOutcome {
        FreshSessionStartOutcome {
            status: status.into(),
            reason,
            agent_id: self.request.agent_id.clone(),
            session_id: self.session_id.clone(),
            message_id: self.message.message_id.clone(),
            reply_back: self.request.reply_back,
            title: None,
            model: None,
            reasoning_effort: None,
        }
    }
    pub(crate) async fn admit<G: FnOnce() -> Result<(), String>>(
        mut self,
        app_handle: &AppHandle,
        network_return: Option<super::types::NetworkReturnReference>,
        guard: G,
    ) -> FreshSessionStartOutcome {
        if self.lifecycle.is_none() {
            self.lifecycle = Some(std::sync::Arc::new(
                crate::sidecar::acquire_session_lifecycle(&[&self.session_id]).await,
            ));
        }
        self.message.network_return = network_return;
        let current = self
            .manager
            .lock()
            .is_ok_and(|manager| manager.is_live(&self.session_id, self.process_generation));
        if !current {
            return self.outcome("rejected", Some("TARGET_GENERATION_CHANGED".into()));
        }
        if let Err(reason) = guard() {
            return self.outcome("rejected", Some(reason));
        }
        // This is the final local handoff. The original Inbox owner must read
        // the real acknowledgement and attach BackgroundCompletion even when
        // its caller disconnects while the HTTP admission is in flight.
        let unconfirmed = self.outcome("unconfirmed", Some("ADMISSION_UNCONFIRMED".into()));
        let app_handle = app_handle.clone();
        tauri::async_runtime::spawn(async move { self.complete_admission(&app_handle).await })
            .await
            .unwrap_or(unconfirmed)
    }
    async fn complete_admission(mut self, app_handle: &AppHandle) -> FreshSessionStartOutcome {
        let outcome = |status: &str, reason: Option<String>| self.outcome(status, reason);
        super::retirement::register(&self.manager, self.process_generation, &self.message);
        let target = http_post_fresh_start(
            self.port,
            &self.request.agent_id,
            &self.message,
            self.request.title.as_deref(),
            self.request.model.as_deref(),
            self.request.reasoning_effort.as_deref(),
            self.temporary.as_ref(),
        )
        .await;
        let result = match target {
            Ok(response) if response.accepted == Some(true) => {
                if start_headless_completion(app_handle, &self.manager, &self.session_id) {
                    let mut accepted = outcome("accepted", None);
                    accepted.title = response.title;
                    accepted.model = response.model;
                    accepted.reasoning_effort = response.reasoning_effort;
                    accepted
                } else {
                    outcome(
                    "unconfirmed",
                    Some(
                        "dispatch was accepted but background completion ownership was not confirmed"
                            .to_string(),
                    ),
                )
                }
            }
            Ok(response) if response.accepted == Some(false) => outcome(
                "rejected",
                Some(
                    response
                        .reason
                        .unwrap_or_else(|| "target rejected admission".to_string()),
                ),
            ),
            Ok(response) => {
                // ACK ambiguity deliberately has no durable retry protocol. Reuse
                // the existing headless completion owner when possible, return the
                // allocated IDs, and let callers inspect history without resending.
                let _ = start_headless_completion(app_handle, &self.manager, &self.session_id);
                outcome(
                    "unconfirmed",
                    Some(response.reason.unwrap_or_else(|| {
                        "target could not confirm Runtime dispatch acceptance".to_string()
                    })),
                )
            }
            Err(reason) => {
                let _ = start_headless_completion(app_handle, &self.manager, &self.session_id);
                outcome("unconfirmed", Some(reason))
            }
        };
        if result.status == "rejected" {
            super::retirement::rejected(&self.message, self.process_generation);
            super::offload::settle_persisted_request_if_failed_in_default_dir(
                &self.message,
                "rejected",
                result.reason.as_deref().unwrap_or("target_rejected"),
            );
        } else if result.status == "delivery_failed" {
            super::offload::settle_persisted_request_if_failed_in_default_dir(
                &self.message,
                "failed",
                result.reason.as_deref().unwrap_or("delivery_failed"),
            );
        }
        // The ordinary BackgroundCompletion owner now covers accepted work.
        if let Some(owner) = self.owner.take() {
            release_transient_owner(&self.manager, &self.session_id, &owner).await;
        }
        self.lifecycle.take();
        result
    }
}

pub(crate) async fn prepare_fresh_session(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    mut request: FreshSessionStartRequest,
    network_message_id: Option<String>,
) -> Result<PreparedFreshSession, FreshSessionStartOutcome> {
    let session_id = uuid::Uuid::new_v4().to_string();
    let mut message = if request.source_kind == InboxSourceKind::ExternalCli {
        PendingInboxMessage::new_external_request(
            session_id.clone(),
            std::mem::take(&mut request.prompt),
        )
    } else {
        let Some(from_session_id) = request.from_session_id.clone() else {
            return Err(FreshSessionStartOutcome {
                status: "rejected".to_string(),
                agent_id: request.agent_id,
                session_id,
                message_id: uuid::Uuid::new_v4().to_string(),
                reply_back: request.reply_back,
                title: None,
                model: None,
                reasoning_effort: None,
                reason: Some(
                    "internal fresh Session request requires a source Session".to_string(),
                ),
            });
        };
        PendingInboxMessage::new_request(
            from_session_id,
            request.from_label.clone(),
            session_id.clone(),
            std::mem::take(&mut request.prompt),
            request.reply_back,
        )
    };
    if let Some(id) = network_message_id {
        message.message_id = id;
    }
    if let Some(mode) = request.result_mode {
        message.session_event = Some(serde_json::json!({
            "version": 1, "type": "send.request", "eventId": message.message_id,
            "sourceSessionId": message.from_session_id, "sourceKind": request.source_kind,
            "sourceLabel": message.from_label, "targetSessionId": message.to_session_id,
            "createdAt": chrono::Utc::now().to_rfc3339(), "payload": message.text,
            "sourceNotification": if request.reply_back { "auto" } else { "none" },
            "resultMode": mode,
        }));
    }
    let owner_id = format!("inbox-start-{}", uuid::Uuid::new_v4());
    let transient_owner = SidecarOwner::Agent(owner_id);
    let lifecycle =
        std::sync::Arc::new(crate::sidecar::acquire_session_lifecycle(&[&session_id]).await);

    let mut prepared = PreparedFreshSession {
        temporary: None,
        request,
        session_id: session_id.clone(),
        message,
        port: 0,
        process_generation: 0,
        manager: manager.clone(),
        owner: Some(transient_owner.clone()),
        lifecycle: Some(lifecycle.clone()),
    };

    let runtime_identity = crate::sidecar::resolve_agent_runtime_identity_by_id_from_config(
        &prepared.request.agent_id,
    );
    let runtime_override = runtime_identity
        .as_ref()
        .map(|identity| identity.runtime.clone());
    let runtime_source_override = runtime_identity
        .as_ref()
        .and_then(|identity| identity.runtime_source.clone());
    let ensure =
        crate::sidecar::ensure_session_sidecar_with_runtime_identity_override_lifecycle_held(
            lifecycle.clone(),
            app_handle.clone(),
            manager.clone(),
            session_id.clone(),
            std::path::PathBuf::from(&prepared.request.workspace_path),
            transient_owner.clone(),
            runtime_override,
            runtime_source_override,
        )
        .await;
    let (port, process_generation) = match ensure {
        Ok(result) => (result.port, result.generation),
        Err(error) => {
            release_transient_owner(manager, &session_id, &transient_owner).await;
            prepared.owner.take();
            return Err(prepared.outcome(
                "delivery_failed",
                Some(format!("sidecar start failed: {error}")),
            ));
        }
    };

    prepared.port = port;
    prepared.process_generation = process_generation;
    super::offload::persist_request_result_mode_in_default_dir(
        &prepared.message,
        prepared.request.result_mode,
    );
    Ok(prepared)
}

/// Helper for the admin handler: ensure target sidecar exists (resume if dead),
/// then deliver. Returns the same DeliverOutcome.
///
/// Healthy reuse and dead-session resume share one transient Agent owner path.
/// The lifecycle fence covers lookup/ensure, delivery, BackgroundCompletion
/// handoff, and owner release so deletion cannot cross the delivery.
fn record_inbox_work_before_dispatch(
    message: &PendingInboxMessage,
    resume_workspace_path: Option<&std::path::PathBuf>,
) -> Option<(String, InboxMessageKind)> {
    record_with_ledger(crate::work_ledger::global_work_ledger()?, message, resume_workspace_path)
}

pub(super) fn record_with_ledger(
    ledger: &crate::work_ledger::WorkLedger,
    message: &PendingInboxMessage,
    resume_workspace_path: Option<&std::path::PathBuf>,
) -> Option<(String, InboxMessageKind)> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let workspace_str = resume_workspace_path
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    match message.kind {
        InboxMessageKind::Request => {
            let id = format!("inbox:{}", message.message_id);
            // Persist the complete original PendingInboxMessage payload so a
            // crash before ACK can redeliver the exact request, never a
            // synthetic network.resume event that loses the inbox request.
            let payload_json = serde_json::to_string(message).ok();
            let _ = ledger.record_item(crate::work_ledger::WorkLedgerItem {
                id: id.clone(),
                origin: crate::work_ledger::WorkOrigin::SessionInbox,
                item: crate::work_ledger::WorkItemKind::SessionInbox {
                    session_id: message.to_session_id.clone(),
                    workspace: workspace_str,
                    event_id: message.message_id.clone(),
                    turn_id: None,
                    payload_json,
                    boot_id: None,
                    sidecar_generation: None,
                },
                state: crate::work_ledger::WorkItemState::Received,
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
            });
            Some((id, InboxMessageKind::Request))
        }
        InboxMessageKind::Reply => {
            let original_id = message
                .in_reply_to
                .clone()
                .unwrap_or_else(|| message.message_id.clone());
            let id = format!("outbox:{}:{}", original_id, message.message_id);
            let session_event_json = message
                .session_event
                .as_ref()
                .and_then(|v| serde_json::to_string(v).ok());
            let _ = ledger.record_item(crate::work_ledger::WorkLedgerItem {
                id: id.clone(),
                origin: crate::work_ledger::WorkOrigin::SessionInbox,
                item: crate::work_ledger::WorkItemKind::InboxOutbox {
                    from_session_id: message.from_session_id.clone().unwrap_or_default(),
                    to_session_id: message.to_session_id.clone(),
                    original_message_id: original_id,
                    turn_id: None,
                    reply_text: Some(message.text.clone()),
                    from_label: (!message.from_label.is_empty())
                        .then(|| message.from_label.clone()),
                    workspace: (!workspace_str.is_empty()).then_some(workspace_str),
                    session_event_json,
                },
                state: crate::work_ledger::WorkItemState::ResultCommitted { turn_id: None },
                created_at_ms: now_ms,
                updated_at_ms: now_ms,
            });
            Some((id, InboxMessageKind::Reply))
        }
        InboxMessageKind::Event => None,
    }
}

fn reconcile_inbox_work_after_dispatch(
    tracked: Option<(String, InboxMessageKind)>,
    outcome: &DeliverOutcome,
) {
    let Some((id, kind)) = tracked else {
        return;
    };
    let Some(ledger) = crate::work_ledger::global_work_ledger() else {
        return;
    };
    let now_ms = chrono::Utc::now().timestamp_millis();
    match (kind, outcome) {
        (InboxMessageKind::Request, DeliverOutcome::Delivered { .. }) => {
            let _ = ledger.mark_dispatched(&id, now_ms);
        }
        (
            InboxMessageKind::Request,
            DeliverOutcome::SessionNotFound | DeliverOutcome::Rejected { .. },
        ) => {
            let _ = ledger.mark_settled(&id, now_ms);
        }
        (InboxMessageKind::Reply, DeliverOutcome::Delivered { .. }) => {
            let _ = ledger.mark_delivered(&id, now_ms);
            let _ = ledger.mark_settled(&id, now_ms);
        }
        (InboxMessageKind::Reply, DeliverOutcome::SessionNotFound) => {
            let _ = ledger.mark_settled(&id, now_ms);
        }
        // Transient failures keep the durable ledger item for recovery retry.
        _ => {}
    }
}

pub async fn deliver_with_resume(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    message: PendingInboxMessage,
    resume_workspace_path: Option<std::path::PathBuf>,
) -> DeliverOutcome {
    deliver_with_resume_and_delegation(app_handle, manager, message, resume_workspace_path, None)
        .await
}

pub(crate) async fn deliver_with_resume_and_delegation(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    mut message: PendingInboxMessage,
    resume_workspace_path: Option<std::path::PathBuf>,
    delegation: Option<crate::session_activity::InboxAuthority>,
) -> DeliverOutcome {
    let claimed = match super::retirement::claim_reply(&message) {
        Ok(claimed) => claimed,
        Err(()) => return DeliverOutcome::Delivered { message_id: message.message_id },
    };
    let reply_keys = claimed.as_ref().map(|_| crate::matter::ownership::extract(&message.text)).unwrap_or_default();
    let receipt = crate::session_goal::dependencies::Receipt::capture(&message);

    let request_snapshot_for_settle = (message.kind == InboxMessageKind::Request).then(|| {
        super::offload::persist_request_result_mode_in_default_dir(&message, None);
        message.clone()
    });

    // Four-gate explicit no-action acknowledgement silencing (never guesses from free-form text).
    // Short-circuit synchronously so normal replies incur 0 extra Goal lookups.
    if message.kind == InboxMessageKind::Reply
        && super::no_action::passes_sync_no_action_gates(&message)
    {
        let admission_err = if crate::employee_store::is_session_deleted(&message.to_session_id) {
            Some("SESSION_DELETED".to_string())
        } else {
            super::archive_guard::check_delivery(&message).err()
        };
        if let Some(reason) = admission_err {
            let outcome = DeliverOutcome::Rejected { reason };
            if let Some(request) = claimed {
                super::retirement::finish_reply(&request, &outcome, &reply_keys);
            }
            if let Some(receipt) = receipt {
                receipt.settle(&outcome).await;
            }
            return outcome;
        }
        let has_goal_dep =
            super::no_action::target_has_pending_goal_dependency(&message.to_session_id).await;
        if super::no_action::should_silence_no_action(&message, has_goal_dep) {
            ulog_info!(
                "[inbox] silent_no_action_ack msg_id={} from={} to={}",
                message.message_id,
                message.from_session_id.as_deref().unwrap_or("unknown"),
                message.to_session_id
            );
            let outcome = DeliverOutcome::Delivered {
                message_id: message.message_id.clone(),
            };
            if let Some(request) = claimed {
                super::retirement::finish_reply(&request, &outcome, &reply_keys);
            }
            if let Some(receipt) = receipt {
                receipt.settle(&outcome).await;
            }
            return outcome;
        }
    }

    // Default Ref/Receipt offload for oversized internal replies (> 1.5 KB unless explicit `full`).
    if matches!(
        message.kind,
        InboxMessageKind::Reply | InboxMessageKind::Event
    ) {
        let _ = super::offload::maybe_offload_internal_reply_in_default_dir(&mut message, None);
    }

    let tracked = record_inbox_work_before_dispatch(&message, resume_workspace_path.as_ref());
    let outcome = deliver_with_resume_policy(
        app_handle,
        manager,
        message,
        resume_workspace_path,
        SessionBirthPolicy::AllowBirth,
        delegation,
        |_| true,
    )
    .await;
    reconcile_inbox_work_after_dispatch(tracked, &outcome);
    if let Some(ref req) = request_snapshot_for_settle {
        match &outcome {
            DeliverOutcome::Rejected { reason } => {
                super::offload::settle_persisted_request_if_failed_in_default_dir(
                    req,
                    "rejected",
                    reason,
                );
            }
            DeliverOutcome::DeliveryFailed { reason, .. } => {
                super::offload::settle_persisted_request_if_failed_in_default_dir(
                    req,
                    "failed",
                    reason,
                );
            }
            DeliverOutcome::SessionNotFound => {
                super::offload::settle_persisted_request_if_failed_in_default_dir(
                    req,
                    "failed",
                    "session_not_found",
                );
            }
            _ => {}
        }
    }
    if let Some(request) = claimed {
        // Management API delivery is detached from the sender process. Even
        // if it dies mid-push, the normal Outbox now owns retries.
        super::retirement::finish_reply(&request, &outcome, &reply_keys);
    }
    if let Some(receipt) = receipt { receipt.settle(&outcome).await; }
    outcome
}

/// Deliver to an already-durable Product Session. A frozen routing reference
/// (for example a local Task comment reply) is not authority to recreate a
/// Session that the user has deleted.
pub async fn deliver_existing_session_with_resume(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    message: PendingInboxMessage,
    resume_workspace_path: Option<std::path::PathBuf>,
) -> DeliverOutcome {
    deliver_with_resume_policy(
        app_handle,
        manager,
        message,
        resume_workspace_path,
        SessionBirthPolicy::ExistingOnly,
        None,
        |session_id| {
            crate::sidecar::runtime_identity::resolve_session_runtime_identity_full(session_id)
                .is_some()
        },
    )
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SessionBirthPolicy {
    AllowBirth,
    ExistingOnly,
}

fn session_target_is_eligible(
    policy: SessionBirthPolicy,
    metadata_exists: impl FnOnce() -> bool,
) -> bool {
    policy == SessionBirthPolicy::AllowBirth || metadata_exists()
}

async fn deliver_with_resume_policy<F>(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    message: PendingInboxMessage,
    resume_workspace_path: Option<std::path::PathBuf>,
    birth_policy: SessionBirthPolicy,
    delegation: Option<crate::session_activity::InboxAuthority>,
    session_metadata_exists: F,
) -> DeliverOutcome
where
    F: FnOnce(&str) -> bool,
{
    match prepare_delivery(app_handle,manager,message,resume_workspace_path,birth_policy,delegation,session_metadata_exists).await {
        Ok(prepared)=>prepared.admit(app_handle,None,||Ok(())).await,
        Err(outcome)=>outcome,
    }
}

/// Release the per-session lifecycle mutex BEFORE entering the short-window
/// batcher so concurrent replies and urgent direct deliveries targeting the
/// same session are never serialized behind a 2.5s quiet window. The caller's
/// transient `SidecarOwner` keeps the sidecar alive until delivery completes.
pub(crate) async fn release_lifecycle_and_submit_batch(
    lifecycle: &mut Option<std::sync::Arc<crate::sidecar::SessionLifecycleGuard>>,
    batcher: &super::batcher::ReplyBatcher,
    target_endpoint: (u16, u64),
    message: PendingInboxMessage,
    network_handoff: bool,
    receipt: bool,
    has_goal_dep: bool,
) -> (DeliverOutcome, bool) {
    lifecycle.take();
    batcher
        .submit(
            target_endpoint.0,
            target_endpoint.1,
            message,
            network_handoff,
            receipt,
            has_goal_dep,
        )
        .await
}

/// Original Inbox ownership split at the cold preparation boundary. A network
/// permit is acquired after releasing the lifecycle lock, while the transient
/// owner keeps the prepared process alive. Local delivery retains its lock.
pub(crate) struct PreparedDelivery {
    message:PendingInboxMessage,
    manager:ManagedSidecarManager,
    port:u16,
    process_generation:u64,
    owner:Option<SidecarOwner>,
    lifecycle:Option<std::sync::Arc<crate::sidecar::SessionLifecycleGuard>>,
    birth_policy:SessionBirthPolicy,
    delegation:Option<crate::session_activity::InboxAuthority>,
}
impl Drop for PreparedDelivery {
    fn drop(&mut self) {
        self.lifecycle.take();
        if let Some(owner)=self.owner.take() {crate::sidecar::schedule_release_session_sidecar(self.manager.clone(),self.message.to_session_id.clone(),owner);}
    }
}
impl PreparedDelivery {
    pub(crate) fn release_lifecycle_for_network(&mut self){self.lifecycle.take();}
    pub(crate) async fn admit<G:FnOnce()->Result<(),String>>(self,app:&AppHandle,
        reference:Option<super::types::NetworkReturnReference>,guard:G)->DeliverOutcome {
        self.admit_handoff(app,reference,guard,false).await
    }
    pub(crate) async fn admit_network<G:FnOnce()->Result<(),String>>(self,app:&AppHandle,
        reference:Option<super::types::NetworkReturnReference>,guard:G)->DeliverOutcome {
        self.admit_handoff(app,reference,guard,true).await
    }
    async fn admit_handoff<G:FnOnce()->Result<(),String>>(mut self,app:&AppHandle,
        reference:Option<super::types::NetworkReturnReference>,guard:G,network_handoff:bool)->DeliverOutcome {
        let to_sid=self.message.to_session_id.clone();
        if self.lifecycle.is_none(){self.lifecycle=Some(std::sync::Arc::new(crate::sidecar::acquire_session_lifecycle(&[&to_sid]).await));}
        if !self.manager.lock().is_ok_and(|state|state.is_live(&to_sid,self.process_generation)) {
            return DeliverOutcome::Rejected {reason:"TARGET_GENERATION_CHANGED".into()};
        }
        if crate::employee_store::is_session_deleted(&to_sid) {
            return DeliverOutcome::Rejected {reason:"SESSION_DELETED".into()};
        }
        if let Err(reason)=super::archive_guard::check_delivery(&self.message) {
            return DeliverOutcome::Rejected {reason};
        }
        // Re-read durable identity after a network wait; an owner token keeps
        // a process alive but cannot authorize recreating a deleted Session.
        if self.birth_policy==SessionBirthPolicy::ExistingOnly
            &&crate::sidecar::runtime_identity::resolve_session_runtime_identity_full(&to_sid).is_none()
            && !self.manager.lock().is_ok_and(|state| state.session_has_owners_other_than(&to_sid, self.owner.as_ref())) {
            return DeliverOutcome::SessionNotFound;
        }
        if let Err(reason)=guard(){return DeliverOutcome::Rejected {reason};}
        self.message.network_return=reference;
        let app=app.clone();
        // Last local handoff: the original Inbox must finish its true ACK and
        // BackgroundCompletion transfer even if its network caller disappears.
        tauri::async_runtime::spawn(async move {
            let is_request = self.message.kind == InboxMessageKind::Request;
            let message_id = self.message.message_id.clone();
            let attached_delegation = if !network_handoff {
                let verified = self.delegation.as_ref().and_then(|delegation| {
                    let target_ws = self
                        .manager
                        .lock()
                        .ok()
                        .and_then(|state| state.session_owners_and_workspace(&to_sid))
                        .map(|(_, ws)| ws)?;
                    let target_team =
                        crate::im::config_store::project_agent_for_workspace(&target_ws)
                            .ok()
                            .flatten()?;
                    use crate::session_activity::InboxAuthority;
                    match delegation {
                        InboxAuthority::Request(grant) if is_request && target_team == grant.origin_team_agent_id => Some(delegation.clone()),
                        InboxAuthority::Receipt { team, .. } if !is_request && &target_team == team => Some(delegation.clone()),
                        _ => None,
                    }
                });
                if let Some(delegation) = verified {
                    self.manager.lock().ok().is_some_and(|mut state| {
                        state.register_session_delegation(
                            &to_sid,
                            self.process_generation,
                            message_id.clone(),
                            delegation,
                        )
                    })
                } else {
                    false
                }
            } else {
                false
            };
            let receipt = attached_delegation && !is_request;
            super::retirement::register(&self.manager, self.process_generation, &self.message);
            let has_goal_dep =
                super::no_action::target_has_pending_goal_dependency(&to_sid).await;
            let (outcome, merged) = release_lifecycle_and_submit_batch(
                &mut self.lifecycle,
                super::batcher::global_reply_batcher(),
                (self.port, self.process_generation),
                self.message.clone(),
                network_handoff,
                receipt,
                has_goal_dep,
            )
            .await;
            if is_request && !should_start_headless_completion(&outcome) {
                super::retirement::rejected(&self.message, self.process_generation);
            }
            if attached_delegation && (merged || !should_start_headless_completion(&outcome)) {
                if let Ok(mut state) = self.manager.lock() {
                    state.remove_session_delegation(&to_sid, self.process_generation, &message_id);
                }
            }
            start_headless_completion_if_admitted(&app,&self.manager,&to_sid,&outcome);
            if let Some(owner)=self.owner.take(){release_transient_owner(&self.manager,&to_sid,&owner).await;}
            self.lifecycle.take();outcome
        }).await.unwrap_or(DeliverOutcome::Unconfirmed {reason:"ADMISSION_UNCONFIRMED".into()})
    }
}
pub(crate) async fn prepare_existing_delivery(app:&AppHandle,manager:&ManagedSidecarManager,message:PendingInboxMessage,
    path:std::path::PathBuf)->Result<PreparedDelivery,DeliverOutcome> {
    prepare_delivery(app,manager,message,Some(path),SessionBirthPolicy::ExistingOnly,None,|session|
        crate::sidecar::runtime_identity::resolve_session_runtime_identity_full(session).is_some()).await
}
/// Deliver only into a Session whose Sidecar is already running. Unlike
/// `prepare_existing_delivery` it has no workspace path to resume from, so a
/// Session without a live process is `SessionNotFound` and is never woken. Used
/// by Task results that push back into a desktop chat: the chat being closed
/// is an answer, not a reason to start a process.
pub(crate) async fn prepare_live_only_delivery(app:&AppHandle,manager:&ManagedSidecarManager,message:PendingInboxMessage)
    ->Result<PreparedDelivery,DeliverOutcome> {
    prepare_delivery(app,manager,message,None,SessionBirthPolicy::ExistingOnly,None,|session|
        crate::sidecar::runtime_identity::resolve_session_runtime_identity_full(session).is_some()).await
}
async fn prepare_delivery<F:FnOnce(&str)->bool>(app:&AppHandle,manager:&ManagedSidecarManager,message:PendingInboxMessage,
    path:Option<std::path::PathBuf>,birth_policy:SessionBirthPolicy,delegation:Option<crate::session_activity::InboxAuthority>,metadata_exists:F)->Result<PreparedDelivery,DeliverOutcome> {
    let to_sid=message.to_session_id.clone();
    let lifecycle=std::sync::Arc::new(crate::sidecar::acquire_session_lifecycle(&[&to_sid]).await);
    if crate::employee_store::is_session_deleted(&to_sid) {
        return Err(DeliverOutcome::Rejected {reason:"SESSION_DELETED".into()});
    }
    if let Err(reason)=super::archive_guard::check_delivery(&message) {
        return Err(DeliverOutcome::Rejected {reason});
    }
    if !session_target_is_eligible(birth_policy,||manager.lock().is_ok_and(|state|state.session_has_owners(&to_sid))||metadata_exists(&to_sid)) {
        return Err(DeliverOutcome::SessionNotFound);
    }
    let owner=SidecarOwner::Agent(format!("inbox-deliver-{}",uuid::Uuid::new_v4()));
    // Install the RAII owner before an await that can be cancelled.
    let mut prepared=PreparedDelivery {message,manager:manager.clone(),port:0,process_generation:0,
        owner:Some(owner.clone()),lifecycle:Some(lifecycle.clone()),birth_policy,delegation};
    let healthy=manager.lock().ok().and_then(|mut state| {
        state.attach_owner_to_healthy_session(&to_sid,owner.clone()).map(|port|(port,state.generation_for(&to_sid).expect("attached live session")))
    });
    let (port,generation)=if let Some(binding)=healthy {binding}else {
        let path=path.ok_or(DeliverOutcome::SessionNotFound)?;
        let result=crate::sidecar::ensure_session_sidecar_with_runtime_identity_override_lifecycle_held(
            lifecycle,app.clone(),manager.clone(),to_sid,path,owner,None,None).await
            .map_err(|_|DeliverOutcome::DeliveryFailed {reason:"TARGET_PREPARATION_FAILED".into(), ambiguous:false})?;
        (result.port,result.generation)
    };
    prepared.port=port;prepared.process_generation=generation;
    Ok(prepared)
}

fn start_headless_completion_if_admitted(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    session_id: &str,
    outcome: &DeliverOutcome,
) {
    if !should_start_headless_completion(outcome) {
        return;
    }
    start_headless_completion(app_handle, manager, session_id);
}

fn should_start_headless_completion(outcome: &DeliverOutcome) -> bool {
    matches!(
        outcome,
        DeliverOutcome::Delivered { .. } | DeliverOutcome::Unconfirmed { .. }
    )
}

fn start_headless_completion(
    app_handle: &AppHandle,
    manager: &ManagedSidecarManager,
    session_id: &str,
) -> bool {
    match crate::sidecar::start_headless_background_completion(app_handle, manager, session_id) {
        Ok(result) => {
            ulog_info!(
                "[inbox] headless BackgroundCompletion for {} started={}",
                session_id,
                result.started
            );
            result.started
        }
        Err(e) => {
            ulog_error!(
                "[inbox] failed to start headless BackgroundCompletion for {}: {}",
                session_id,
                e
            );
            false
        }
    }
}

/// Release the transient inbox-delivery owner. Idempotent — no-op if the
/// sidecar was already torn down or the owner was never inserted.
async fn release_transient_owner(
    manager: &ManagedSidecarManager,
    session_id: &str,
    owner: &SidecarOwner,
) {
    match crate::sidecar::release_session_sidecar(manager, session_id, owner).await {
        Ok(stopped) => {
            ulog_info!(
                "[inbox] released transient owner for {}; sidecar_stopped={}",
                session_id,
                stopped
            );
        }
        Err(e) => {
            ulog_warn!(
                "[inbox] cannot release transient owner for {}: {}",
                session_id,
                e
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fresh_start_request_uses_the_camel_case_management_contract() {
        let request = FreshSessionStartRequest {
            result_mode: None,
            agent_id: "agent-1".to_string(),
            workspace_path: "/workspace".to_string(),
            from_session_id: Some("source-session".to_string()),
            source_kind: InboxSourceKind::InternalSession,
            from_label: "Source Agent".to_string(),
            prompt: "Review this".to_string(),
            reply_back: true,
            title: None,
            model: None,
            reasoning_effort: None,
        };

        assert_eq!(
            serde_json::to_value(request).unwrap(),
            serde_json::json!({
                "agentId": "agent-1",
                "workspacePath": "/workspace",
                "fromSessionId": "source-session",
                "sourceKind": "internal-session",
                "fromLabel": "Source Agent",
                "prompt": "Review this",
                "replyBack": true,
            })
        );
    }

    #[test]
    fn fresh_start_request_serializes_optional_session_overrides() {
        let request = FreshSessionStartRequest {
            result_mode: Some(crate::inbox::types::InboxResultMode::Receipt),
            agent_id: "agent-1".to_string(),
            workspace_path: "/workspace".to_string(),
            from_session_id: Some("source-session".to_string()),
            source_kind: InboxSourceKind::InternalSession,
            from_label: "Source Agent".to_string(),
            prompt: "Review this".to_string(),
            reply_back: true,
            title: Some("Gemini 员工四号".to_string()),
            model: Some("gemini-4-neon".to_string()),
            reasoning_effort: Some("high".to_string()),
        };

        assert_eq!(
            serde_json::to_value(request).unwrap(),
            serde_json::json!({
                "agentId": "agent-1",
                "workspacePath": "/workspace",
                "fromSessionId": "source-session",
                "sourceKind": "internal-session",
                "fromLabel": "Source Agent",
                "prompt": "Review this",
                "replyBack": true,
                "title": "Gemini 员工四号",
                "model": "gemini-4-neon",
                "reasoningEffort": "high",
                "resultMode": "receipt",
            })
        );
    }

    #[test]
    fn fresh_external_start_has_no_source_session_or_reply_channel() {
        let request = FreshSessionStartRequest {
            result_mode: None,
            agent_id: "agent-1".to_string(),
            workspace_path: "/workspace".to_string(),
            from_session_id: None,
            source_kind: InboxSourceKind::ExternalCli,
            from_label: "External CLI".to_string(),
            prompt: "Review this".to_string(),
            reply_back: false,
            title: None,
            model: None,
            reasoning_effort: None,
        };

        assert_eq!(
            serde_json::to_value(request).unwrap(),
            serde_json::json!({
                "agentId": "agent-1",
                "workspacePath": "/workspace",
                "sourceKind": "external-cli",
                "fromLabel": "External CLI",
                "prompt": "Review this",
                "replyBack": false,
            })
        );
    }

    #[test]
    fn fresh_start_outcome_keeps_receipt_ids_for_unconfirmed_admission() {
        let outcome = FreshSessionStartOutcome {
            status: "unconfirmed".to_string(),
            agent_id: "agent-1".to_string(),
            session_id: "fresh-session".to_string(),
            message_id: "message-1".to_string(),
            reply_back: true,
            title: None,
            model: None,
            reasoning_effort: None,
            reason: Some("ACK lost".to_string()),
        };

        let value = serde_json::to_value(outcome).unwrap();
        assert_eq!(value["status"], "unconfirmed");
        assert_eq!(value["agentId"], "agent-1");
        assert_eq!(value["sessionId"], "fresh-session");
        assert_eq!(value["messageId"], "message-1");
        assert_eq!(value["replyBack"], true);
        assert_eq!(value["reason"], "ACK lost");
    }

    #[test]
    fn explicit_target_rejection_is_distinct_from_ack_loss() {
        let parsed: FreshStartTargetResponse = serde_json::from_value(serde_json::json!({
            "accepted": false,
            "reason": "runtime rejected dispatch"
        }))
        .unwrap();

        assert_eq!(parsed.accepted, Some(false));
        assert_eq!(parsed.reason.as_deref(), Some("runtime rejected dispatch"));

        let message =
            PendingInboxMessage::new_external_request("target".to_string(), "work".to_string());
        assert!(matches!(
            drain_ack_outcome(
                &message,
                409,
                Ok(DrainResponse {
                    accepted: false,
                    reason: Some("runtime rejected dispatch".to_string()),
                }),
            ),
            DeliverOutcome::Rejected { reason }
                if reason == "runtime rejected dispatch"
        ));
        assert!(matches!(
            drain_ack_outcome(&message, 200, Err("invalid body".to_string())),
            DeliverOutcome::Unconfirmed { .. }
        ));
    }

    #[test]
    fn target_can_return_unconfirmed_admission_as_json_null() {
        let parsed: FreshStartTargetResponse = serde_json::from_value(serde_json::json!({
            "accepted": null,
            "unconfirmed": true,
            "reason": "termination could not be confirmed"
        }))
        .unwrap();

        assert_eq!(parsed.accepted, None);
        assert_eq!(
            parsed.reason.as_deref(),
            Some("termination could not be confirmed")
        );
    }

    #[test]
    fn only_external_cli_delivery_ambiguity_uses_unconfirmed_outcome() {
        let external =
            PendingInboxMessage::new_external_request("target".to_string(), "work".to_string());
        assert!(matches!(
            ambiguous_delivery_outcome(&external, "ack lost".to_string()),
            DeliverOutcome::Unconfirmed { .. }
        ));

        let internal = PendingInboxMessage::new_request(
            "source".to_string(),
            "Source".to_string(),
            "target".to_string(),
            "work".to_string(),
            true,
        );
        assert!(matches!(
            ambiguous_delivery_outcome(&internal, "ack lost".to_string()),
            DeliverOutcome::DeliveryFailed { ambiguous: true, .. }
        ));
        assert!(should_start_headless_completion(
            &DeliverOutcome::Unconfirmed {
                reason: "ack lost".to_string()
            }
        ));
        assert!(!should_start_headless_completion(
            &DeliverOutcome::Rejected {
                reason: "busy".to_string()
            }
        ));
    }

    #[tokio::test]
    async fn channel_handoff_lost_or_malformed_ack_remains_unknown() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        for response in [None, Some(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nbad".as_slice())] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = tauri::async_runtime::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut bytes = Vec::new();
                loop {
                    let mut buffer = [0; 4096];
                    let read = stream.read(&mut buffer).await.unwrap();
                    if read == 0 { break; }
                    bytes.extend_from_slice(&buffer[..read]);
                    if let Some(header_end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&bytes[..header_end]).to_lowercase();
                        let length: usize = headers.lines().find_map(|line| line.strip_prefix("content-length: ")).unwrap().parse().unwrap();
                        if bytes.len() >= header_end + 4 + length { break; }
                    }
                }
                assert!(String::from_utf8_lossy(&bytes).contains("channelHandoff"));
                if let Some(response) = response { stream.write_all(response).await.unwrap(); }
            });
            let mut message = PendingInboxMessage::new_request("source".into(), "Source".into(), "target".into(), "payload".into(), false);
            message.session_event = Some(serde_json::json!({"type":"send.request","channelHandoff":{"context":"context"}}));
            let outcome = http_post_drain(port, &message, false, false, &mut false).await;
            assert!(matches!(outcome, DeliverOutcome::Unconfirmed { .. }));
            assert!(should_start_headless_completion(&outcome));
            assert!(matches!(drain_ack_outcome(&message, 409, Ok(DrainResponse {accepted:false,reason:None})), DeliverOutcome::Rejected {..}));
            server.await.unwrap();
        }
    }

    #[test]
    fn network_handoff_ack_loss_is_unknown_for_internal_reply_and_no_reply() {
        for reply_back in [false,true] {
            let message=PendingInboxMessage::new_request("source".into(),"Source".into(),"target".into(),"work".into(),reply_back);
            assert!(matches!(drain_ack_outcome_for_handoff(&message,200,Err("ACK lost".into()),true),DeliverOutcome::Unconfirmed {..}));
            assert!(matches!(drain_ack_outcome_for_handoff(&message,200,Ok(DrainResponse {accepted:false,reason:Some("busy".into())}),true),DeliverOutcome::Rejected {..}));
            assert!(matches!(drain_ack_outcome_for_handoff(&message,200,Ok(DrainResponse {accepted:true,reason:None}),true),DeliverOutcome::Delivered {..}));
        }
    }

    #[test]
    fn existing_only_delivery_never_turns_a_missing_session_into_birth_authority() {
        assert!(!session_target_is_eligible(
            SessionBirthPolicy::ExistingOnly,
            || false
        ));
        assert!(session_target_is_eligible(
            SessionBirthPolicy::ExistingOnly,
            || true
        ));

        let birth_probe_called = std::cell::Cell::new(false);
        assert!(session_target_is_eligible(
            SessionBirthPolicy::AllowBirth,
            || {
                birth_probe_called.set(true);
                false
            }
        ));
        assert!(!birth_probe_called.get());
    }

    #[test]
    fn drain_ack_requires_an_explicit_boolean_accepted_field() {
        assert!(matches!(
            drain_outcome(
                "message-1",
                serde_json::from_value::<DrainResponse>(serde_json::json!({ "accepted": true }))
                    .map_err(|error| error.to_string()),
            ),
            DeliverOutcome::Delivered { .. }
        ));
        assert!(matches!(
            drain_outcome(
                "message-1",
                serde_json::from_value::<DrainResponse>(serde_json::json!({ "success": true }))
                    .map_err(|error| error.to_string()),
            ),
            DeliverOutcome::DeliveryFailed { ambiguous: true, .. }
        ));
    }

    #[test]
    fn reqwest_send_error_classification_is_positive_not_prefix_based() {
        assert!(!send_error_flags_are_ambiguous(true, false));
        assert!(!send_error_flags_are_ambiguous(false, true));
        assert!(!send_error_flags_are_ambiguous(true, true));
        assert!(send_error_flags_are_ambiguous(false, false));
    }

    #[test]
    fn definite_and_ambiguous_delivery_failures_are_structurally_distinct() {
        let message = PendingInboxMessage::new_request(
            "source".to_string(),
            "Source".to_string(),
            "target".to_string(),
            "work".to_string(),
            true,
        );
        let rejection = drain_ack_outcome(&message, 401, Err("unauthorized body".to_string()));
        assert!(matches!(
            rejection,
            DeliverOutcome::DeliveryFailed { ambiguous: false, .. }
        ));
        let lost_ack = drain_ack_outcome(&message, 200, Err("body lost".to_string()));
        assert!(matches!(
            lost_ack,
            DeliverOutcome::DeliveryFailed { ambiguous: true, .. }
        ));
        let server_failure = drain_ack_outcome(&message, 503, Err("unavailable body".to_string()));
        assert!(matches!(
            server_failure,
            DeliverOutcome::DeliveryFailed { ambiguous: true, .. }
        ));

        let legacy: DeliverOutcome = serde_json::from_value(serde_json::json!({
            "status": "delivery_failed",
            "reason": "legacy sender"
        }))
        .unwrap();
        assert!(matches!(
            legacy,
            DeliverOutcome::DeliveryFailed { ambiguous: false, .. }
        ));
        let serialized = serde_json::to_value(DeliverOutcome::DeliveryFailed {
            reason: "connection refused".to_string(),
            ambiguous: false,
        })
        .unwrap();
        assert_eq!(serialized["ambiguous"], serde_json::Value::Bool(false));
    }

    #[tokio::test]
    async fn iss049_w1b_short_window_batching_merges_multiple_replies_into_one_drain_post() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use axum::{routing::post, Json, Router};

        let post_count = Arc::new(AtomicUsize::new(0));
        let msg_count = Arc::new(AtomicUsize::new(0));
        let pc = post_count.clone();
        let mc = msg_count.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/inbox/drain",
            post(move |Json(body): Json<serde_json::Value>| {
                let pc = pc.clone();
                let mc = mc.clone();
                async move {
                    pc.fetch_add(1, Ordering::SeqCst);
                    let n = body["messages"].as_array().map(|a| a.len()).unwrap_or(0);
                    assert_eq!(n, 1, "each drain POST must carry exactly 1 message for per-message ACK");
                    mc.fetch_add(n, Ordering::SeqCst);
                    Json(serde_json::json!({ "accepted": true }))
                }
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 80,
                max_wait_ms: 300,
                max_batch: 20,
            },
        );
        let mut handles = Vec::new();
        for idx in 0..3 {
            let b = batcher.clone();
            handles.push(tauri::async_runtime::spawn(async move {
                let mut msg = PendingInboxMessage::new_reply(
                    format!("worker-{idx}"),
                    format!("Worker {idx}"),
                    "parent-session".into(),
                    format!("ok {idx}"),
                    format!("req-{idx}"),
                );
                msg.session_event = Some(serde_json::json!({
                    "version": 1,
                    "type": "send.result",
                    "eventId": msg.message_id,
                    "requestEventId": format!("req-{idx}"),
                    "sourceSessionId": format!("worker-{idx}"),
                    "targetSessionId": "parent-session",
                    "status": "ok",
                    "payload": format!("ok {idx}"),
                }));
                let (outcome, _) = b.submit(port, 1, msg, false, false, false).await;
                assert!(matches!(outcome, DeliverOutcome::Delivered { .. }));
            }));
        }
        // During the quiet window (after 25ms < 80ms), 0 HTTP posts have been sent yet.
        tokio::time::sleep(Duration::from_millis(25)).await;
        assert_eq!(
            post_count.load(Ordering::SeqCst),
            0,
            "replies must be held during quiet window with 0 HTTP wakes"
        );
        for h in handles {
            h.await.unwrap();
        }
        server.abort();
        assert_eq!(msg_count.load(Ordering::SeqCst), 3);
        assert_eq!(post_count.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn iss049_w1b_direct_request_and_error_preempt_pending_batch_in_order() {
        use std::sync::{Arc, Mutex};
        use axum::{routing::post, Json, Router};

        let batches: Arc<Mutex<Vec<Vec<String>>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = batches.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/inbox/drain",
            post(move |Json(body): Json<serde_json::Value>| {
                let recorded = recorded.clone();
                async move {
                    let ids = body["messages"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|m| m["text"].as_str().unwrap_or_default().to_string())
                        .collect::<Vec<_>>();
                    recorded.lock().unwrap().push(ids);
                    Json(serde_json::json!({ "accepted": true }))
                }
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 2000,
                max_wait_ms: 5000,
                max_batch: 20,
            },
        );

        let b1 = batcher.clone();
        let h1 = tauri::async_runtime::spawn(async move {
            let mut reply = PendingInboxMessage::new_reply(
                "w1".into(),
                "W1".into(),
                "parent-order".into(),
                "reply-1".into(),
                "req-1".into(),
            );
            reply.session_event = Some(serde_json::json!({
                "type": "send.result",
                "status": "ok",
                "targetSessionId": "parent-order",
            }));
            b1.submit(port, 1, reply, false, false, false).await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;

        // A direct send.request (reply_back=true) MUST flush reply-1 first, then deliver itself immediately.
        let req = PendingInboxMessage::new_request(
            "caller".into(),
            "Caller".into(),
            "parent-order".into(),
            "urgent-request".into(),
            true,
        );
        let (req_outcome, _) = batcher.submit(port, 1, req, false, false, false).await;
        assert!(matches!(req_outcome, DeliverOutcome::Delivered { .. }));
        let (r1_outcome, _) = h1.await.unwrap();
        assert!(matches!(r1_outcome, DeliverOutcome::Delivered { .. }));

        // Error reply and Goal-dependency reply MUST also bypass short window immediately.
        let mut err_reply = PendingInboxMessage::new_reply(
            "w2".into(),
            "W2".into(),
            "parent-order".into(),
            "[ERROR E_FAIL] boom".into(),
            "req-2".into(),
        );
        err_reply.session_event = Some(serde_json::json!({
            "type": "send.result",
            "status": "error",
            "terminalStatus": "error",
        }));
        let (err_outcome, _) = batcher.submit(port, 1, err_reply, false, false, false).await;
        assert!(matches!(err_outcome, DeliverOutcome::Delivered { .. }));

        let goal_reply = PendingInboxMessage::new_reply(
            "w3".into(),
            "W3".into(),
            "parent-order".into(),
            "goal-dep-reply".into(),
            "req-3".into(),
        );
        let (goal_outcome, _) = batcher.submit(port, 1, goal_reply, false, false, true).await;
        assert!(matches!(goal_outcome, DeliverOutcome::Delivered { .. }));

        server.abort();
        let captured = batches.lock().unwrap().clone();
        assert_eq!(
            captured,
            vec![
                vec!["reply-1".to_string()],
                vec!["urgent-request".to_string()],
                vec!["[ERROR E_FAIL] boom".to_string()],
                vec!["goal-dep-reply".to_string()],
            ]
        );
    }

    #[test]
    fn iss049_w1b_large_internal_reply_defaults_to_short_receipt_ref_offload() {
        let dir = tempfile::tempdir().unwrap();
        let large_body = "A".repeat(2400);
        let mut msg = PendingInboxMessage::new_reply(
            "worker-1".into(),
            "Worker 1".into(),
            "parent-1".into(),
            large_body.clone(),
            "req-1".into(),
        );
        let ref_path = super::super::offload::maybe_offload_internal_reply(
            dir.path(),
            &mut msg,
            None,
            super::super::offload::DEFAULT_INLINE_REPLY_MAX_BYTES,
        )
        .expect("expected >1500B internal reply to offload");
        assert_eq!(std::fs::read_to_string(&ref_path).unwrap(), large_body);
        assert!(
            msg.text.contains("[SHORT RECEIPT — full content saved to ref]")
                && msg.text.len() <= 1500,
            "expected >1500B internal reply to be offloaded to short receipt, got {} bytes",
            msg.text.len()
        );
    }

    #[tokio::test]
    async fn iss049_w1b_explicit_no_action_ack_triggers_zero_drain_wakes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use axum::{routing::post, Json, Router};

        let post_count = Arc::new(AtomicUsize::new(0));
        let pc = post_count.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/inbox/drain",
            post(move |Json(_body): Json<serde_json::Value>| {
                let pc = pc.clone();
                async move {
                    pc.fetch_add(1, Ordering::SeqCst);
                    Json(serde_json::json!({ "accepted": true }))
                }
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut msg = PendingInboxMessage::new_reply(
            "worker-1".into(),
            "Worker 1".into(),
            "parent-1".into(),
            "<NO_REPLY>".into(),
            "req-no-action".into(),
        );
        msg.session_event = Some(serde_json::json!({
            "version": 1,
            "type": "send.result",
            "eventId": msg.message_id,
            "requestEventId": "req-no-action",
            "sourceSessionId": "worker-1",
            "targetSessionId": "parent-1",
            "status": "ok",
            "noAction": true,
            "payload": "<NO_REPLY>",
        }));
        if !super::super::no_action::should_silence_no_action(&msg, false) {
            let mut merged = false;
            let _ = http_post_drain(port, &msg, false, false, &mut merged).await;
        }
        assert_eq!(
            post_count.load(Ordering::SeqCst),
            0,
            "expected explicit noAction ok reply to silence without waking target"
        );

        // With error status, even noAction=true MUST wake target!
        let mut err_msg = msg.clone();
        err_msg.session_event = Some(serde_json::json!({
            "version": 1,
            "type": "send.result",
            "status": "error",
            "noAction": true,
            "payload": "failed",
        }));
        if !super::super::no_action::should_silence_no_action(&err_msg, false) {
            let mut merged = false;
            let _ = http_post_drain(port, &err_msg, false, false, &mut merged).await;
        }
        assert_eq!(
            post_count.load(Ordering::SeqCst),
            1,
            "error reply with noAction=true must still wake target"
        );

        // With active Goal dependency, even ok noAction=true MUST wake target!
        if !super::super::no_action::should_silence_no_action(&msg, true) {
            let mut merged = false;
            let _ = http_post_drain(port, &msg, false, false, &mut merged).await;
        }
        assert_eq!(
            post_count.load(Ordering::SeqCst),
            2,
            "ok reply with pending Goal dependency must still wake target"
        );
        server.abort();
    }

    #[tokio::test]
    async fn rework_p1_2_batch_partial_rejection_never_marks_rejected_message_delivered() {
        use axum::{http::StatusCode, routing::post, Json, Router};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        // Mirrors Node `drain-handler.ts:377-381`: if a single POST contains multiple
        // messages and at least one succeeds, Node returns 200 `{ accepted: true }`!
        // Only when each message is sent as its own `messages.length == 1` request does
        // the rejected message receive its own `409 { accepted: false, reason: "Queue full" }`.
        let app = Router::new().route(
            "/api/inbox/drain",
            post(|Json(body): Json<serde_json::Value>| async move {
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                let mut accepted_any = false;
                let mut reject_reason: Option<String> = None;
                for m in &msgs {
                    if m["text"].as_str() == Some("reject-me") {
                        reject_reason = Some("Queue full".to_string());
                    } else {
                        accepted_any = true;
                    }
                }
                if accepted_any {
                    (StatusCode::OK, Json(serde_json::json!({ "accepted": true })))
                } else {
                    (
                        StatusCode::CONFLICT,
                        Json(serde_json::json!({
                            "accepted": false,
                            "reason": reject_reason.unwrap_or_else(|| "rejected".into())
                        })),
                    )
                }
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 40,
                max_wait_ms: 200,
                max_batch: 20,
            },
        );
        let texts = ["ok-1", "reject-me", "ok-3"];
        let mut handles = Vec::new();
        for (idx, text) in texts.iter().enumerate() {
            let b = batcher.clone();
            let text = (*text).to_string();
            handles.push(tauri::async_runtime::spawn(async move {
                let mut msg = PendingInboxMessage::new_reply(
                    format!("worker-{idx}"),
                    format!("Worker {idx}"),
                    "parent-partial".into(),
                    text.clone(),
                    format!("req-{idx}"),
                );
                msg.session_event = Some(serde_json::json!({
                    "version": 1,
                    "type": "send.result",
                    "targetSessionId": "parent-partial",
                    "status": "ok",
                    "payload": text,
                }));
                b.submit(port, 1, msg, false, false, false).await.0
            }));
        }
        let mut outcomes = Vec::new();
        for h in handles {
            outcomes.push(h.await.unwrap());
        }
        server.abort();
        assert!(matches!(outcomes[0], DeliverOutcome::Delivered { .. }));
        assert!(
            matches!(&outcomes[1], DeliverOutcome::Rejected { reason } if reason == "Queue full"),
            "rejected message in batch must remain Rejected, got {:?}",
            outcomes[1]
        );
        assert!(matches!(outcomes[2], DeliverOutcome::Delivered { .. }));
    }

    #[tokio::test]
    async fn rework_p2_1_stale_bucket_timer_does_not_flush_newer_bucket_early() {
        use std::sync::{Arc, Mutex};
        use axum::{routing::post, Json, Router};

        let flushed_at: Arc<Mutex<Vec<(String, std::time::Instant)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let rec = flushed_at.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/inbox/drain",
            post(move |Json(body): Json<serde_json::Value>| {
                let rec = rec.clone();
                async move {
                    let now = std::time::Instant::now();
                    for m in body["messages"].as_array().cloned().unwrap_or_default() {
                        rec.lock()
                            .unwrap()
                            .push((m["text"].as_str().unwrap_or_default().to_string(), now));
                    }
                    Json(serde_json::json!({ "accepted": true }))
                }
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 120,
                max_wait_ms: 500,
                max_batch: 20,
            },
        );
        // Bucket A enters at t=0 (timer fires around t=120ms).
        let b1 = batcher.clone();
        let h_a = tauri::async_runtime::spawn(async move {
            let mut msg = PendingInboxMessage::new_reply(
                "w1".into(),
                "W1".into(),
                "target-stale".into(),
                "bucket-A".into(),
                "r-a".into(),
            );
            msg.session_event = Some(serde_json::json!({
                "type": "send.result",
                "targetSessionId": "target-stale",
                "status": "ok"
            }));
            b1.submit(port, 1, msg, false, false, false).await
        });
        tokio::time::sleep(Duration::from_millis(25)).await;
        // Direct request preempts and flushes bucket A at ~t=25ms.
        let req = PendingInboxMessage::new_request(
            "caller".into(),
            "Caller".into(),
            "target-stale".into(),
            "direct-preempt".into(),
            true,
        );
        let _ = batcher.submit(port, 1, req, false, false, false).await;
        let _ = h_a.await.unwrap();

        // Wait until ~t=85ms, then enqueue Bucket B (version resets to 1; its own quiet_ms is 120ms).
        tokio::time::sleep(Duration::from_millis(60)).await;
        let b_start = std::time::Instant::now();
        let b2 = batcher.clone();
        let h_b = tauri::async_runtime::spawn(async move {
            let mut msg = PendingInboxMessage::new_reply(
                "w2".into(),
                "W2".into(),
                "target-stale".into(),
                "bucket-B".into(),
                "r-b".into(),
            );
            msg.session_event = Some(serde_json::json!({
                "type": "send.result",
                "targetSessionId": "target-stale",
                "status": "ok"
            }));
            b2.submit(port, 1, msg, false, false, false).await
        });
        let _ = h_b.await.unwrap();
        server.abort();

        let b_elapsed = flushed_at
            .lock()
            .unwrap()
            .iter()
            .find(|(t, _)| t == "bucket-B")
            .map(|(_, ts)| ts.saturating_duration_since(b_start))
            .expect("bucket-B should have flushed");
        assert!(
            b_elapsed >= Duration::from_millis(90),
            "stale timer from bucket A flushed bucket B early after {:?}",
            b_elapsed
        );
    }

    #[tokio::test]
    async fn rework_p1_1_task_result_event_must_not_enter_reply_batcher() {
        use axum::{routing::post, Json, Router};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/inbox/drain",
            post(|| async { Json(serde_json::json!({ "accepted": true })) }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 10_000,
                max_wait_ms: 20_000,
                max_batch: 20,
            },
        );
        let mut task_evt = PendingInboxMessage::new_request(
            "task-runner".into(),
            "Task".into(),
            "parent-task".into(),
            "task done".into(),
            false,
        );
        task_evt.kind = InboxMessageKind::Event;
        task_evt.session_event = Some(serde_json::json!({
            "type": "task.result",
            "targetSessionId": "parent-task",
            "status": "ok"
        }));
        let started = std::time::Instant::now();
        let (outcome, _) = batcher.submit(port, 1, task_evt, false, false, false).await;
        server.abort();
        assert!(matches!(outcome, DeliverOutcome::Delivered { .. }));
        assert!(
            started.elapsed() < Duration::from_millis(4500),
            "task.result event must stay Direct (never wait for 10s quiet window), waited {:?}",
            started.elapsed()
        );
    }

    #[tokio::test]
    async fn rework_p1_1_released_lifecycle_allows_concurrent_batch_and_direct_preempt() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{Arc, Mutex};
        use axum::{routing::post, Json, Router};

        let received: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let rec = received.clone();
        let post_count = Arc::new(AtomicUsize::new(0));
        let pc = post_count.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = Router::new().route(
            "/api/inbox/drain",
            post(move |Json(body): Json<serde_json::Value>| {
                let rec = rec.clone();
                let pc = pc.clone();
                async move {
                    pc.fetch_add(1, Ordering::SeqCst);
                    for m in body["messages"].as_array().cloned().unwrap_or_default() {
                        rec.lock()
                            .unwrap()
                            .push(m["text"].as_str().unwrap_or_default().to_string());
                    }
                    Json(serde_json::json!({ "accepted": true }))
                }
            }),
        );
        let server = tauri::async_runtime::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        // Part A: verify two concurrent replies routed through the production
        // `release_lifecycle_and_submit_batch` helper release their lifecycle
        // locks before waiting and batch together (0 HTTP posts during window,
        // then both flushed together).
        let short_batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 120,
                max_wait_ms: 400,
                max_batch: 20,
            },
        );
        let batch_target = format!("sess-lifecycle-batch-{}", uuid::Uuid::new_v4());
        let sb1 = short_batcher.clone();
        let bt1 = batch_target.clone();
        let hb1 = tauri::async_runtime::spawn(async move {
            let mut lc = Some(Arc::new(crate::sidecar::acquire_session_lifecycle(&[&bt1]).await));
            let mut m = PendingInboxMessage::new_reply("w1".into(), "W1".into(), bt1.clone(), "batch-1".into(), "q1".into());
            m.session_event = Some(serde_json::json!({"type":"send.result","targetSessionId":bt1,"status":"ok"}));
            let res = release_lifecycle_and_submit_batch(&mut lc, &sb1, (port, 1), m, false, false, false).await;
            assert!(lc.is_none(), "production helper must release lifecycle lock");
            res
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        let sb2 = short_batcher.clone();
        let bt2 = batch_target.clone();
        let hb2 = tauri::async_runtime::spawn(async move {
            let mut lc = Some(Arc::new(crate::sidecar::acquire_session_lifecycle(&[&bt2]).await));
            let mut m = PendingInboxMessage::new_reply("w2".into(), "W2".into(), bt2.clone(), "batch-2".into(), "q2".into());
            m.session_event = Some(serde_json::json!({"type":"send.result","targetSessionId":bt2,"status":"ok"}));
            let res = release_lifecycle_and_submit_batch(&mut lc, &sb2, (port, 1), m, false, false, false).await;
            assert!(lc.is_none(), "production helper must release lifecycle lock");
            res
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(
            post_count.load(Ordering::SeqCst),
            0,
            "both concurrent replies must be held in the quiet window with 0 HTTP wakes"
        );
        assert!(matches!(hb1.await.unwrap().0, DeliverOutcome::Delivered { .. }));
        assert!(matches!(hb2.await.unwrap().0, DeliverOutcome::Delivered { .. }));
        assert_eq!(post_count.load(Ordering::SeqCst), 2);

        // Part B: Direct urgent request preempts a 10s quiet window immediately via
        // the same production `release_lifecycle_and_submit_batch` helper.
        received.lock().unwrap().clear();
        let long_batcher = super::super::batcher::ReplyBatcher::with_http_transport(
            super::super::batcher::BatcherConfig {
                quiet_ms: 10_000,
                max_wait_ms: 20_000,
                max_batch: 20,
            },
        );
        let target = format!("sess-lifecycle-preempt-{}", uuid::Uuid::new_v4());
        let b1 = long_batcher.clone();
        let t1 = target.clone();
        let h1 = tauri::async_runtime::spawn(async move {
            let mut lc = Some(Arc::new(crate::sidecar::acquire_session_lifecycle(&[&t1]).await));
            let mut m = PendingInboxMessage::new_reply("w1".into(), "W1".into(), t1.clone(), "r1".into(), "q1".into());
            m.session_event = Some(serde_json::json!({"type":"send.result","targetSessionId":t1,"status":"ok"}));
            let res = release_lifecycle_and_submit_batch(&mut lc, &b1, (port, 1), m, false, false, false).await;
            assert!(lc.is_none());
            res
        });
        tokio::time::sleep(Duration::from_millis(30)).await;

        let started = std::time::Instant::now();
        let mut lc2 = Some(Arc::new(crate::sidecar::acquire_session_lifecycle(&[&target]).await));
        let req = PendingInboxMessage::new_request("caller".into(), "C".into(), target.clone(), "direct-now".into(), true);
        let (outcome, _) =
            release_lifecycle_and_submit_batch(&mut lc2, &long_batcher, (port, 1), req, false, false, false)
                .await;
        assert!(lc2.is_none());
        let _ = h1.await.unwrap();
        server.abort();

        assert!(matches!(outcome, DeliverOutcome::Delivered { .. }));
        assert!(
            started.elapsed() < Duration::from_millis(4500),
            "direct request must preempt without waiting for 10s quiet window, elapsed {:?}",
            started.elapsed()
        );
        let log = received.lock().unwrap().clone();
        assert_eq!(log, vec!["r1".to_string(), "direct-now".to_string()]);
    }

    #[test]
    fn rework_p2_2_silent_no_action_rejected_for_deleted_and_archived_session() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("employees.json"),
            r#"{"version":1,"employees":[{"id":"emp-1","teamAgentId":"team-1","name":"E","activeSessionId":"s-new","archivedSessionIds":["s-old"],"createdAt":1,"updatedAt":1}],"deletedEmployeeIds":[],"deletedSessionIds":["s-del"]}"#,
        )
        .unwrap();

        let mut deleted_reply = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "s-del".into(),
            "<NO_REPLY>".into(),
            "req-del".into(),
        );
        deleted_reply.session_event = Some(serde_json::json!({
            "type": "send.result",
            "status": "ok",
            "noAction": true,
        }));
        assert!(super::super::no_action::passes_sync_no_action_gates(&deleted_reply));
        assert_eq!(
            super::super::no_action::check_silence_admission_in_dir(&deleted_reply, dir.path()),
            Err("SESSION_DELETED".to_string())
        );

        let mut archived_reply = deleted_reply.clone();
        archived_reply.to_session_id = "s-old".into();
        assert_eq!(
            super::super::no_action::check_silence_admission_in_dir(&archived_reply, dir.path()),
            Err("SESSION_ARCHIVED".to_string())
        );
    }
}
