//! Display classification never confers a lease. Only a new host-owned task
//! can acquire one, and its durable parent set is changed under task control.
use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskAudience {
    UserAutomation,
    InternalWatcher,
    System,
    Unclassified,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LeaseKind {
    ExclusiveSingleMatter,
    SharedWatchers,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskLeasePolicy {
    pub kind: LeaseKind,
    pub generation: u64,
    pub parent_ids: Vec<String>,
}

// Chinese text and punctuation can delimit an ASCII keyword without spaces.
fn word_contexts<'a>(
    name: &'a str,
    word: &'static str,
) -> impl Iterator<Item = (&'a str, &'a str)> {
    name.match_indices(word).filter_map(move |(index, _)| {
        let before = &name[..index];
        let after = &name[index + word.len()..];
        if before
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
            || after
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
        {
            return None;
        }
        Some((before, after))
    })
}

pub fn classify_task_audience(task: &Task) -> TaskAudience {
    if task.managed_kind.is_some() {
        return TaskAudience::System;
    }
    if let Some(explicit) = task.audience {
        return explicit;
    }
    let detector = task.effective_trigger().is_command();
    let name = task.name.to_ascii_lowercase();
    let contains = |words: &[&str]| words.iter().any(|word| name.contains(*word));
    let poll = word_contexts(&name, "poll").next().is_some();
    let watch = word_contexts(&name, "watch").any(|(before, _)| {
        let previous = before
            .trim_end()
            .rsplit(|c: char| !c.is_ascii_alphanumeric())
            .next();
        !matches!(previous, Some("apple" | "smart"))
    });
    // Only narrow the existing strong CI markers. A bare token elsewhere
    // may prevent promotion, but must never silently mute a task.
    let review_ci = word_contexts(&name, "ci").any(|(before, after)| {
        before.ends_with("pr/")
            || before.ends_with(' ')
            || after.starts_with(' ')
            || after.starts_with("巡检")
    });
    let review = (review_ci
        || contains(&["pr巡检", "pr #", "pr#", "pull request", "github actions"]))
        && (watch || poll || contains(&["巡检", "跟进", "检查", "盯", "续接", "补跑"]));
    let continuation = contains(&["续接", "补跑", "resume after", "retry once"])
        && (detector
            || matches!(
                task.execution_mode,
                TaskExecutionMode::Once | TaskExecutionMode::Scheduled
            ));
    if review || continuation || (detector && task.parent_matter_id.is_some()) {
        return TaskAudience::InternalWatcher;
    }
    let eligible_schedule = match task.execution_mode {
        TaskExecutionMode::Recurring => {
            task.cron_expression
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
                || (!detector && task.interval_minutes.is_some_and(|m| m > 0))
        }
        TaskExecutionMode::Scheduled => !detector && task.dispatch_at.is_some_and(|ts| ts > 0),
        _ => false,
    };
    if eligible_schedule
        && task.end_conditions.is_none()
        && task.parent_matter_id.is_none()
        && !watch
        && !poll
        && word_contexts(&name, "ci").next().is_none()
        && !contains(&[
            "续接",
            "补跑",
            "临时",
            "pr #",
            "pr#",
            "github actions",
            "release-",
            "main test",
            "主干 test",
            "终态守卫",
            "盯守",
        ])
    {
        return TaskAudience::UserAutomation;
    }
    TaskAudience::Unclassified
}

impl TaskStore {
    pub(super) async fn set_audience(
        &self,
        id: &str,
        audience: TaskAudience,
        summary: Option<String>,
    ) -> Result<Task, String> {
        let _control = crate::task_scheduler::acquire_task_control(id).await;
        self.ensure_writable()?;
        let mut inner = self.inner.write().await;
        let mut next = inner.clone();
        let row = next.get_mut(id).ok_or("Task not found")?;
        if row.deleted
            || row.managed_kind.is_some()
            || row.continuity.revoked
            || audience == TaskAudience::System
        {
            return Err("Task cannot be reclassified".into());
        }
        if audience != TaskAudience::InternalWatcher {
            // Reclassification cannot restore an old automatic stop capability.
            row.lease_policy = None;
            row.parent_matter_id = None;
        }
        row.audience = Some(audience);
        notification::freeze_desktop_default(row);
        if let Some(text) = summary {
            let text = text.trim();
            if text.contains(['\r', '\n']) || text.chars().count() > 180 {
                return Err("Expected a short single-line summary".into());
            }
            row.human_summary = (!text.is_empty()).then(|| text.to_owned());
        }
        let saved = row.clone();
        Self::persist_locked(&self.jsonl_path, &next)?;
        *inner = next;
        Ok(saved)
    }

    pub(crate) async fn create_matter_watcher(
        &self,
        input: TaskCreateDirectInput,
        parent_ids: Vec<String>,
    ) -> Result<Task, String> {
        if parent_ids.is_empty()
            || input.managed_kind.is_some()
            || input.executor != TaskExecutor::Agent
        {
            return Err("Expected a new ordinary agent watcher with active parents".into());
        }
        let lease = TaskLeasePolicy {
            kind: if parent_ids.len() == 1 {
                LeaseKind::ExclusiveSingleMatter
            } else {
                LeaseKind::SharedWatchers
            },
            generation: now_ms() as u64,
            parent_ids,
        };
        self.create_direct_with_binding(
            input,
            TransitionActor::System,
            Some(TransitionSource::Scheduler),
            "created (matter watcher)",
            session_metadata_exists,
            TaskBinding::MatterWatcher(lease),
        )
        .await
    }

    pub async fn retire_internal_watchers_for_matter(
        &self,
        matter_id: &str,
        expected_generation_map: &HashMap<String, u64>,
    ) -> Result<(), String> {
        self.ensure_writable()?;
        for (id, expected) in expected_generation_map {
            let control = crate::task_scheduler::acquire_task_control(id).await;
            let mut inner = self.inner.write().await;
            let Some(mut row) = inner.get(id).cloned() else {
                continue;
            };
            if row.deleted
                || row.managed_kind.is_some()
                || row.audience != Some(TaskAudience::InternalWatcher)
            {
                continue;
            }
            let Some(lease) = row.lease_policy.as_mut() else {
                continue;
            };
            if lease.generation != *expected
                || *expected == 0
                || !lease.parent_ids.iter().any(|p| p == matter_id)
                || row
                    .parent_matter_id
                    .as_ref()
                    .is_none_or(|p| !lease.parent_ids.contains(p))
            {
                continue;
            }
            if lease.parent_ids.len() > 1 || lease.kind == LeaseKind::SharedWatchers {
                lease.parent_ids.retain(|p| p != matter_id);
                row.parent_matter_id = lease.parent_ids.first().cloned();
                if lease.parent_ids.len() == 1 {
                    lease.kind = LeaseKind::ExclusiveSingleMatter;
                }
                let mut next = inner.clone();
                next.insert(id.clone(), row);
                Self::persist_locked(&self.jsonl_path, &next)?;
                *inner = next;
                continue;
            }
            if row.parent_matter_id.as_deref() != Some(matter_id) {
                continue;
            }
            // Persist the barrier before cancelling anything. On crash recovery
            // every scheduler entry point sees revoked, even a manual wake.
            if !row.continuity.revoked {
                let now = now_ms();
                row.continuity.revoke(now);
                row.status_history.push(StatusTransition {
                    from: Some(row.status),
                    to: TaskStatus::Stopped,
                    at: now,
                    actor: TransitionActor::System,
                    source: Some(TransitionSource::Scheduler),
                    message: Some("Parent matter closed".into()),
                });
                row.status = TaskStatus::Stopped;
                row.updated_at = now;
                let mut next = inner.clone();
                next.insert(id.clone(), row);
                Self::persist_locked(&self.jsonl_path, &next)?;
                *inner = next;
            }
            drop(inner);
            crate::task_scheduler::get_task_scheduler()
                .stop_with_control_held(id, &control)
                .await?;
            if self.trigger_state_path(id)?.exists() {
                self.cancel_pending_activation(id).await?;
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn cmd_task_set_audience(
    state: tauri::State<'_, ManagedTaskStore>,
    id: String,
    audience: TaskAudience,
    human_summary: Option<String>,
) -> Result<Task, String> {
    state.set_audience(&id, audience, human_summary).await
}
