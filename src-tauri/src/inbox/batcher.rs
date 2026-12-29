//! Per-target bounded short-window batcher for internal non-blocking cross-session
//! replies (#145-W1B).
//!
//! Coalesces bursts of internal `send.result` / passive completion notifications
//! targeting the same `to_session_id`: holds them quietly during the bounded
//! window (0 HTTP wakes), then flushes them together so Node's
//! `InboxEventCoalescer` merges the burst into a single aggregated model Turn
//! while every message retains its own `messages.length == 1` HTTP ACK and
//! `x-agenteam-receipt-merged` header.
//!
//! Preserves zero-delay direct delivery (and ordered pre-flush of any pending
//! batch) for human/IM/request/task/error/Goal-dep traffic.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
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
    bucket_id: u64,
    port: u16,
    generation: u64,
    receipt: bool,
    first_enqueued_at: Instant,
    version: u64,
    timer_handle: Option<tauri::async_runtime::JoinHandle<()>>,
    items: Vec<PendingItem>,
}

impl PendingBucket {
    fn cancel_timer(&mut self) {
        if let Some(handle) = self.timer_handle.take() {
            handle.abort();
        }
    }
}

#[derive(Clone)]
pub struct ReplyBatcher {
    config: BatcherConfig,
    next_bucket_id: Arc<AtomicU64>,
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
        InboxMessageKind::Event => "unknown".to_string(),
    }
}

/// Strictly aligned with Node `src/server/inbox/coalesce.ts:29-35`:
/// only passive cross-session completion notifications (`send.result`,
/// `watch.completed`, `watch.already_idle`, `network.return_unavailable`, or
/// legacy `Reply` without `session_event`) may enter the short window.
/// `task.result`, `task.comment`, `network.resume`, and requests always stay Direct.
pub(crate) fn is_internal_non_blocking_reply(
    message: &PendingInboxMessage,
    network_handoff: bool,
) -> bool {
    if network_handoff
        || message.source_kind != InboxSourceKind::InternalSession
        || message.network_return.is_some()
        || message.from_session_id.is_none()
        || message.reply_back
        || !message.attachments.as_ref().is_none_or(Vec::is_empty)
    {
        return false;
    }
    match &message.session_event {
        None => message.kind == InboxMessageKind::Reply,
        Some(event) => {
            if !matches!(
                message.kind,
                InboxMessageKind::Reply | InboxMessageKind::Event
            ) {
                return false;
            }
            if let Some(target) = event.get("targetSessionId").and_then(Value::as_str) {
                if target != message.to_session_id {
                    return false;
                }
            }
            matches!(
                event.get("type").and_then(Value::as_str),
                Some(
                    "send.result"
                        | "watch.completed"
                        | "watch.already_idle"
                        | "network.return_unavailable"
                )
            )
        }
    }
}

