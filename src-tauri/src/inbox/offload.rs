//! Default `Ref/Receipt` offload for oversized internal cross-session replies
//! and durable `resultMode` persistence in `inbox-requests/*.json` (#145-W1B).

use std::io::Write;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::{ulog_info, ulog_warn};

use super::types::{InboxMessageKind, InboxResultMode, InboxSourceKind, PendingInboxMessage};

/// Default inline UTF-8 byte budget for internal cross-session replies
/// (aligned with ISS-045 <= 1.5 KB receipt budget).
pub const DEFAULT_INLINE_REPLY_MAX_BYTES: usize = 1500;

pub const SHORT_RECEIPT_HEADER: &str = "[SHORT RECEIPT — full content saved to ref]";
const LONG_REPLY_HEADER: &str = "[LONG REPLY — full content saved to ref]";

/// Persisted `inbox-requests/*.json` record view with explicit `resultMode`
/// while preserving any extra fields written by TypeScript or Rust callers.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedInboxRequestRecord {
    pub version: u32,
    pub message_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_session_id: Option<String>,
    pub to_session_id: String,
    #[serde(default)]
    pub source_kind: InboxSourceKind,
    #[serde(default)]
    pub reply_back: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_mode: Option<InboxResultMode>,
    #[serde(default)]
    pub state: String,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

fn safe_request_file_path(data_dir: &Path, id: &str) -> PathBuf {
    let name = if (1..=160).contains(&id.len())
        && id != "."
        && id != ".."
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        id.to_string()
    } else {
        format!(
            "msg-{}",
            &format!("{:x}", Sha256::digest(id.as_bytes()))[..24]
        )
    };
    data_dir.join("inbox-requests").join(format!("{name}.json"))
}

fn parse_result_mode_str(raw: &str) -> Option<InboxResultMode> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "full" => Some(InboxResultMode::Full),
        "ref" => Some(InboxResultMode::Ref),
        "receipt" => Some(InboxResultMode::Receipt),
        _ => None,
    }
}

fn event_result_mode(message: &PendingInboxMessage) -> Option<InboxResultMode> {
    message
        .session_event
        .as_ref()
        .and_then(|event| event.get("resultMode").or_else(|| event.get("result_mode")))
        .and_then(Value::as_str)
        .and_then(parse_result_mode_str)
}

/// Resolve the effective `InboxResultMode` for a request.
/// Remote returns and external CLI requests default to `Full`; internal
/// cross-session requests default to `Receipt` unless explicitly overridden.
pub fn resolve_effective_result_mode(
    request: &PendingInboxMessage,
    explicit_mode: Option<InboxResultMode>,
) -> InboxResultMode {
    if let Some(mode) = explicit_mode.or_else(|| event_result_mode(request)) {
        return mode;
    }
    if request.source_kind == InboxSourceKind::InternalSession && request.network_return.is_none() {
        InboxResultMode::Receipt
    } else {
        InboxResultMode::Full
    }
}

