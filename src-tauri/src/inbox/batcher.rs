//! Per-target bounded short-window batcher for internal non-blocking cross-session
//! replies (#145-W1B).
//!
//! Coalesces bursts of internal `send.result` / passive completion notifications
//! targeting the same `to_session_id` into a single `POST /api/inbox/drain`
//! (`{"messages": [...]}`), while preserving zero-delay direct delivery (and
//! ordered pre-flush of any pending batch) for human/IM/request/error/Goal-dep
//! traffic.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;
use tokio::sync::oneshot;

use crate::ulog_info;
use crate::wake_policy::{evaluate, Decision, Signal, WakeInput};

use super::deliver::{http_post_drain_batch, DeliverOutcome};
use super::no_action::is_urgent_or_error_message;
use super::types::{InboxMessageKind, InboxSourceKind, PendingInboxMessage};

#[derive(Debug, Clone, Copy)]
pub struct BatcherConfig {
    pub quiet_ms: u64,
    pub max_wait_ms: u64,
    pub max_batch: usize,
}

impl Default for BatcherConfig {
    fn default() -> Self {
        Self {
            quiet_ms: 2500,
            max_wait_ms: 5000,
            max_batch: 20,
        }
    }
}

pub(crate) type BatchTransportFuture =
    Pin<Box<dyn Future<Output = Vec<(DeliverOutcome, bool)>> + Send>>;

pub(crate) type BatchTransportFn = Arc<
    dyn Fn(u16, Vec<PendingInboxMessage>, bool, bool) -> BatchTransportFuture + Send + Sync,
>;

struct PendingItem {
    message: PendingInboxMessage,
    responder: oneshot::Sender<(DeliverOutcome, bool)>,
}

struct PendingBucket {
    port: u16,
    generation: u64,
    receipt: bool,
    first_enqueued_at: Instant,
    version: u64,
    items: Vec<PendingItem>,
}

#[derive(Clone)]
pub struct ReplyBatcher {
    config: BatcherConfig,
    buckets: Arc<Mutex<HashMap<String, PendingBucket>>>,
    transport: BatchTransportFn,
}

fn default_http_transport() -> BatchTransportFn {
    Arc::new(|port, messages, network_handoff, receipt| {
        Box::pin(async move {
            http_post_drain_batch(port, &messages, network_handoff, receipt).await
        })
    })
}

static GLOBAL_BATCHER: LazyLock<ReplyBatcher> =
    LazyLock::new(|| ReplyBatcher::new(BatcherConfig::default(), default_http_transport()));

pub(crate) fn global_reply_batcher() -> &'static ReplyBatcher {
    &GLOBAL_BATCHER
}

fn infer_reply_type(message: &PendingInboxMessage) -> String {
    if let Some(event_type) = message
        .session_event
        .as_ref()
        .and_then(|v| v.get("type"))
        .and_then(Value::as_str)
    {
        return event_type.to_string();
    }
    match message.kind {
        InboxMessageKind::Request => "send.request".to_string(),
        InboxMessageKind::Reply => "send.result".to_string(),
        InboxMessageKind::Event => "passive".to_string(),
    }
}

fn is_internal_non_blocking_reply(
    message: &PendingInboxMessage,
    network_handoff: bool,
) -> bool {
    !network_handoff
        && message.source_kind == InboxSourceKind::InternalSession
        && message.network_return.is_none()
        && !message.reply_back
        && message.attachments.as_ref().is_none_or(Vec::is_empty)
        && matches!(
            message.kind,
            InboxMessageKind::Reply | InboxMessageKind::Event
        )
}