impl ReplyBatcher {
    pub(crate) fn new(config: BatcherConfig, transport: BatchTransportFn) -> Self {
        Self {
            config,
            next_bucket_id: Arc::new(AtomicU64::new(1)),
            buckets: Arc::new(Mutex::new(HashMap::new())),
            transport,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_http_transport(config: BatcherConfig) -> Self {
        Self::new(config, default_http_transport())
    }

    fn allocate_bucket_id(&self) -> u64 {
        self.next_bucket_id.fetch_add(1, Ordering::Relaxed)
    }

    /// Flush any pending batched replies for `target_session_id` immediately
    /// (preserving order before a direct delivery).
    pub async fn flush_target(&self, target_session_id: &str, reason: &'static str) {
        let taken = {
            let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(target_session_id).map(|mut b| {
                b.cancel_timer();
                b
            })
        };
        if let Some(bucket) = taken {
            self.dispatch_bucket(target_session_id, bucket, reason).await;
        }
    }

    async fn dispatch_bucket(
        &self,
        target_session_id: &str,
        mut bucket: PendingBucket,
        reason: &'static str,
    ) {
        bucket.cancel_timer();
        let total = bucket.items.len();
        if total == 0 {
            return;
        }
        // Second-line safety check after waiting in the short window: never
        // deliver to a session that was deleted or archived during the window.
        let mut live_messages = Vec::with_capacity(total);
        let mut live_responders = Vec::with_capacity(total);
        for item in bucket.items {
            if crate::employee_store::is_session_deleted(&item.message.to_session_id) {
                let _ = item.responder.send((
                    DeliverOutcome::Rejected {
                        reason: "SESSION_DELETED".to_string(),
                    },
                    false,
                ));
                continue;
            }
            if let Err(reject_reason) = super::archive_guard::check_delivery(&item.message) {
                let _ = item.responder.send((
                    DeliverOutcome::Rejected {
                        reason: reject_reason,
                    },
                    false,
                ));
                continue;
            }
            live_messages.push(item.message);
            live_responders.push(item.responder);
        }
        if live_messages.is_empty() {
            return;
        }
        ulog_info!(
            "[inbox] batch_flushed target={} count={} reason={}",
            target_session_id,
            live_messages.len(),
            reason
        );
        let outcomes = (self.transport)(bucket.port, live_messages, false, bucket.receipt).await;
        for (responder, outcome) in live_responders.into_iter().zip(outcomes.into_iter()) {
            let _ = responder.send(outcome);
        }
    }

    /// Submit one inbox message for delivery to `port`.
    /// - Eligible internal non-blocking replies enter the per-target short window.
    /// - Requests, external/IM/human, task events, error/urgent, or Goal-dependency
    ///   replies flush any pending batch for the same target first and then deliver directly.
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
                guard.remove(&target).map(|mut b| {
                    b.cancel_timer();
                    b
                })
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
                        bucket_id: self.allocate_bucket_id(),
                        port,
                        generation,
                        receipt,
                        first_enqueued_at: Instant::now(),
                        version: 0,
                        timer_handle: None,
                        items: Vec::new(),
                    });
                    bucket.cancel_timer();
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
                let immediate_flush = {
                    let mut guard = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
                    let entry = guard.entry(target.clone()).or_insert_with(|| PendingBucket {
                        bucket_id: self.allocate_bucket_id(),
                        port,
                        generation,
                        receipt,
                        first_enqueued_at: Instant::now(),
                        version: 0,
                        timer_handle: None,
                        items: Vec::new(),
                    });
                    entry.items.push(PendingItem {
                        message,
                        responder: tx,
                    });
                    entry.version = entry.version.wrapping_add(1);
                    if entry.items.len() >= self.config.max_batch.max(1) {
                        guard.remove(&target).map(|mut b| {
                            b.cancel_timer();
                            b
                        })
                    } else {
                        entry.cancel_timer();
                        let scheduled_bucket_id = entry.bucket_id;
                        let scheduled_version = entry.version;
                        let batcher = self.clone();
                        let target_for_timer = target.clone();
                        let handle = tauri::async_runtime::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                            let taken = {
                                let mut inner = batcher
                                    .buckets
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                let should_flush =
                                    inner.get(&target_for_timer).is_some_and(|b| {
                                        b.bucket_id == scheduled_bucket_id
                                            && (b.version == scheduled_version
                                                || b.first_enqueued_at.elapsed().as_millis() as u64
                                                    >= batcher.config.max_wait_ms)
                                    });
                                if should_flush {
                                    inner.remove(&target_for_timer)
                                } else {
                                    None
                                }
                            };
                            if let Some(mut bucket) = taken {
                                // Clear self handle before dispatch so cancel_timer doesn't abort us.
                                bucket.timer_handle = None;
                                batcher
                                    .dispatch_bucket(&target_for_timer, bucket, "quiet_window")
                                    .await;
                            }
                        });
                        entry.timer_handle = Some(handle);
                        None
                    }
                };

                if let Some(bucket) = immediate_flush {
                    self.dispatch_bucket(&target, bucket, "max_batch").await;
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