/// Persist `resultMode` into `<data_dir>/inbox-requests/<id>.json` atomically.
/// Preserves existing fields if the request record already exists on disk.
pub fn persist_request_result_mode(
    data_dir: &Path,
    request: &PendingInboxMessage,
    explicit_mode: Option<InboxResultMode>,
) -> std::io::Result<InboxResultMode> {
    let mode = resolve_effective_result_mode(request, explicit_mode);
    let dir = data_dir.join("inbox-requests");
    std::fs::create_dir_all(&dir)?;
    let target_path = safe_request_file_path(data_dir, &request.message_id);
    let now = chrono::Utc::now().timestamp_millis();

    let mut row = if target_path.try_exists()? {
        match std::fs::read(&target_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        {
            Some(Value::Object(map)) => Value::Object(map),
            _ => build_minimal_request_row(request, mode, now),
        }
    } else {
        build_minimal_request_row(request, mode, now)
    };

    let existing_mode = row
        .get("resultMode")
        .and_then(Value::as_str)
        .and_then(parse_result_mode_str);
    let final_mode = match (explicit_mode, existing_mode) {
        (Some(explicit), _) => explicit,
        (None, Some(existing)) => existing,
        (None, None) => mode,
    };

    if let Some(obj) = row.as_object_mut() {
        obj.insert("resultMode".to_string(), json!(final_mode));
        obj.entry("updatedAtMs".to_string())
            .and_modify(|v| *v = json!(now))
            .or_insert_with(|| json!(now));
    }

    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    tmp.write_all(&serde_json::to_vec(&row)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&target_path).map_err(|e| e.error)?;
    Ok(final_mode)
}

fn build_minimal_request_row(
    request: &PendingInboxMessage,
    mode: InboxResultMode,
    now: i64,
) -> Value {
    let state = if request.reply_back {
        "awaiting_reply"
    } else {
        "accepted_no_reply"
    };
    json!({
        "version": 1,
        "messageId": request.message_id,
        "fromSessionId": request.from_session_id,
        "toSessionId": request.to_session_id,
        "sourceKind": request.source_kind,
        "replyBack": request.reply_back,
        "resultMode": mode,
        "state": state,
        "createdAtMs": now,
        "updatedAtMs": now,
        "events": [{ "state": state, "atMs": now }]
    })
}

pub(crate) fn persist_request_result_mode_in_default_dir(
    request: &PendingInboxMessage,
    explicit_mode: Option<InboxResultMode>,
) {
    if request.kind != InboxMessageKind::Request {
        return;
    }
    let Some(data_dir) = crate::app_dirs::agenteam_data_dir() else {
        return;
    };
    if let Err(err) = persist_request_result_mode(&data_dir, request, explicit_mode) {
        ulog_warn!(
            "[inbox] failed to persist resultMode for request {}: {}",
            request.message_id,
            err
        );
    }
}

/// Settle a persisted `inbox-requests/<id>.json` record when request dispatch
/// or fresh-session admission fails/rejects, preventing 24h `awaiting_reply` orphans.
pub fn settle_persisted_request_if_failed(
    data_dir: &Path,
    request: &PendingInboxMessage,
    terminal_state: &str,
    reason: &str,
) -> std::io::Result<bool> {
    let target_path = safe_request_file_path(data_dir, &request.message_id);
    if !target_path.try_exists()? {
        return Ok(false);
    }
    let mut row: Value = serde_json::from_slice(&std::fs::read(&target_path)?)?;
    if row["messageId"] != request.message_id
        || row["toSessionId"] != request.to_session_id
        || row["fromSessionId"].as_str() != request.from_session_id.as_deref()
        || !matches!(
            row["state"].as_str(),
            Some("awaiting_reply" | "pending_dispatch")
        )
    {
        return Ok(false);
    }
    let now = chrono::Utc::now().timestamp_millis();
    row["state"] = json!(terminal_state);
    row["reason"] = json!(reason);
    row["settledAtMs"] = json!(now);
    row["updatedAtMs"] = json!(now);
    if let Some(events) = row["events"].as_array_mut() {
        events.push(json!({ "state": terminal_state, "atMs": now, "reason": reason }));
    }
    let mut tmp = tempfile::NamedTempFile::new_in(data_dir.join("inbox-requests"))?;
    tmp.write_all(&serde_json::to_vec(&row)?)?;
    tmp.as_file().sync_all()?;
    tmp.persist(&target_path).map_err(|e| e.error)?;
    Ok(true)
}

pub(crate) fn settle_persisted_request_if_failed_in_default_dir(
    request: &PendingInboxMessage,
    terminal_state: &str,
    reason: &str,
) {
    if request.kind != InboxMessageKind::Request {
        return;
    }
    let Some(data_dir) = crate::app_dirs::agenteam_data_dir() else {
        return;
    };
    if let Err(err) =
        settle_persisted_request_if_failed(&data_dir, request, terminal_state, reason)
    {
        ulog_warn!(
            "[inbox] failed to settle persisted request {} on failure: {}",
            request.message_id,
            err
        );
    }
}

fn lookup_persisted_request_result_mode(
    data_dir: &Path,
    message: &PendingInboxMessage,
) -> Option<InboxResultMode> {
    let request_id = message
        .session_event
        .as_ref()
        .and_then(|event| event.get("requestEventId"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| message.in_reply_to.as_deref().map(str::trim).filter(|s| !s.is_empty()))?;
    let path = safe_request_file_path(data_dir, request_id);
    let bytes = std::fs::read(path).ok()?;
    let row: Value = serde_json::from_slice(&bytes).ok()?;
    row.get("resultMode")
        .or_else(|| row.get("result_mode"))
        .and_then(Value::as_str)
        .and_then(parse_result_mode_str)
}

fn truncate_utf8_prefix(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn already_offloaded(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with(SHORT_RECEIPT_HEADER) || trimmed.starts_with(LONG_REPLY_HEADER)
}

fn extract_status(message: &PendingInboxMessage) -> &'static str {
    if let Some(event) = &message.session_event {
        if event
            .get("status")
            .and_then(Value::as_str)
            .is_some_and(|s| s.eq_ignore_ascii_case("error") || s.eq_ignore_ascii_case("failed"))
        {
            return "error";
        }
        if event.get("error").is_some_and(|v| !v.is_null())
            || event.get("errorCode").is_some_and(|v| !v.is_null())
        {
            return "error";
        }
    }
    if message.text.trim_start().starts_with("[ERROR ") {
        return "error";
    }
    "ok"
}

fn build_short_receipt(
    full_text: &str,
    ref_path: &Path,
    byte_len: usize,
    status: &str,
    max_bytes: usize,
) -> String {
    let header = format!(
        "{SHORT_RECEIPT_HEADER}\nref: {}\nsize: {byte_len} bytes\nstatus: {status}",
        ref_path.display()
    );
    if header.len() >= max_bytes {
        return truncate_utf8_prefix(&header, max_bytes).to_string();
    }
    if header.len() + 2 >= max_bytes {
        return header;
    }
    let budget_for_preview = max_bytes.saturating_sub(header.len() + 2);
    if budget_for_preview < 16 {
        return header;
    }
    let preview = truncate_utf8_prefix(full_text.trim(), budget_for_preview);
    format!("{header}\n\n{preview}")
}

fn write_ref_file_atomic(data_dir: &Path, full_bytes: &[u8]) -> std::io::Result<PathBuf> {
    let refs_dir = data_dir.join("inbox-refs");
    std::fs::create_dir_all(&refs_dir)?;
    let hash = format!("{:x}", Sha256::digest(full_bytes));
    let target = refs_dir.join(format!("{hash}.md"));
    if target.try_exists()? {
        if let Ok(existing) = std::fs::read(&target) {
            if existing == full_bytes {
                return Ok(target);
            }
        }
    }
    let mut tmp = tempfile::NamedTempFile::new_in(&refs_dir)?;
    tmp.write_all(full_bytes)?;
    tmp.as_file().sync_all()?;
    match tmp.persist_noclobber(&target) {
        Ok(_) => Ok(target),
        Err(err) if err.error.kind() == std::io::ErrorKind::AlreadyExists => Ok(target),
        Err(err) => Err(err.error),
    }
}

/// Automatically offload oversized internal cross-session replies (`> max_inline_bytes`)
/// to `<data_dir>/inbox-refs/<sha256>.md` unless the caller explicitly requested
/// `InboxResultMode::Full`. Remote returns (`network_return.is_some()`) always keep full text.
pub fn maybe_offload_internal_reply(
    data_dir: &Path,
    message: &mut PendingInboxMessage,
    explicit_mode: Option<InboxResultMode>,
    max_inline_bytes: usize,
) -> Option<PathBuf> {
    if message.source_kind != InboxSourceKind::InternalSession {
        return None;
    }
    if message.network_return.is_some() {
        return None;
    }
    if !matches!(
        message.kind,
        InboxMessageKind::Reply | InboxMessageKind::Event
    ) || message.reply_back
    {
        return None;
    }

    let effective_mode = explicit_mode
        .or_else(|| event_result_mode(message))
        .or_else(|| lookup_persisted_request_result_mode(data_dir, message));
    if effective_mode == Some(InboxResultMode::Full) {
        return None;
    }

    if already_offloaded(&message.text) {
        return None;
    }
    let full_len = message.text.len();
    if full_len <= max_inline_bytes {
        return None;
    }

    let ref_path = match write_ref_file_atomic(data_dir, message.text.as_bytes()) {
        Ok(path) => path,
        Err(err) => {
            ulog_warn!(
                "[inbox] failed to offload reply {} to inbox-refs: {}",
                message.message_id,
                err
            );
            return None;
        }
    };

    let status = extract_status(message);
    let compact = build_short_receipt(
        &message.text,
        &ref_path,
        full_len,
        status,
        max_inline_bytes,
    );
    message.text = compact.clone();
    if let Some(Value::Object(obj)) = &mut message.session_event {
        if obj.contains_key("payload") {
            obj.insert("payload".to_string(), json!(compact));
        }
        if obj.contains_key("latestResult") {
            obj.insert("latestResult".to_string(), json!(compact));
        }
        obj.insert("resultMode".to_string(), json!(InboxResultMode::Receipt));
        obj.insert("refPath".to_string(), json!(ref_path.to_string_lossy()));
    }

    ulog_info!(
        "[inbox] offloaded_reply_ref msg_id={} bytes={} ref={}",
        message.message_id,
        full_len,
        ref_path.display()
    );
    Some(ref_path)
}

pub(crate) fn maybe_offload_internal_reply_in_default_dir(
    message: &mut PendingInboxMessage,
    explicit_mode: Option<InboxResultMode>,
) -> Option<PathBuf> {
    let data_dir = crate::app_dirs::agenteam_data_dir()?;
    maybe_offload_internal_reply(
        &data_dir,
        message,
        explicit_mode,
        DEFAULT_INLINE_REPLY_MAX_BYTES,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_result_mode_persists_explicit_and_default_values_compatibly() {
        let dir = tempfile::tempdir().unwrap();

        // Default internal request persists "receipt" instead of leaving unspecified.
        let req = PendingInboxMessage::new_request(
            "parent".into(),
            "Parent".into(),
            "worker".into(),
            "do work".into(),
            true,
        );
        let mode = persist_request_result_mode(dir.path(), &req, None).unwrap();
        assert_eq!(mode, InboxResultMode::Receipt);

        let raw = std::fs::read_to_string(safe_request_file_path(dir.path(), &req.message_id))
            .unwrap();
        let parsed: PersistedInboxRequestRecord = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed.result_mode, Some(InboxResultMode::Receipt));

        // Explicit full overrides and preserves existing fields.
        let mode_full =
            persist_request_result_mode(dir.path(), &req, Some(InboxResultMode::Full)).unwrap();
        assert_eq!(mode_full, InboxResultMode::Full);
        let raw2 = std::fs::read_to_string(safe_request_file_path(dir.path(), &req.message_id))
            .unwrap();
        let parsed2: PersistedInboxRequestRecord = serde_json::from_str(&raw2).unwrap();
        assert_eq!(parsed2.result_mode, Some(InboxResultMode::Full));

        // Backward compatibility: legacy JSON without resultMode still deserializes cleanly.
        let legacy: PersistedInboxRequestRecord = serde_json::from_str(
            r#"{"version":1,"messageId":"legacy-1","toSessionId":"worker","state":"awaiting_reply"}"#,
        )
        .unwrap();
        assert_eq!(legacy.result_mode, None);
    }

    #[test]
    fn oversized_internal_reply_offloads_verbatim_without_double_wrapping_and_respects_explicit_full()
    {
        let dir = tempfile::tempdir().unwrap();
        let large_cjk = "中文报告段落内容测试。".repeat(120); // > 3000 UTF-8 bytes
        assert!(large_cjk.len() > DEFAULT_INLINE_REPLY_MAX_BYTES);

        let mut reply = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            large_cjk.clone(),
            "req-1".into(),
        );
        reply.session_event = Some(json!({
            "version": 1,
            "type": "send.result",
            "eventId": reply.message_id,
            "requestEventId": "req-1",
            "sourceSessionId": "worker",
            "targetSessionId": "parent",
            "status": "ok",
            "payload": large_cjk,
        }));

        let ref_path =
            maybe_offload_internal_reply(dir.path(), &mut reply, None, DEFAULT_INLINE_REPLY_MAX_BYTES)
                .expect("expected oversized internal reply to offload");
        assert!(ref_path.exists());
        // Full original text saved byte-for-byte verbatim.
        assert_eq!(std::fs::read_to_string(&ref_path).unwrap(), large_cjk);
        assert!(reply.text.starts_with(SHORT_RECEIPT_HEADER));
        assert!(reply.text.contains(&format!("ref: {}", ref_path.display())));
        assert!(reply.text.len() <= DEFAULT_INLINE_REPLY_MAX_BYTES);
        assert_eq!(
            reply.session_event.as_ref().unwrap()["payload"].as_str(),
            Some(reply.text.as_str())
        );

        // Idempotent: second call must not double-wrap already offloaded receipt.
        let snapshot = reply.text.clone();
        assert!(maybe_offload_internal_reply(
            dir.path(),
            &mut reply,
            None,
            DEFAULT_INLINE_REPLY_MAX_BYTES
        )
        .is_none());
        assert_eq!(reply.text, snapshot);

        // Explicit `full` preserves full text and skips offload.
        let mut full_reply = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            large_cjk.clone(),
            "req-full".into(),
        );
        assert!(maybe_offload_internal_reply(
            dir.path(),
            &mut full_reply,
            Some(InboxResultMode::Full),
            DEFAULT_INLINE_REPLY_MAX_BYTES
        )
        .is_none());
        assert_eq!(full_reply.text, large_cjk);

        // Remote return always preserves full text.
        let mut remote_reply = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            large_cjk.clone(),
            "req-remote".into(),
        );
        remote_reply.network_return = Some(super::super::types::NetworkReturnReference {
            connection_id: Some("conn-1".into()),
            op_id: uuid::Uuid::new_v4(),
            return_route_id: uuid::Uuid::new_v4(),
        });
        assert!(maybe_offload_internal_reply(
            dir.path(),
            &mut remote_reply,
            None,
            DEFAULT_INLINE_REPLY_MAX_BYTES
        )
        .is_none());
        assert_eq!(remote_reply.text, large_cjk);
    }

    #[test]
    fn rework_p2_4_offload_replaces_both_payload_and_latest_result_and_caps_header() {
        let dir = tempfile::tempdir().unwrap();
        let large = "B".repeat(2200);
        let mut reply = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            large.clone(),
            "req-both".into(),
        );
        reply.session_event = Some(json!({
            "version": 1,
            "type": "send.result",
            "status": "ok",
            "payload": large,
            "latestResult": large,
        }));
        let _ = maybe_offload_internal_reply(
            dir.path(),
            &mut reply,
            None,
            DEFAULT_INLINE_REPLY_MAX_BYTES,
        )
        .expect("should offload");
        let ev = reply.session_event.as_ref().unwrap();
        assert!(
            ev["payload"].as_str().unwrap().len() <= DEFAULT_INLINE_REPLY_MAX_BYTES
                && ev["latestResult"].as_str().unwrap().len() <= DEFAULT_INLINE_REPLY_MAX_BYTES,
            "both payload and latestResult must be replaced with compact receipt"
        );

        // Extreme budget cap never exceeds max_bytes or panics.
        let capped = build_short_receipt("body", Path::new("/very/long/path/to/ref.md"), 2000, "ok", 40);
        assert!(capped.len() <= 40);
    }

    #[test]
    fn rework_p2_3_failed_request_settles_persisted_row_without_leaving_awaiting_reply_orphan() {
        let dir = tempfile::tempdir().unwrap();
        let req = PendingInboxMessage::new_request(
            "parent".into(),
            "Parent".into(),
            "worker".into(),
            "do work".into(),
            true,
        );
        persist_request_result_mode(dir.path(), &req, Some(InboxResultMode::Receipt)).unwrap();
        assert!(settle_persisted_request_if_failed(
            dir.path(),
            &req,
            "rejected",
            "TARGET_REJECTED"
        )
        .unwrap());
        let raw = std::fs::read_to_string(safe_request_file_path(dir.path(), &req.message_id))
            .unwrap();
        let row: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(row["state"], "rejected");
        assert_eq!(row["reason"], "TARGET_REJECTED");
        assert_eq!(row["resultMode"], "receipt");
        // Idempotent: already settled row is not re-settled.
        assert!(!settle_persisted_request_if_failed(
            dir.path(),
            &req,
            "failed",
            "SECOND"
        )
        .unwrap());
    }
}
