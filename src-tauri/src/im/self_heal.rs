// Controlled exponential-backoff self-healing for degraded / dead IM channels (#163).
//
// Design invariants:
// 1. Strict Recoverable vs NonRecoverable classification: auth/credential/config
//    failures (401/403, invalid token/secret, banned, QR login required), egress
//    lockouts, manual stops, and host shutdowns NEVER trigger blind restart loops.
// 2. Exponential backoff with cap (30s -> 60s -> 120s -> 300s) and NO finite
//    "give up after N tries" deadlock so a 40+ minute network outage always
//    recovers once connectivity returns.
// 3. Health stability window resets backoff to tier 0 after sustained recovery.
// 4. Manual stop / remove / CLI reconnect cancels pending backoff immediately via
//    per-channel cancellation generation so stopped channels never resurrect.

use std::collections::HashMap;
use std::sync::{Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::Notify;

use super::types::{ImHealthState, ImStatus};

pub(crate) const DEFAULT_BACKOFF_SCHEDULE_SECS: [u64; 4] = [30, 60, 120, 300];
pub(crate) const DEFAULT_STABLE_RESET_WINDOW_SECS: u64 = 60;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NonRecoverableCategory {
    EgressBlocked,
    AuthOrCredential,
    AccountOrLoginRequired,
    ConfigMissing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SelfHealDecision {
    Recoverable { reason: &'static str },
    NonRecoverable {
        category: NonRecoverableCategory,
        reason: &'static str,
    },
}

impl SelfHealDecision {
    pub(crate) fn is_recoverable(self) -> bool {
        matches!(self, Self::Recoverable { .. })
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SelfHealPolicy {
    pub(crate) backoff_schedule: Vec<Duration>,
    pub(crate) stable_reset_window: Duration,
}

impl Default for SelfHealPolicy {
    fn default() -> Self {
        Self {
            backoff_schedule: DEFAULT_BACKOFF_SCHEDULE_SECS
                .iter()
                .map(|&secs| Duration::from_secs(secs))
                .collect(),
            stable_reset_window: Duration::from_secs(DEFAULT_STABLE_RESET_WINDOW_SECS),
        }
    }
}

impl SelfHealPolicy {
    pub(crate) fn backoff_for_tier(&self, tier: usize) -> Duration {
        if self.backoff_schedule.is_empty() {
            return Duration::from_secs(30);
        }
        let idx = tier.min(self.backoff_schedule.len() - 1);
        self.backoff_schedule[idx]
    }

    pub(crate) fn max_tier(&self) -> usize {
        self.backoff_schedule.len().saturating_sub(1)
    }
}

fn contains_isolated_code(lower: &str, code: &str) -> bool {
    let bytes = lower.as_bytes();
    let needle = code.as_bytes();
    if needle.is_empty() || bytes.len() < needle.len() {
        return false;
    }
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] == needle {
            let left_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let right_ok =
                i + needle.len() == bytes.len() || !bytes[i + needle.len()].is_ascii_alphanumeric();
            if left_ok && right_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Pure classifier: determines whether a degraded or dead channel error is safe
/// for automatic exponential-backoff self-healing.
pub(crate) fn classify_channel_failure(
    error_detail: Option<&str>,
    egress_blocked: bool,
) -> SelfHealDecision {
    if egress_blocked {
        return SelfHealDecision::NonRecoverable {
            category: NonRecoverableCategory::EgressBlocked,
            reason: "egress_restricted",
        };
    }

    let Some(raw) = error_detail.map(str::trim).filter(|s| !s.is_empty()) else {
        return SelfHealDecision::Recoverable {
            reason: "channel_degraded_or_stopped",
        };
    };
    let lower = raw.to_ascii_lowercase();

    // 1. Account / login / QR / ban states (require human intervention)
    if lower.contains("waitingforqrlogin")
        || lower.contains("awaiting-qr-login")
        || lower.contains("awaitingqr")
        || lower.contains("scan qr")
        || lower.contains("qr login")
        || lower.contains("need re-login")
        || lower.contains("re-login")
        || lower.contains("login required")
        || lower.contains("logged out")
        || lower.contains("session expired")
        || lower.contains("account banned")
        || lower.contains("was kicked")
        || contains_isolated_code(&lower, "banned")
        || contains_isolated_code(&lower, "kicked")
    {
        return SelfHealDecision::NonRecoverable {
            category: NonRecoverableCategory::AccountOrLoginRequired,
            reason: "account_or_login_required",
        };
    }

    // 2. Missing or invalid local channel configuration / broken installation
    if lower.contains("not configured")
        || lower.contains("missing required")
        || lower.contains("invalid config")
        || lower.contains("invalid_config")
        || lower.contains("bundled node.js/npm is missing")
        || lower.contains("plugin bridge script not found")
    {
        return SelfHealDecision::NonRecoverable {
            category: NonRecoverableCategory::ConfigMissing,
            reason: "config_missing_or_invalid",
        };
    }

    // 3. Authentication / credential errors (401/403, invalid token/secret/appId)
    if contains_isolated_code(&lower, "401")
        || contains_isolated_code(&lower, "403")
        || lower.contains("unauthorized")
        || lower.contains("forbidden")
        || lower.contains("tokenunauthorized")
        || lower.contains("invalid token")
        || lower.contains("invalid_token")
        || lower.contains("invalid app_id")
        || lower.contains("invalid appid")
        || lower.contains("invalid app_secret")
        || lower.contains("invalid appsecret")
        || lower.contains("invalid client")
        || lower.contains("invalid credential")
        || lower.contains("invalid_credential")
        || lower.contains("invalid secret")
        || lower.contains("invalid key")
        || lower.contains("auth failed")
        || lower.contains("authentication failed")
        || lower.contains("not authorized")
        || (lower.contains("credential")
            && (lower.contains("invalid")
                || lower.contains("rejected")
                || lower.contains("expired")))
    {
        return SelfHealDecision::NonRecoverable {
            category: NonRecoverableCategory::AuthOrCredential,
            reason: "auth_or_credential_failure",
        };
    }

    // 4. Recoverable network / gateway / process failures
    if lower.contains("max reconnect attempts exceeded") {
        return SelfHealDecision::Recoverable {
            reason: "max_reconnect_attempts_exceeded",
        };
    }
    if lower.contains("wsclient not connected") || lower.contains("websocket") {
        return SelfHealDecision::Recoverable {
            reason: "websocket_disconnected",
        };
    }
    if lower.contains("gateway-poll-stale") || lower.contains("no successful gateway poll") {
        return SelfHealDecision::Recoverable {
            reason: "gateway_poll_stale",
        };
    }
    if lower.contains("gateway-stopped") || lower.contains("gateway stopped") {
        return SelfHealDecision::Recoverable {
            reason: "gateway_stopped",
        };
    }
    if lower.contains("gateway error") || lower.contains("gateway-error") {
        return SelfHealDecision::Recoverable {
            reason: "gateway_error",
        };
    }

    SelfHealDecision::Recoverable {
        reason: "transient_connection_or_process_failure",
    }
}

/// Returns true if a channel's health state requires self-healing evaluation
/// (either FunctionalDegradation, ProcessDeath, or unexpected Stopped).
pub(crate) fn health_state_needs_self_heal(state: &ImHealthState) -> bool {
    matches!(state.status, ImStatus::Error | ImStatus::Stopped)
}

/// Returns true if a channel's health state is healthy (Online or AwaitingQr).
pub(crate) fn health_state_is_healthy(state: &ImHealthState) -> bool {
    matches!(state.status, ImStatus::Online | ImStatus::AwaitingQr)
}

#[derive(Debug, Clone)]
struct ChannelBackoffEntry {
    tier: usize,
    consecutive_attempts: u32,
    next_attempt_at: Option<Instant>,
    healthy_since: Option<Instant>,
    last_non_recoverable_logged: Option<String>,
    observed_generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ScheduledSelfHeal {
    pub(crate) attempt_number: u32,
    pub(crate) delay: Duration,
    pub(crate) next_attempt_at: Instant,
}

/// Deterministic, clock-injectable tracker for per-channel self-healing backoff.
pub(crate) struct ChannelSelfHealTracker {
    policy: SelfHealPolicy,
    entries: HashMap<(String, String), ChannelBackoffEntry>,
}

impl Default for ChannelSelfHealTracker {
    fn default() -> Self {
        Self::new(SelfHealPolicy::default())
    }
}

impl ChannelSelfHealTracker {
    pub(crate) fn new(policy: SelfHealPolicy) -> Self {
        Self {
            policy,
            entries: HashMap::new(),
        }
    }

    /// Record a recoverable failure observation and ensure a retry is scheduled
    /// according to the current backoff tier. Does not push back an already
    /// scheduled `next_attempt_at` for the same generation.
    pub(crate) fn observe_recoverable_failure(
        &mut self,
        key: &(String, String),
        now: Instant,
        generation: u64,
    ) -> ScheduledSelfHeal {
        let entry = self
            .entries
            .entry(key.clone())
            .or_insert_with(|| ChannelBackoffEntry {
                tier: 0,
                consecutive_attempts: 0,
                next_attempt_at: None,
                healthy_since: None,
                last_non_recoverable_logged: None,
                observed_generation: generation,
            });

        if entry.observed_generation != generation {
            entry.tier = 0;
            entry.consecutive_attempts = 0;
            entry.next_attempt_at = None;
            entry.healthy_since = None;
            entry.last_non_recoverable_logged = None;
            entry.observed_generation = generation;
        }

        entry.healthy_since = None;
        entry.last_non_recoverable_logged = None;

        let delay = self.policy.backoff_for_tier(entry.tier);
        let next_attempt_at = match entry.next_attempt_at {
            Some(existing) => existing,
            None => {
                let scheduled = now + delay;
                entry.next_attempt_at = Some(scheduled);
                scheduled
            }
        };

        ScheduledSelfHeal {
            attempt_number: entry.consecutive_attempts.saturating_add(1),
            delay,
            next_attempt_at,
        }
    }

    pub(crate) fn is_due(&self, key: &(String, String), now: Instant) -> bool {
        self.entries
            .get(key)
            .and_then(|entry| entry.next_attempt_at)
            .is_some_and(|at| now >= at)
    }

    /// Record the outcome of an attempted self-heal restart.
    /// Returns `(consecutive_attempts, next_backoff_delay)`.
    /// Always advances the backoff tier (up to the cap) so even rapid
    /// start-then-degrade flaps cannot trigger a restart storm.
    pub(crate) fn record_attempt(
        &mut self,
        key: &(String, String),
        now: Instant,
        succeeded: bool,
        generation: u64,
    ) -> (u32, Duration) {
        let max_tier = self.policy.max_tier();
        let entry = self
            .entries
            .entry(key.clone())
            .or_insert_with(|| ChannelBackoffEntry {
                tier: 0,
                consecutive_attempts: 0,
                next_attempt_at: None,
                healthy_since: None,
                last_non_recoverable_logged: None,
                observed_generation: generation,
            });

        entry.observed_generation = generation;
        entry.consecutive_attempts = entry.consecutive_attempts.saturating_add(1);
        entry.tier = entry.tier.saturating_add(1).min(max_tier);
        let next_delay = self.policy.backoff_for_tier(entry.tier);

        if succeeded {
            entry.next_attempt_at = None;
            entry.healthy_since = Some(now);
        } else {
            entry.next_attempt_at = Some(now + next_delay);
            entry.healthy_since = None;
        }

        (entry.consecutive_attempts, next_delay)
    }

    /// Observe a healthy channel state. Once the channel remains continuously
    /// healthy for `policy.stable_reset_window`, resets backoff to tier 0 and
    /// returns `Some(prior_attempts)` if any self-heal attempts had occurred.
    pub(crate) fn observe_healthy(
        &mut self,
        key: &(String, String),
        now: Instant,
    ) -> Option<u32> {
        let should_reset = {
            let entry = self.entries.get_mut(key)?;
            entry.next_attempt_at = None;
            entry.last_non_recoverable_logged = None;
            let since = *entry.healthy_since.get_or_insert(now);
            now.saturating_duration_since(since) >= self.policy.stable_reset_window
        };

        if should_reset {
            let removed = self.entries.remove(key);
            let prior = removed.map(|e| e.consecutive_attempts).unwrap_or(0);
            return (prior > 0).then_some(prior);
        }
        None
    }

    /// Deduplicate non-recoverable warning logs per `(agent_id, channel_id)`
    /// while also clearing any previously scheduled retry for this channel.
    pub(crate) fn should_log_non_recoverable(
        &mut self,
        key: &(String, String),
        signature: &str,
        generation: u64,
    ) -> bool {
        let entry = self
            .entries
            .entry(key.clone())
            .or_insert_with(|| ChannelBackoffEntry {
                tier: 0,
                consecutive_attempts: 0,
                next_attempt_at: None,
                healthy_since: None,
                last_non_recoverable_logged: None,
                observed_generation: generation,
            });
        entry.next_attempt_at = None;
        entry.healthy_since = None;
        entry.observed_generation = generation;
        if entry.last_non_recoverable_logged.as_deref() == Some(signature) {
            return false;
        }
        entry.last_non_recoverable_logged = Some(signature.to_string());
        true
    }

    pub(crate) fn cancel(&mut self, key: &(String, String)) {
        self.entries.remove(key);
    }

    pub(crate) fn prune_untracked(
        &mut self,
        active_keys: &std::collections::HashSet<(String, String)>,
    ) {
        self.entries.retain(|key, _| active_keys.contains(key));
    }

    #[cfg(test)]
    pub(crate) fn consecutive_attempts(&self, key: &(String, String)) -> u32 {
        self.entries
            .get(key)
            .map(|e| e.consecutive_attempts)
            .unwrap_or(0)
    }
}

// ===== Global coordination for immediate wake & stop/reconnect cancellation =====

static SELF_HEAL_WAKE: OnceLock<Notify> = OnceLock::new();
static CANCEL_GENERATIONS: OnceLock<StdMutex<HashMap<(String, String), u64>>> = OnceLock::new();

fn wake_notify() -> &'static Notify {
    SELF_HEAL_WAKE.get_or_init(Notify::new)
}

fn cancel_map() -> &'static StdMutex<HashMap<(String, String), u64>> {
    CANCEL_GENERATIONS.get_or_init(|| StdMutex::new(HashMap::new()))
}

/// Notify `monitor_agent_channels` immediately when a Bridge enters
/// FunctionalDegradation or a listen loop exits unexpectedly.
pub(crate) fn notify_self_heal_monitor() {
    wake_notify().notify_one();
}

pub(crate) async fn wait_self_heal_wake() {
    wake_notify().notified().await;
}

/// Bump the cancellation generation for `(agent_id, channel_id)` on manual stop,
/// removal, or explicit CLI reconnect so any in-flight backoff never resurrects
/// the channel.
pub(crate) fn cancel_channel_self_heal(agent_id: &str, channel_id: &str) -> u64 {
    let mut map = cancel_map()
        .lock()
        .expect("self-heal cancel generation map poisoned");
    let entry = map
        .entry((agent_id.to_string(), channel_id.to_string()))
        .or_insert(0);
    *entry = entry.saturating_add(1);
    *entry
}

pub(crate) fn channel_cancel_generation(agent_id: &str, channel_id: &str) -> u64 {
    cancel_map()
        .lock()
        .expect("self-heal cancel generation map poisoned")
        .get(&(agent_id.to_string(), channel_id.to_string()))
        .copied()
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::im::types::ImErrorKind;

    #[test]
    fn classifier_marks_network_and_gateway_degradation_as_recoverable() {
        let recoverable_cases = [
            Some("Gateway error: Max reconnect attempts exceeded (10)"),
            Some("WSClient not connected"),
            Some("Gateway stopped: upstream websocket closed"),
            Some("Functional health degraded (HTTP 503)"),
            Some("Gateway degraded (gateway-poll-stale)"),
            Some("no successful gateway poll in the last 90000ms"),
            Some("Functional health probe failed: error sending request (connection reset)"),
            Some("HTTP 502 Bad Gateway"),
            Some("HTTP 504 Gateway Timeout"),
            Some("Platform connection lost (listen loop exited)"),
            Some("connect ECONNREFUSED 127.0.0.1:14010"),
            None,
        ];

        for detail in recoverable_cases {
            let decision = classify_channel_failure(detail, false);
            assert!(
                decision.is_recoverable(),
                "expected recoverable for detail={detail:?}, got {decision:?}"
            );
        }
    }

    #[test]
    fn classifier_rejects_auth_qr_banned_config_and_egress_blocked() {
        let non_recoverable_cases = [
            (
                Some("HTTP 401 Unauthorized"),
                false,
                NonRecoverableCategory::AuthOrCredential,
            ),
            (
                Some("Bridge returned status 403 Forbidden: Invalid token"),
                false,
                NonRecoverableCategory::AuthOrCredential,
            ),
            (
                Some("Gateway error: invalid_token for bot"),
                false,
                NonRecoverableCategory::AuthOrCredential,
            ),
            (
                Some("Gateway error: invalid app_secret"),
                false,
                NonRecoverableCategory::AuthOrCredential,
            ),
            (
                Some("Bot token is unauthorized, stopping"),
                false,
                NonRecoverableCategory::AuthOrCredential,
            ),
            (
                Some("waitingForQrLogin: scan QR to continue"),
                false,
                NonRecoverableCategory::AccountOrLoginRequired,
            ),
            (
                Some("Account banned by platform"),
                false,
                NonRecoverableCategory::AccountOrLoginRequired,
            ),
            (
                Some("Session expired, login required"),
                false,
                NonRecoverableCategory::AccountOrLoginRequired,
            ),
            (
                Some("Plugin reports account is not configured (missing required credentials)"),
                false,
                NonRecoverableCategory::ConfigMissing,
            ),
            (
                Some("Bundled Node.js/npm is missing from application resources"),
                false,
                NonRecoverableCategory::ConfigMissing,
            ),
            (
                Some("Plugin bridge script not found at /app/resources/plugin-bridge-dist.mjs"),
                false,
                NonRecoverableCategory::ConfigMissing,
            ),
            (
                Some("Gateway error: Max reconnect attempts exceeded (10)"),
                true,
                NonRecoverableCategory::EgressBlocked,
            ),
        ];

        for (detail, egress_blocked, expected_cat) in non_recoverable_cases {
            let decision = classify_channel_failure(detail, egress_blocked);
            assert_eq!(
                decision,
                SelfHealDecision::NonRecoverable {
                    category: expected_cat,
                    reason: match decision {
                        SelfHealDecision::NonRecoverable { reason, .. } => reason,
                        _ => "",
                    },
                },
                "expected NonRecoverable({expected_cat:?}) for detail={detail:?} egress_blocked={egress_blocked}"
            );
        }
    }

    #[test]
    fn tracker_enforces_exponential_backoff_cap_stable_reset_and_cancel() {
        let policy = SelfHealPolicy {
            backoff_schedule: vec![
                Duration::from_millis(30),
                Duration::from_millis(60),
                Duration::from_millis(120),
                Duration::from_millis(300),
            ],
            stable_reset_window: Duration::from_millis(60),
        };
        let mut tracker = ChannelSelfHealTracker::new(policy);
        let key = ("agent-1".to_string(), "ch-wecom".to_string());
        let t0 = Instant::now();

        // First observation schedules attempt 1 at +30ms (tier 0).
        let s1 = tracker.observe_recoverable_failure(&key, t0, 0);
        assert_eq!(s1.delay, Duration::from_millis(30));
        assert!(!tracker.is_due(&key, t0 + Duration::from_millis(20)));
        assert!(tracker.is_due(&key, t0 + Duration::from_millis(30)));

        // Repeated observations before due time must not push back next_attempt_at.
        let s1_repeat =
            tracker.observe_recoverable_failure(&key, t0 + Duration::from_millis(15), 0);
        assert_eq!(s1_repeat.next_attempt_at, s1.next_attempt_at);

        // Attempt 1 fails -> next delay 60ms (tier 1).
        let (attempts, next_delay) =
            tracker.record_attempt(&key, t0 + Duration::from_millis(30), false, 0);
        assert_eq!(attempts, 1);
        assert_eq!(next_delay, Duration::from_millis(60));
        assert!(!tracker.is_due(&key, t0 + Duration::from_millis(80)));
        assert!(tracker.is_due(&key, t0 + Duration::from_millis(90)));

        // Attempt 2 fails -> next delay 120ms (tier 2).
        let (attempts, next_delay) =
            tracker.record_attempt(&key, t0 + Duration::from_millis(90), false, 0);
        assert_eq!(attempts, 2);
        assert_eq!(next_delay, Duration::from_millis(120));

        // Attempt 3 fails -> next delay 300ms (tier 3, capped).
        let (attempts, next_delay) =
            tracker.record_attempt(&key, t0 + Duration::from_millis(210), false, 0);
        assert_eq!(attempts, 3);
        assert_eq!(next_delay, Duration::from_millis(300));

        // Attempt 4, 5, 6 still keep retrying at 300ms cap (no finite give-up deadlock!).
        let (attempts, next_delay) =
            tracker.record_attempt(&key, t0 + Duration::from_millis(510), false, 0);
        assert_eq!(attempts, 4);
        assert_eq!(next_delay, Duration::from_millis(300));
        let (attempts, next_delay) =
            tracker.record_attempt(&key, t0 + Duration::from_millis(810), false, 0);
        assert_eq!(attempts, 5);
        assert_eq!(next_delay, Duration::from_millis(300));

        // Attempt 6 succeeds, then stays healthy for 60ms -> backoff resets to tier 0.
        let t_ok = t0 + Duration::from_millis(1110);
        let (attempts, _) = tracker.record_attempt(&key, t_ok, true, 0);
        assert_eq!(attempts, 6);
        assert_eq!(tracker.observe_healthy(&key, t_ok), None);
        assert_eq!(
            tracker.observe_healthy(&key, t_ok + Duration::from_millis(30)),
            None
        );
        assert_eq!(
            tracker.observe_healthy(&key, t_ok + Duration::from_millis(60)),
            Some(6)
        );
        assert_eq!(tracker.consecutive_attempts(&key), 0);

        // Next failure after full recovery starts cleanly at tier 0 (30ms).
        let t_next = t_ok + Duration::from_millis(100);
        let s_reset = tracker.observe_recoverable_failure(&key, t_next, 0);
        assert_eq!(s_reset.delay, Duration::from_millis(30));

        // Manual stop/remove cancels pending self-heal immediately.
        tracker.cancel(&key);
        assert!(!tracker.is_due(&key, t_next + Duration::from_secs(10)));
    }

    #[test]
    fn health_state_needs_self_heal_covers_functional_degradation_and_process_death() {
        let mut degraded = ImHealthState::default();
        degraded.status = ImStatus::Error;
        degraded.error_kind = Some(ImErrorKind::FunctionalDegradation);
        degraded.error_message = Some("Gateway error: Max reconnect attempts exceeded (10)".into());
        assert!(health_state_needs_self_heal(&degraded));

        let mut dead = ImHealthState::default();
        dead.status = ImStatus::Error;
        dead.error_kind = Some(ImErrorKind::ProcessDeath);
        assert!(health_state_needs_self_heal(&dead));

        let mut online = ImHealthState::default();
        online.status = ImStatus::Online;
        assert!(!health_state_needs_self_heal(&online));

        let mut qr = ImHealthState::default();
        qr.status = ImStatus::AwaitingQr;
        assert!(!health_state_needs_self_heal(&qr));
    }

    #[test]
    fn simulated_bridge_503_degradation_drives_backoff_and_preserves_persisted_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let health_path = dir.path().join("state.json");
        let health = crate::im::health::HealthManager::new(health_path.clone());

        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            // Seed an active peer session binding that must survive self-heal restarts.
            health
                .set_active_sessions(vec![crate::im::types::ImActiveSession {
                    session_key: "agent:a1:openclaw:wecom:private:u1".to_string(),
                    session_id: "sess-keep-001".to_string(),
                    source_type: crate::im::types::ImSourceType::Private,
                    source_id: Some("u1".to_string()),
                    source_display_name: Some("Alice".to_string()),
                    workspace_path: "/tmp/ws".to_string(),
                    message_count: 12,
                    last_active: "2026-12-29T00:00:00Z".to_string(),
                    metadata_birth_pending: false,
                    metadata_indexed: true,
                    last_sender_name: None,
                    weixin_quota_exhausted: false,
                }])
                .await;
            health.set_status(ImStatus::Online).await;
            health.persist().await.unwrap();

            // Simulate Bridge functional degradation after 3x 503 responses.
            health
                .set_functional_degraded(
                    "Gateway error: Max reconnect attempts exceeded (10)".to_string(),
                )
                .await;
            let state = health.get_state().await;
            assert!(health_state_needs_self_heal(&state));
            assert!(classify_channel_failure(state.error_message.as_deref(), false).is_recoverable());

            // Reload from disk as a restarted Bridge channel does: active session is preserved.
            let reloaded = crate::im::health::HealthManager::new(health_path);
            let reloaded_state = reloaded.get_state().await;
            assert_eq!(reloaded_state.active_sessions.len(), 1);
            assert_eq!(reloaded_state.active_sessions[0].session_id, "sess-keep-001");
        });
    }
}
