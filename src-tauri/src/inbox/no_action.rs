//! Explicit no-action acknowledgement silencing with 4-gate safety guard (#145-W1B).
//!
//! Never guesses intent from free-form natural language text. A reply is only
//! silenced when ALL 4 gates hold:
//!   1. Explicit protocol marker (`no_action == Some(true)`, `session_event.noAction == true`,
//!      or exact trimmed body `<NO_REPLY>`).
//!   2. Non-request local reply (`kind == Reply`, `reply_back == false`, no `network_return`).
//!   3. Not an error / failure / stop / abort / waiting_user_action signal.
//!   4. Target session has no active pending Goal dependency.

use serde_json::Value;

use super::types::{InboxMessageKind, PendingInboxMessage};

const EXPLICIT_NO_REPLY_TOKEN: &str = "<NO_REPLY>";

fn is_urgent_status_str(raw: &str) -> bool {
    matches!(
        raw.trim().to_ascii_lowercase().as_str(),
        "error" | "failed" | "stopped" | "aborted" | "waiting_user_action" | "waiting-user-action"
    )
}

/// Returns true if the message carries any error, failure, abort, stop, or
/// human-approval-waiting signal. Such messages MUST always wake immediately
/// and MUST NEVER be batched or silenced.
pub fn is_urgent_or_error_message(message: &PendingInboxMessage) -> bool {
    if message.text.trim_start().starts_with("[ERROR ") {
        return true;
    }
    let Some(event) = &message.session_event else {
        return false;
    };
    if event
        .get("error")
        .is_some_and(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.trim().is_empty()))
    {
        return true;
    }
    if event
        .get("errorCode")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
    {
        return true;
    }
    if let Some(status) = event.get("status").and_then(Value::as_str) {
        if !status.trim().eq_ignore_ascii_case("ok") {
            return true;
        }
    }
    for key in [
        "terminalStatus",
        "terminal_status",
        "terminalReason",
        "finalState",
        "state",
    ] {
        if let Some(val) = event.get(key).and_then(Value::as_str) {
            if is_urgent_status_str(val) {
                return true;
            }
        }
    }
    false
}

/// Returns true only on explicit structured opt-in (`session_event.noAction == true`)
/// or exact `<NO_REPLY>` marker.
pub fn has_explicit_no_action_marker(message: &PendingInboxMessage) -> bool {
    if message
        .session_event
        .as_ref()
        .and_then(|event| event.get("noAction").or_else(|| event.get("no_action")))
        .and_then(Value::as_bool)
        == Some(true)
    {
        return true;
    }
    message.text.trim() == EXPLICIT_NO_REPLY_TOKEN
}

/// Pure synchronous check for Gates 1–3 (explicit marker + local non-request Reply + non-error).
/// Allows normal replies (~99%+) to short-circuit without querying Goal storage.
pub fn passes_sync_no_action_gates(message: &PendingInboxMessage) -> bool {
    if !has_explicit_no_action_marker(message) {
        return false;
    }
    if message.kind != InboxMessageKind::Reply
        || message.reply_back
        || message.network_return.is_some()
    {
        return false;
    }
    if is_urgent_or_error_message(message) {
        return false;
    }
    true
}

/// Four-gate silence predicate. Returns true ONLY when all 4 safety gates hold.
pub fn should_silence_no_action(
    message: &PendingInboxMessage,
    has_pending_goal_dependency: bool,
) -> bool {
    passes_sync_no_action_gates(message) && !has_pending_goal_dependency
}

/// Admission guard for the silent no-action branch (checks deleted/archived/ownership).
#[cfg(test)]
pub(crate) fn check_silence_admission_in_dir(
    message: &PendingInboxMessage,
    data_dir: &std::path::Path,
) -> Result<(), String> {
    super::archive_guard::check_delivery_in_dir(message, data_dir)
}

/// Conservatively check whether `target_session_id` has an active SessionGoal
/// with pending work dependencies. Returns `true` on store/read errors so we
/// never stall or starve a Goal.
pub(crate) async fn target_has_pending_goal_dependency(target_session_id: &str) -> bool {
    match crate::session_goal::get_session_goal_manager()
        .get_for_session(target_session_id, None, false)
        .await
    {
        Ok(None) => false,
        Ok(Some(goal)) => match serde_json::to_value(&goal) {
            Ok(val) => {
                let has_pending_work = val
                    .get("pendingWork")
                    .and_then(Value::as_object)
                    .is_some_and(|m| !m.is_empty());
                let has_waiting_turn = val
                    .get("waitingTurn")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty());
                has_pending_work || has_waiting_turn
            }
            Err(_) => true,
        },
        Err(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn explicit_no_action_silences_only_when_all_four_gates_pass() {
        let mut ok_reply = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            "ack".into(),
            "req-1".into(),
        );
        ok_reply.session_event = Some(json!({
            "version": 1,
            "type": "send.result",
            "status": "ok",
            "terminalStatus": "complete",
            "noAction": true,
        }));
        assert!(should_silence_no_action(&ok_reply, false));

        // Gate 4: pending Goal dependency MUST reject silencing.
        assert!(!should_silence_no_action(&ok_reply, true));

        // Gate 3: error/failed/stopped/waiting_user_action MUST reject silencing even if noAction=true.
        for bad_event in [
            json!({"type":"send.result","status":"error","noAction":true}),
            json!({"type":"send.result","status":"ok","terminalStatus":"failed","noAction":true}),
            json!({"type":"send.result","status":"ok","terminalStatus":"stopped","noAction":true}),
            json!({"type":"send.result","status":"ok","terminalStatus":"waiting_user_action","noAction":true}),
            json!({"type":"send.result","status":"ok","error":{"code":"E_FAIL"},"noAction":true}),
        ] {
            let mut err_reply = ok_reply.clone();
            err_reply.session_event = Some(bad_event);
            assert!(
                !should_silence_no_action(&err_reply, false),
                "error reply must never be silenced"
            );
        }

        // Gate 2: Request with reply_back=true MUST NOT be silenced.
        let mut req = PendingInboxMessage::new_request(
            "parent".into(),
            "Parent".into(),
            "worker".into(),
            "<NO_REPLY>".into(),
            true,
        );
        req.session_event = Some(json!({"type":"send.request","noAction":true}));
        assert!(!should_silence_no_action(&req, false));

        // Gate 1: free-form natural language "收到，无需操作" MUST NOT be heuristically silenced.
        let natural = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            "收到，无需进一步操作".into(),
            "req-2".into(),
        );
        assert!(!should_silence_no_action(&natural, false));

        // Exact `<NO_REPLY>` protocol token without errors and without Goal dep is silenced.
        let exact_token = PendingInboxMessage::new_reply(
            "worker".into(),
            "Worker".into(),
            "parent".into(),
            "  <NO_REPLY>  ".into(),
            "req-3".into(),
        );
        assert!(should_silence_no_action(&exact_token, false));
    }
}