impl ReplyBatcher {
    pub(crate) fn new(config: BatcherConfig, transport: BatchTransportFn) -> Self {
        Self {
            config,
            buckets: Arc::new(Mutex::new(HashMap::new())),
            transport,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_http_transport(config: BatcherConfig) -> Self {
        Self::new(config, default_http_transport())
    }

    /// Flush any pending batched replies for `target_session_id` immediately
    /// (preserving order before a direct delivery).
    pub async fn flush_target(&self, target_session_id: &str, reason: &'static str) {
        let taken = {
            let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(target_session_id)
        };
        if let Some(bucket) = taken {
            self.dispatch_bucket(target_session_id, bucket, reason).await;
        }
    }

    async fn dispatch_bucket(
        &self,
        target_session_id: &str,
        bucket: PendingBucket,
        reason: &'static str,
    ) {
        let count = bucket.items.len();
        if count == 0 {
            return;
        }
        let mut messages = Vec::with_capacity(count);
        let mut responders = Vec::with_capacity(count);
        for item in bucket.items {
            messages.push(item.message);
            responders.push(item.responder);
        }
        ulog_info!(
            "[inbox] batch_flushed target={} count={} reason={}",
            target_session_id,
            count,
            reason
        );
        let outcomes = (self.transport)(bucket.port, messages, false, bucket.receipt).await;
        for (responder, outcome) in responders.into_iter().zip(outcomes.into_iter()) {
            let _ = responder.send(outcome);
        }
    }

    /// Submit one inbox message for delivery to `port`.
    /// - Eligible internal non-blocking replies enter the per-target short window.
    /// - Requests, external/IM/human, error/urgent, or Goal-dependency replies
    ///   flush any pending batch for the same target first and then deliver directly.
    pub async fn submit(
        &self,
        port: u16,
        generation: u64,
        message: PendingInboxMessage,
        network_handoff: bool,
        receipt: bool,
        has_goal_dependency: bool,
    ) -> (DeliverOutcome, bool) {
        let target = message.to_session_id.clone();
        let urgent = is_urgent_or_error_message(&message);
        let internal_reply = is_internal_non_blocking_reply(&message, network_handoff);

        // If an existing bucket belongs to a different port/generation/receipt domain,
        // flush it first so domains and generations never mix.
        let mismatched = {
            let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
            let should_take = guard.get(&target).is_some_and(|b| {
                b.port != port || b.generation != generation || b.receipt != receipt
            });
            if should_take {
                guard.remove(&target)
            } else {
                None
            }
        };
        if let Some(bucket) = mismatched {
            self.dispatch_bucket(&target, bucket, "domain_switch").await;
        }

        let (pending_count, window_age_ms) = {
            let guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
            match guard.get(&target) {
                Some(b) => (
                    b.items.len() as u64,
                    b.first_enqueued_at.elapsed().as_millis() as u64,
                ),
                None => (0, 0),
            }
        };

        let mut input = WakeInput::new(
            Signal::Reply,
            chrono::Utc::now().timestamp_millis().max(0) as u64,
        );
        input.has_inbox_meta = Some(true);
        input.reply_type = Some(infer_reply_type(&message));
        input.pending_count = Some(pending_count);
        input.window_age_ms = Some(window_age_ms);
        input.quiet_ms = Some(self.config.quiet_ms);
        input.max_wait_ms = Some(self.config.max_wait_ms);
        input.internal_non_blocking_reply = Some(internal_reply);
        input.urgent_or_error = Some(urgent);
        input.has_goal_dependency = Some(has_goal_dependency);

        let decision = evaluate(&input);
        match decision {
            Decision::Direct {
                flush_pending_before,
            } => {
                if flush_pending_before {
                    self.flush_target(&target, "direct_preempt").await;
                }
                let mut outcomes =
                    (self.transport)(port, vec![message], network_handoff, receipt).await;
                outcomes.pop().unwrap_or((
                    DeliverOutcome::DeliveryFailed {
                        reason: "empty batch transport response".to_string(),
                        ambiguous: true,
                    },
                    false,
                ))
            }
            Decision::Flush { .. } => {
                let (tx, rx) = oneshot::channel();
                let bucket_to_flush = {
                    let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
                    let mut bucket = guard.remove(&target).unwrap_or_else(|| PendingBucket {
                        port,
                        generation,
                        receipt,
                        first_enqueued_at: Instant::now(),
                        version: 0,
                        items: Vec::new(),
                    });
                    bucket.items.push(PendingItem {
                        message,
                        responder: tx,
                    });
                    bucket
                };
                self.dispatch_bucket(&target, bucket_to_flush, "limit").await;
                rx.await.unwrap_or((
                    DeliverOutcome::DeliveryFailed {
                        reason: "batch flush receiver dropped".to_string(),
                        ambiguous: true,
                    },
                    false,
                ))
            }
            Decision::Batch { wait_ms, .. } => {
                let (tx, rx) = oneshot::channel();
                let (scheduled_version, immediate_flush) = {
                    let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
                    let entry = guard.entry(target.clone()).or_insert_with(|| PendingBucket {
                        port,
                        generation,
                        receipt,
                        first_enqueued_at: Instant::now(),
                        version: 0,
                        items: Vec::new(),
                    });
                    entry.items.push(PendingItem {
                        message,
                        responder: tx,
                    });
                    entry.version = entry.version.wrapping_add(1);
                    let version = entry.version;
                    if entry.items.len() >= self.config.max_batch.max(1) {
                        (version, guard.remove(&target))
                    } else {
                        (version, None)
                    }
                };

                if let Some(bucket) = immediate_flush {
                    self.dispatch_bucket(&target, bucket, "max_batch").await;
                } else {
                    let batcher = self.clone();
                    let target_for_timer = target.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                        let taken = {
                            let mut guard =
                                batcher.buckets.lock().unwrap_or_else(|e| e.into_inner());
                            let should_flush = guard.get(&target_for_timer).is_some_and(|b| {
                                b.version == scheduled_version
                                    || b.first_enqueued_at.elapsed().as_millis() as u64
                                        >= batcher.config.max_wait_ms
                            });
                            if should_flush {
                                guard.remove(&target_for_timer)
                            } else {
                                None
                            }
                        };
                        if let Some(bucket) = taken {
                            batcher
                                .dispatch_bucket(&target_for_timer, bucket, "quiet_window")
                                .await;
                        }
                    });
                }

                rx.await.unwrap_or((
                    DeliverOutcome::DeliveryFailed {
                        reason: "batch waiter dropped".to_string(),
                        ambiguous: true,
                    },
                    false,
                ))
            }
            _ => {
                let mut outcomes =
                    (self.transport)(port, vec![message], network_handoff, receipt).await;
                outcomes.pop().unwrap_or((
                    DeliverOutcome::DeliveryFailed {
                        reason: "unexpected wake decision".to_string(),
                        ambiguous: true,
                    },
                    false,
                ))
            }
        }
    }
}
