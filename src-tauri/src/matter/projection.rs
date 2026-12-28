use super::*;
use std::collections::HashSet;

const HOUR: i64 = 3_600_000;
const DORMANT_THRESHOLD_MS: i64 = HOUR / 2;
const NEEDS_ME_DEMOTE_MS: i64 = 72 * HOUR;
const AUTO_ARCHIVE_MS: i64 = 168 * HOUR;
const UNBOUNDED_WAIT_MAX_MS: i64 = 24 * HOUR;

#[derive(Default)]
pub(super) struct LiveActivityEvidence {
    pub running_turns: HashSet<(String, String)>,
    pub active_goals: HashSet<String>,
    pub active_watchers: HashSet<String>,
}

impl LiveActivityEvidence {
    pub async fn collect(store: &MatterStore) -> Result<Self, String> {
        let mut live = Self::default();
        let (goals, watchers) = {
            let state = store.lock()?;
            let mut goals = HashSet::new();
            let mut watchers = HashSet::new();
            for row in state.snapshot.records.values() {
                goals.extend(row.source_anchor.goal_id.iter().cloned());
                watchers.extend(row.linked_watcher_task_ids.iter().cloned());
            }
            (goals, watchers)
        };
        for id in goals {
            if crate::session_goal::get_session_goal_manager()
                .get(&id)
                .await
                .ok()
                .flatten()
                .is_some_and(|g| g.status == crate::session_goal::GoalStatus::Active)
            {
                live.active_goals.insert(id);
            }
        }
        if let Some(tasks) = crate::task::get_task_store() {
            use crate::task::TaskStatus;
            for id in watchers {
                if tasks.get(&id).await.is_some_and(|t| {
                    matches!(
                        t.status,
                        TaskStatus::Running | TaskStatus::Todo | TaskStatus::Verifying
                    )
                }) {
                    live.active_watchers.insert(id);
                }
            }
        }
        if let Some(manager) = crate::management_api::get_sidecar_state() {
            if let Ok(manager) = manager.lock() {
                for (session, generation) in manager.live_sidecar_set() {
                    if let Some(turn) = manager
                        .matter_session_source(&session, generation)
                        .and_then(|s| s.active_turn_id)
                    {
                        live.running_turns.insert((session, turn));
                    }
                }
            }
        }
        Ok(live)
    }
}

pub(super) struct LifecycleProjection {
    pub status: &'static str,
    pub section: &'static str,
    pub active: bool,
    pub muted: bool,
    pub grace: bool,
}

pub(super) fn derive_lifecycle_projection(
    row: &MatterRecord,
    live: &LiveActivityEvidence,
    legacy: bool,
    ts: i64,
) -> LifecycleProjection {
    let age = ts.saturating_sub(row.updated_at_ms);
    let anchor = &row.source_anchor;
    let trace = row.host_trace.as_ref();
    let running = |turn: &String| {
        live.running_turns
            .contains(&(anchor.session_id.clone(), turn.clone()))
    };
    let active = !legacy
        && !matches!(row.status, Status::Archived | Status::Delivered)
        && (running(&anchor.turn_id)
            || trace.is_some_and(|t| {
                t.source_turn_ids.iter().any(running)
                    || t.pending.keys().any(|k| {
                        ["reply:", "file:", "goal:"]
                            .iter()
                            .any(|p| k.starts_with(p))
                    })
            })
            || anchor
                .goal_id
                .as_ref()
                .is_some_and(|id| live.active_goals.contains(id))
            || row
                .linked_watcher_task_ids
                .iter()
                .any(|id| live.active_watchers.contains(id))
            || row.external_waits.iter().any(|w| {
                w.input.not_before_ms.map_or_else(
                    || {
                        w.input.kind == WaitKind::External
                            && ts.saturating_sub(w.since_ms) < UNBOUNDED_WAIT_MAX_MS
                    },
                    |at| at > ts,
                )
            }));
    let needs = !legacy && (row.blocked() || (!active && trace.is_some_and(|t| t.blocked)));
    let muted = needs && age >= NEEDS_ME_DEMOTE_MS;
    let day = |ms| {
        chrono::DateTime::from_timestamp_millis(ms)
            .map(|t| t.with_timezone(&chrono::Local).date_naive())
    };
    let done = if !legacy && day(ts) == day(row.updated_at_ms) {
        "completed_today"
    } else {
        "earlier"
    };
    let (status, section) =
        if row.status == Status::Archived || (!needs && !active && age >= AUTO_ARCHIVE_MS) {
            ("archived", "earlier")
        } else if needs {
            ("needs_me", if muted { "earlier" } else { "needs_me" })
        } else if active {
            ("in_progress", "in_progress")
        } else if !legacy && row.status == Status::Delivered {
            ("delivered", done)
        } else if trace
            .is_some_and(|t| t.pending.is_empty() && (t.ended.is_some() || !t.finished.is_empty()))
        {
            ("ended", done)
        } else {
            ("dormant", "earlier")
        };
    LifecycleProjection {
        status,
        section,
        active,
        muted,
        grace: status == "dormant" && age >= DORMANT_THRESHOLD_MS,
    }
}

// Only consider requests already present at startup. An unreadable request
// ledger is not proof that a request disappeared.
pub(super) async fn reconcile_pending(store: &MatterStore) -> Result<(), String> {
    let pending = {
        let state = store.lock()?;
        state
            .snapshot
            .records
            .values()
            .filter_map(|r| {
                let trace = r.host_trace.as_ref()?;
                (!trace.pending.is_empty())
                    .then(|| (r.source_anchor.session_id.clone(), trace.pending.clone()))
            })
            .collect::<Vec<_>>()
    };
    if pending.is_empty() {
        return Ok(());
    }
    let path = store.root.join("inbox-requests");
    let mut requests = HashSet::new();
    if path.try_exists().map_err(err)? {
        for file in std::fs::read_dir(path).map_err(err)? {
            let path = file.map_err(err)?.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let v: Value =
                serde_json::from_slice(&std::fs::read(path).map_err(err)?).map_err(err)?;
            if matches!(
                v["state"].as_str(),
                Some("awaiting_reply" | "pending_dispatch")
            ) {
                if let Some(id) = v["messageId"].as_str() {
                    if let (Some(from), Some(to)) =
                        (v["fromSessionId"].as_str(), v["toSessionId"].as_str())
                    {
                        requests.insert((from.to_string(), format!("reply:{id}"), to.to_string()));
                    }
                }
            }
        }
    }
    let live = LiveActivityEvidence::collect(store).await?;
    for (session, entries) in pending {
        for (key, target) in entries {
            if key.strip_prefix("file:").is_some_and(|turn| {
                live.running_turns
                    .contains(&(session.clone(), turn.to_owned()))
            }) || requests.contains(&(session.clone(), key.clone(), target.clone()))
            {
                continue;
            }
            if let Some(id) = key.strip_prefix("goal:") {
                match crate::session_goal::get_session_goal_manager()
                    .get(id)
                    .await
                {
                    Ok(None) => (),
                    Ok(Some(g)) if g.status != crate::session_goal::GoalStatus::Active => (),
                    _ => continue,
                }
            } else if !key.starts_with("reply:") && !key.starts_with("file:") {
                continue;
            }
            if store.finish_with_keys(&key, &target, false, now(), &[])? {
                let mut state = store.lock()?;
                if let Some(ledger) = state.ledger.as_mut() {
                    ledger.interrupt(&key, &target)?;
                }
            }
        }
    }
    Ok(())
}
