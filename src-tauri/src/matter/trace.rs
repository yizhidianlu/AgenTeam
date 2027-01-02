//! Host-only execution facts. The legacy writer owns the lock and authorization.
use super::*;
use crate::durable_journal::DurableRecordJournal;
use crate::task::write_atomic_text;
use collector::ArtifactRef;
use std::{collections::BTreeSet, fs};
const ID: &str = "matters-v2";
const LIMIT: usize = 4 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum MatterEngineMode {
    Wave1Only,
    Wave1ShadowV2,
}
impl MatterEngineMode {
    pub fn read(root: &Path) -> Self {
        Self::resolve(root, std::env::var("AGENTEAM_MATTER_ENGINE").ok())
    }
    fn resolve(root: &Path, env: Option<String>) -> Self {
        let mode = env.or_else(|| {
            let config: Value =
                serde_json::from_slice(&fs::read(root.join("config.json")).ok()?).ok()?;
            Some(config["matterEngineMode"].as_str()?.to_owned())
        });
        match mode.as_deref() {
            Some("shadow" | "wave1_shadow_v2") => Self::Wave1ShadowV2,
            _ => Self::Wave1Only,
        }
    }
}
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Span {
    parent_span_id: String,
    target_team_id: Option<String>,
    request_id: String,
    target_session_id: String,
    kind: String,
    started_at_ms: i64,
    ended_at_ms: Option<i64>,
    failed: bool,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Trace {
    interrupted: bool,
    work_key: Option<String>,
    spans: BTreeMap<String, Span>,
    final_reply: Option<Value>,
    artifacts: BTreeMap<String, ArtifactRef>,
    actions: Vec<Value>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Matter {
    id: String,
    team_id: String,
    workspace_id: String,
    owner_employee_id: String,
    // Keep absent defaults out of old journal checksums.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    participant_employee_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    watcher_generations: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    suppressed: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    legacy_history: bool,
    revision: u64,
    title: String,
    source_anchor: SourceAnchor,
    created_at_ms: i64,
    updated_at_ms: i64,
    confidence_tier: Confidence,
    turns: Vec<String>,
    blocked: bool,
    archived: bool,
    delivered: bool,
    waits: Vec<ExternalWait>,
    watchers: Vec<String>,
    trace: Trace,
}
pub(crate) fn title(s: &str) -> Option<String> {
    let t = excerpt(s);
    (!t.is_empty()).then_some(t)
}
fn asks_user(text: &str) -> bool {
    let text = text.trim_end();
    if !text.ends_with(['?', '？']) || text.matches("\x60\x60\x60").count() % 2 == 1 {
        return false;
    }
    let line = text
        .lines()
        .next_back()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if line.starts_with(['>', '"', '“', '「', '\x60'])
        || line.contains("://")
        || line.contains("难道")
    {
        return false;
    }
    let last = line
        .rsplit(['。', '！', '!', '；'])
        .next()
        .unwrap_or_default()
        .trim();
    [
        "请确认",
        "需要你",
        "需要您",
        "是否",
        "你希望",
        "您希望",
        "你想",
        "您想",
        "请问",
        "要不要",
        "可以吗",
        "还是",
        "继续吗",
        "同意吗",
        "确认吗",
        "选哪个",
        "would you",
        "do you",
        "should i",
        "shall i",
        "please confirm",
        "which option",
        "can you",
    ]
    .iter()
    .any(|prompt| last.contains(prompt))
}
fn excerpt(s: &str) -> String {
    evidence::safe_excerpt(s)
        .unwrap_or_default()
        .chars()
        .take(80)
        .collect()
}
#[derive(Clone, Default, Serialize, Deserialize)]
struct Snapshot {
    seq: u64,
    seen: BTreeSet<String>,
    rows: BTreeMap<String, Matter>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Event {
    seq: u64,
    idempotency_key: String,
    row: Matter,
}
impl Snapshot {
    fn apply(&mut self, mut event: Event) {
        self.seq = event.seq;
        if self.seen.insert(event.idempotency_key) {
            if let Some(old) = self.rows.get_mut(&event.row.id) {
                let mut spans = std::mem::take(&mut old.trace.spans);
                spans.extend(std::mem::take(&mut event.row.trace.spans));
                event.row.trace.spans = spans;
            }
            self.rows.insert(event.row.id.clone(), event.row);
        }
    }
}
pub(super) struct ShadowWriter {
    dir: PathBuf,
    journal: DurableRecordJournal<Event>,
}

impl ShadowWriter {
    fn persist(&mut self, events: Vec<Event>, checkpoint: Option<&Snapshot>) -> Result<(), String> {
        #[cfg(test)]
        io_probe(5);
        for event in events {
            self.journal.append(now(), 0, event)?;
        }
        if let Some(data) = checkpoint {
            write_atomic_text(
                &self.dir.join("snapshot.json"),
                &serde_json::to_string(data).map_err(err)?,
            )?;
            let path = self.dir.join("wal.jsonl");
            write_atomic_text(&path, "")?;
            self.journal = DurableRecordJournal::open_strict(path, ID, 1, LIMIT)?.0;
        }
        Ok(())
    }
}

type Sink = std::sync::Arc<Mutex<ShadowWriter>>;
pub(super) struct Ledger {
    data: Snapshot,
    writer: Option<Sink>,
    deferred: bool,
    pending: Vec<Event>,
    comparisons: std::collections::VecDeque<(String, Value)>,
}
impl Ledger {
    pub fn open(root: &Path) -> Result<Self, String> {
        let dir = root.join(ID);
        fs::create_dir_all(&dir).map_err(err)?;
        let mut data: Snapshot = match fs::read(dir.join("snapshot.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(err)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Snapshot::default(),
            Err(e) => return Err(err(e)),
        };
        let path = dir.join("wal.jsonl");
        let (writer, entries) = DurableRecordJournal::<Event>::open_strict(path, ID, 1, LIMIT)?;
        for entry in entries {
            if entry.event.seq <= data.seq {
                continue;
            }
            if entry.event.seq != data.seq + 1 {
                return Err("Trace journal gap".into());
            }
            data.apply(entry.event);
        }
        Ok(Self {
            data,
            writer: Some(std::sync::Arc::new(Mutex::new(ShadowWriter {
                dir,
                journal: writer,
            }))),
            deferred: false,
            pending: Vec::new(),
            comparisons: Default::default(),
        })
    }
    fn commit(&mut self, key: String, mut row: Matter) -> Result<(), String> {
        if self.data.seen.contains(&key) {
            return Ok(());
        }
        // Spans are append-only facts. Append only changed entries, including
        // transitions to a terminal state. The checkpoint keeps the full index.
        if let Some(old) = self.data.rows.get(&row.id) {
            row.trace
                .spans
                .retain(|k, v| old.trace.spans.get(k) != Some(v));
        }
        let event = Event {
            seq: self.data.seq + 1,
            idempotency_key: key,
            row,
        };
        let writer = self.writer.as_ref().ok_or("Trace journal needs recovery")?;
        self.data.apply(event.clone());
        if self.deferred {
            self.pending.push(event);
            return Ok(());
        }
        // Startup replay and standalone ledgers have no MatterStore guard.
        let checkpoint = (event.seq.is_multiple_of(128)).then_some(&self.data);
        writer.lock().map_err(err)?.persist(vec![event], checkpoint)
    }

    pub(super) fn defer_writes(&mut self) {
        self.deferred = true;
    }

    pub(super) fn sequence(&self) -> u64 {
        self.data.seq
    }
    pub(super) fn pending_writer(&self, before: u64) -> Option<Sink> {
        if self.data.seq == before || self.pending.is_empty() {
            None
        } else {
            self.writer.clone()
        }
    }

    // Serialize drains before taking the batch. Concurrent guards may finish in
    // either order, but the queue always reflects primary commit order.
    pub(super) fn flush(store: &MatterStore, sink: Sink) {
        let disable = || {
            if let Ok(mut state) = store.state.lock() {
                state.shadow_error = true;
                state.ledger = None;
            }
        };
        let Ok(mut writer) = sink.lock() else {
            disable();
            return;
        };
        let (events, checkpoint) = {
            let Ok(mut state) = store.state.lock() else {
                return;
            };
            let Some(ledger) = state.ledger.as_mut() else {
                return;
            };
            let events = std::mem::take(&mut ledger.pending);
            if events.is_empty() {
                return;
            }
            let checkpoint = events
                .iter()
                .any(|e| e.seq.is_multiple_of(128))
                .then(|| ledger.data.clone());
            (events, checkpoint)
        };
        // Fence a failed append before allowing another drain.
        if writer.persist(events, checkpoint.as_ref()).is_err() {
            disable();
        }
    }

    pub fn observe(&mut self, r: &MatterRecord) -> Result<(), String> {
        self.sync(r, false)
    }
    pub fn has_archive(&self, id: &str, legacy: bool) -> bool {
        self.data
            .rows
            .get(id)
            .is_some_and(|r| r.archived && r.legacy_history == legacy)
    }
    pub fn suppress(&mut self, id: &str) -> Result<(), String> {
        let Some(mut r) = self.data.rows.get(id).filter(|r| !r.suppressed).cloned() else {
            return Ok(());
        };
        r.suppressed = true;
        r.trace.actions.push(json!({"kind":"remove","atMs":now()}));
        self.commit(format!("suppress:{id}"), r)
    }
    pub fn reconcile_removed(
        &mut self,
        snapshot: &storage::Snapshot,
        history: &BTreeMap<String, MatterRecord>,
    ) -> Result<(), String> {
        let ids: Vec<_> = self
            .data
            .rows
            .keys()
            .filter(|id| {
                !snapshot.records.contains_key(*id)
                    && !snapshot.archived.contains(*id)
                    && !history.contains_key(*id)
            })
            .cloned()
            .collect();
        for id in ids {
            self.suppress(&id)?;
        }
        Ok(())
    }
    pub fn sync(&mut self, r: &MatterRecord, legacy_history: bool) -> Result<(), String> {
        let prior = self.data.rows.get(&r.id);
        if prior.is_some_and(|p| {
            p.revision >= r.revision
                && p.legacy_history == legacy_history
                && p.participant_employee_ids == r.participant_employee_ids
                && p.watcher_generations == r.watcher_generations
                && p.archived == (r.status == Status::Archived)
        }) {
            return Ok(());
        }
        let mut trace = prior.map(|p| p.trace.clone()).unwrap_or_default();
        let mut anchor = r.source_anchor.clone();
        if r.decisions.iter().any(|d| {
            d.status == DecisionStatus::Resolved
                && d.resolved_at_ms.is_some_and(|at| {
                    trace
                        .final_reply
                        .as_ref()
                        .and_then(|v| v["atMs"].as_i64())
                        .is_some_and(|ts| at >= ts)
                })
        }) {
            trace.final_reply = None;
        }
        anchor.quote = excerpt(&anchor.quote);
        let mut turns = vec![anchor.turn_id.clone()];
        if let Some(t) = &r.host_trace {
            turns.extend(t.source_turn_ids.clone());
            trace.work_key = t
                .merge_keys
                .iter()
                .find_map(|k| k.strip_prefix("work:").map(String::from));
            for (k, target) in t.pending.iter().chain(&t.finished) {
                let pending = t.pending.contains_key(k);
                if pending && !trace.spans.contains_key(k) {
                    trace.interrupted = false;
                    trace.final_reply = None;
                }
                let span = trace.spans.entry(k.clone()).or_insert_with(|| Span {
                    parent_span_id: anchor.turn_id.clone(),
                    target_team_id: None,
                    request_id: k.clone(),
                    target_session_id: target.clone(),
                    kind: if k.starts_with("reply:") {
                        "dispatch"
                    } else if k.starts_with("goal:") {
                        "goal"
                    } else {
                        "user_turn"
                    }
                    .into(),
                    started_at_ms: r.updated_at_ms,
                    ended_at_ms: None,
                    failed: false,
                });
                if !pending && span.ended_at_ms.is_none() {
                    span.ended_at_ms = Some(r.updated_at_ms);
                    span.failed = t.blocked;
                }
            }
        }
        let title = excerpt(&r.title);
        if prior.is_some_and(|p| p.title != title) {
            trace
                .actions
                .push(json!({"kind":"rename","revision":r.revision,"title":title}));
        }
        if r.status == Status::Archived {
            trace
                .actions
                .push(json!({"kind":"archive","revision":r.revision}));
        }
        for d in &r.decisions {
            let action = json!({"kind":"question","id":d.input.decision_id,"state":d.status,"actionId":d.claimed_action_id});
            if !trace.actions.contains(&action) {
                trace.actions.push(action);
            }
        }
        self.commit(
            format!("sync:{}:{}:{legacy_history}", r.id, r.revision),
            Matter {
                id: r.id.clone(),
                team_id: r.team_id.clone(),
                workspace_id: r.workspace_id.clone(),
                owner_employee_id: r.owner_employee_id.clone(),
                participant_employee_ids: r.participant_employee_ids.clone(),
                watcher_generations: r.watcher_generations.clone(),
                suppressed: false,
                legacy_history,
                revision: r.revision,
                title,
                source_anchor: anchor,
                created_at_ms: r.created_at_ms,
                updated_at_ms: r.updated_at_ms,
                confidence_tier: r.confidence_tier,
                turns,
                blocked: r.blocked() || r.host_trace.as_ref().is_some_and(|t| t.blocked),
                archived: r.status == Status::Archived,
                delivered: r.status == Status::Delivered,
                waits: r
                    .external_waits
                    .iter()
                    .cloned()
                    .map(|mut w| {
                        w.input.reason = excerpt(&w.input.reason);
                        w.input.r#ref.clear();
                        w
                    })
                    .collect(),
                watchers: r.linked_watcher_task_ids.clone(),
                trace,
            },
        )?;
        self.compare(r);
        Ok(())
    }
    fn compare(&mut self, r: &MatterRecord) {
        let live = LiveActivityEvidence::default();
        if let Some(v) = self.data.rows.get(&r.id) {
            let old = projection::derive_lifecycle_projection(r, &live, false, now());
            let new = v.project(&live, false);
            if new["status"] != old.status || new["hasActiveEvidence"] != old.active {
                if self.comparisons.len() >= 128 {
                    self.comparisons.pop_front();
                }
                self.comparisons.push_back((
                    r.team_id.clone(),
                    json!({
                        "sequence":self.data.seq,"wave1":old.status,"v2":new["status"],
                        "activityChanged":new["hasActiveEvidence"]!=old.active
                    }),
                ));
            }
        }
    }
    pub fn interrupt(&mut self, key: &str, target: &str) -> Result<(), String> {
        let Some(mut row) = self
            .data
            .rows
            .values()
            .find(|r| {
                r.trace
                    .spans
                    .get(key)
                    .is_some_and(|s| s.target_session_id == target)
            })
            .cloned()
        else {
            return Ok(());
        };
        row.trace.interrupted = true;
        row.trace
            .actions
            .push(json!({"kind":"interrupted","requestId":key}));
        self.commit(format!("interrupted:{}:{key}", row.id), row)
    }
    #[cfg(test)]
    pub fn finish(
        &mut self,
        id: &str,
        message: &str,
        text: &str,
        base: &Path,
        edits: &[String],
    ) -> Result<(), String> {
        let key = format!("final:{id}:{message}");
        if self.data.seen.contains(&key) || text.trim().is_empty() {
            return Ok(());
        }
        let r = self.data.rows.get(id).ok_or("Unknown trace")?.clone();
        if r.archived
            || r.trace
                .spans
                .values()
                .any(|s| s.kind.ends_with("dispatch") && s.ended_at_ms.is_none())
        {
            return Ok(());
        }
        let items = collector::collect(text, edits, base, r.created_at_ms);
        self.publish(r, message, text, items)
    }
    fn publish(
        &mut self,
        mut r: Matter,
        message: &str,
        text: &str,
        items: BTreeMap<String, ArtifactRef>,
    ) -> Result<(), String> {
        let key = format!("final:{}:{message}", r.id);
        for (k, mut item) in items {
            use sha2::{Digest, Sha256};
            let k = format!("{:x}", Sha256::digest(k.as_bytes()));
            if !item.path_or_url.starts_with("https://")
                || clean(&item.path_or_url) != item.path_or_url
            {
                item.path_or_url.clear();
            }
            if let Some(old) = r.trace.artifacts.get(&k) {
                item.version = old.version + u64::from(old.sha256 != item.sha256);
            }
            r.trace.artifacts.insert(k, item);
        }
        r.updated_at_ms = now();
        r.trace.final_reply = Some(
            json!({"messageId":message,"atMs":r.updated_at_ms,"asksUserQuestion":r.blocked || asks_user(text)}),
        );
        self.commit(key, r)
    }
    #[cfg(test)]
    fn list(&self, live: &LiveActivityEvidence) -> Vec<Value> {
        self.visible_list(live, None, false, false)
    }
    #[cfg(test)]
    pub fn visible_list(
        &self,
        live: &LiveActivityEvidence,
        caller: Option<&Caller>,
        history: bool,
        archived: bool,
    ) -> Vec<Value> {
        self.data
            .rows
            .values()
            .filter(|r| {
                r.visible(caller)
                    && (archived
                        || if history {
                            !r.archived || r.legacy_history
                        } else {
                            !r.legacy_history
                        })
            })
            .map(|r| r.project(live, false))
            .filter(|v| history || archived || v["status"] != "archived")
            .collect()
    }
    #[cfg(test)]
    pub fn detail(&self, id: &str, live: &LiveActivityEvidence) -> Option<Value> {
        Some(
            self.data
                .rows
                .get(id)
                .filter(|r| !r.suppressed)?
                .project(live, true),
        )
    }
    pub fn stats(&self, team: &str, records: &BTreeMap<String, MatterRecord>) -> Value {
        let own = || self.data.rows.values().filter(|r| r.team_id == team);
        let live = LiveActivityEvidence::default();
        json!({"recentDifferences":self.comparisons.iter().filter(|(t,_)|t==team).map(|(_,v)|v).collect::<Vec<_>>(),
        "count":own().count(),"missing":records.values().filter(|r|r.team_id==team&&!self.data.rows.contains_key(&r.id)).count(),
 "statusDifferences":own().filter(|r|records.get(&r.id).is_some_and(|old|projection::derive_lifecycle_projection(old,&live,false,now()).status!=r.project(&live,false)["status"])).count()})
    }
}
impl Matter {
    #[cfg(test)]
    fn visible(&self, caller: Option<&Caller>) -> bool {
        !self.suppressed
            && caller.is_none_or(|c| {
                if self.team_id != c.team_id || self.source_anchor.channel_kind == "im_group" {
                    return false;
                }
                if (!c.bound_only || c.delegated)
                    && self.source_anchor.session_id == c.session_id
                    && self.source_anchor.channel_kind == c.channel_kind
                {
                    return true;
                }
                if self.confidence_tier != Confidence::Confirmed {
                    return false;
                }
                if let Some(w) = &c.watcher {
                    return self.workspace_id == w.workspace
                        && w.parents.contains(&self.id)
                        && self.watcher_generations.get(&w.task_id) == Some(&w.generation);
                }
                c.bound_only
                    && c.employee_ids.iter().any(|id| {
                        id == &self.owner_employee_id || self.participant_employee_ids.contains(id)
                    })
            })
    }

    fn project(&self, live: &LiveActivityEvidence, detail: bool) -> Value {
        let ts = now();
        let age = ts.saturating_sub(self.updated_at_ms);
        let hour = 3600000;
        let mut evidence = vec![];
        for turn in &self.turns {
            if live
                .running_turns
                .contains(&(self.source_anchor.session_id.clone(), turn.clone()))
            {
                evidence.push(json!({"kind":"user_turn","turnId":turn}));
            }
        }
        for span in self.trace.spans.values() {
            if span.kind.ends_with("dispatch") && span.ended_at_ms.is_none() {
                evidence.push(json!({"kind":span.kind,"requestId":span.request_id}));
            }
        }
        if let Some(id) = &self.source_anchor.goal_id {
            if live.active_goals.contains(id) {
                evidence.push(json!({"kind":"goal","id":id}));
            }
        }
        for id in &self.watchers {
            if live.active_watchers.contains(id) {
                evidence.push(json!({"kind":"watcher","id":id}));
            }
        }
        for w in &self.waits {
            if w.input.not_before_ms.map_or(
                w.input.kind == WaitKind::External && ts - w.since_ms < 24 * hour,
                |t| t > ts,
            ) {
                evidence.push(json!({"kind":"external_wait","id":w.wait_id}));
            }
        }
        let reply = self.trace.final_reply.as_ref();
        let needs = !self.legacy_history
            && (self.blocked || reply.is_some_and(|v| v["asksUserQuestion"] == true));
        let done = !self.legacy_history && (reply.is_some() || self.delivered);
        let primary = || {
            self.trace
                .artifacts
                .values()
                .filter(|a| a.role == "primary")
        };
        let awaiting = !self.legacy_history && primary().any(|a| a.pr_state == "open");
        if awaiting {
            evidence.push(json!({"kind":"awaiting_merge"}));
        }
        if self.legacy_history || self.archived {
            evidence.clear();
        }
        let muted = needs && age >= 72 * hour;
        let (status, section) = if self.archived
            || (!needs && evidence.is_empty() && age >= 168 * hour)
        {
            ("archived", "archived")
        } else if needs {
            ("needs_me", if muted { "earlier" } else { "needs_me" })
        } else if !evidence.is_empty() {
            ("in_progress", "in_progress")
        } else if done {
            (
                "completed",
                if chrono::DateTime::from_timestamp_millis(self.updated_at_ms).is_some_and(|t| {
                    t.with_timezone(&chrono::Local).date_naive()
                        == chrono::Local::now().date_naive()
                }) {
                    "completed_today"
                } else {
                    "earlier"
                },
            )
        } else {
            ("dormant", "earlier")
        };
        let mut out = json!({
            "id":self.id,
            "legacyHistory":self.legacy_history,
            "confirmingResult":status=="dormant"&&!self.legacy_history&&!self.trace.interrupted&&age<hour/2,
            "dormantGraceElapsed":status=="dormant"&&age>=hour/2,
            "executor":self.owner_employee_id,
            "activity":evidence.first(),
            "title":self.title,
            "teamId":self.team_id,
            "workspaceId":self.workspace_id,
            "revision":self.revision,
            "ownerEmployeeId":self.owner_employee_id,
            "sourceAnchor":self.source_anchor,
            "sourceTurnIds":self.turns,
            "confidenceTier":self.confidence_tier,
            "updatedAtMs":self.updated_at_ms,
            "createdAtMs":self.created_at_ms,
            "status":status,
            "section":section,
            "derivedStatus":status,
            "reminderMuted":muted,
            "activeEvidence":evidence,
            "hasActiveEvidence":!evidence.is_empty(),
            "awaitingMerge":awaiting,
            "mainArtifact":primary().next(),
            "artifactCount":primary().count(),
            "conclusionOnly":reply.is_some()&&primary().next().is_none()&&!needs,
            "hasConclusion":reply.is_some()
        });
        out["traceContext"] = json!({"traceId":self.id,"parentSpanId":self.source_anchor.turn_id,"workKey":self.trace.work_key});
        let dispatch = || {
            self.trace
                .spans
                .values()
                .filter(|s| s.kind.ends_with("dispatch"))
        };
        if dispatch().next().is_some() {
            out["steps"] = json!({"total":dispatch().count(),"completed":dispatch().filter(|s|s.ended_at_ms.is_some()).count()});
        }
        if detail {
            out["traceTimeline"] = json!(self.trace.spans);
            out["finalReply"] = json!(reply);
            out["userActions"] = json!(self.trace.actions);
            for (role, key) in [("primary", "artifacts"), ("process", "processFiles")] {
                out[key] = json!(self
                    .trace
                    .artifacts
                    .values()
                    .filter(|a| a.role == role)
                    .cloned()
                    .map(|mut a| {
                        if a.sha256.is_some() && !Path::new(&a.path_or_url).is_file() {
                            a.evidence = "unavailable".into();
                        }
                        a
                    })
                    .collect::<Vec<_>>());
            }
            out["mainArtifact"] = out["artifacts"][0].clone();
        }
        out
    }
}
pub(crate) fn cross_team(id: &str, target: &str, team: &str) {
    let Some(store) = ipc::initialized() else {
        return;
    };
    let Ok(mut state) = store.lock() else { return };
    let Some(l) = state.ledger.as_mut() else {
        return;
    };
    let key = format!("reply:{id}");
    let Some(mut row) = l
        .data
        .rows
        .values()
        .find(|r| {
            r.trace
                .spans
                .get(&key)
                .is_some_and(|s| s.target_session_id == target)
        })
        .cloned()
    else {
        return;
    };
    if let Some(span) = row.trace.spans.get_mut(&key) {
        span.kind = "cross_team_dispatch".into();
        span.target_team_id = Some(team.into());
    }
    if l.commit(format!("cross:{id}"), row).is_err() {
        state.shadow_error = true;
    }
}
pub(crate) fn nested(root: &(String, String), actor: &str, team: &str, id: &str, target: &str) {
    let Some(store) = ipc::initialized() else {
        return;
    };
    let Ok(mut state) = store.lock() else { return };
    nested_in(&mut state, root, actor, team, id, target);
}
fn nested_in(
    state: &mut State,
    root: &(String, String),
    actor: &str,
    team: &str,
    id: &str,
    target: &str,
) {
    let mut candidates = state
        .snapshot
        .records
        .values()
        .filter(|r| {
            r.team_id == team
                && r.source_anchor.session_id == root.0
                && r.source_anchor.turn_id == root.1
        })
        .flat_map(|r| {
            r.host_trace
                .iter()
                .flat_map(move |t| t.pending.iter().map(move |(k, v)| (r, k, v)))
        })
        .filter(|(_, k, v)| k.starts_with("reply:") && *v == actor);
    let Some((r, parent, _)) = candidates.next() else {
        return;
    };
    if candidates.next().is_some() {
        return;
    }
    let mut r = r.clone();
    let parent = parent.clone();
    let key = format!("reply:{id}");
    if !matches!(r.track(&key, target, false), Ok(true)) {
        return;
    }
    r.bump();
    if state.save(&r).is_err() {
        state.shadow_error = true;
        return;
    }
    let Some(l) = state.ledger.as_mut() else {
        return;
    };
    let Some(mut row) = l.data.rows.get(&r.id).cloned() else {
        return;
    };
    if let Some(span) = row.trace.spans.get_mut(&key) {
        span.parent_span_id = parent;
    }
    if l.commit(format!("nested:{id}"), row).is_err() {
        state.shadow_error = true;
    }
}
// Only the activity-token handler calls this after matching generation and turn.
// Resolve the message from the host transcript, never from caller-provided text.
pub(crate) fn settled(
    session: &str,
    turn: &str,
    workspace: &Path,
    chain: Option<&lifecycle::Chain>,
    hint: Option<&Value>,
    source: &crate::sidecar::SessionProcessSource,
) -> Result<(), String> {
    let eligible = matches!(
        source.active_turn_origin,
        Some(
            crate::session_activity::TurnOriginKind::Desktop
                | crate::session_activity::TurnOriginKind::ImPrivate
        )
    );
    settle_in(
        ipc::store()?,
        session,
        turn,
        workspace,
        chain,
        hint,
        eligible.then_some(|| crate::management_api::matter::direct_input(source)),
    )
}
fn settle_in(
    store: &MatterStore,
    session: &str,
    turn: &str,
    workspace: &Path,
    chain: Option<&lifecycle::Chain>,
    hint: Option<&Value>,
    _direct: Option<impl FnOnce() -> Option<Value>>,
) -> Result<(), String> {
    if !crate::session_transcript::is_valid_session_id(session) {
        return Ok(());
    }
    let identity = {
        let state = store.lock()?;
        if state.ledger.is_none() {
            return Ok(());
        }
        let mut matches = state.snapshot.records.values().filter(|r| {
            if r.source_anchor.session_id != session {
                return false;
            }
            if let Some(c) = chain {
                return c.links(r);
            }
            r.source_anchor.turn_id == turn
                || r.host_trace
                    .as_ref()
                    .is_some_and(|t| t.source_turn_ids.iter().any(|id| id == turn))
        });
        let matched = matches.next();
        if matches.next().is_some() {
            return Ok(());
        }
        if let Some(r) = matched {
            let Some(row) = state.ledger.as_ref().and_then(|l| l.data.rows.get(&r.id)) else {
                return Ok(());
            };
            if row.archived
                || row
                    .trace
                    .spans
                    .values()
                    .any(|s| s.kind.ends_with("dispatch") && s.ended_at_ms.is_none())
            {
                return Ok(());
            }
            (r.id.clone(), r.revision, r.created_at_ms)
        } else {
            return Ok(());
        }
    };
    let path = store
        .root
        .join("sessions-v2")
        .join(format!("{session}.jsonl"));
    let transcript = crate::session_transcript::read_file(&path, session).map_err(err)?;
    let p = &transcript.projection;
    let mut edits = Vec::new();
    let mut last = None;

    for key in &p.order {
        let Some(row) = p.messages.get(key) else {
            continue;
        };
        if row["turnId"] != turn
            || row["role"] != "assistant"
            || row["messageKind"] == "diagnostic"
            || matches!(
                row["transcriptState"].as_str(),
                Some("streaming" | "interrupted")
            )
        {
            continue;
        }
        last = Some((key, evidence::content(row)));
        for block in row["content"].as_array().into_iter().flatten() {
            if block["type"] == "tool_use"
                && block["is_error"] != true
                && block["status"] == "success"
                && matches!(
                    block["name"].as_str(),
                    Some("Write" | "Edit" | "MultiEdit" | "NotebookEdit")
                )
            {
                if let Some(file) = block["input"]["file_path"].as_str() {
                    edits.push(file.to_owned());
                }
            }
        }
    }
    if let Some((key, text)) = last {
        if hint
            .and_then(|h| h["assistantMessageId"].as_str())
            .is_some_and(|id| id != key)
        {
            return Ok(());
        }

        if text.trim().is_empty() {
            return Ok(());
        }
        let mut seen = BTreeSet::new();
        edits.retain(|v| seen.insert(v.clone()));
        for path in hint
            .and_then(|v| v["editPaths"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|v| !v.is_empty() && v.len() <= 2048)
            .take(64)
        {
            if seen.insert(path.to_owned()) {
                edits.push(path.to_owned());
            }
        }
        let created = identity.2;
        let start = p
            .turns
            .get(turn)
            .and_then(|t| t["rootUserMessageId"].as_str())
            .and_then(|id| p.messages.get(id))
            .and_then(|m| m["timestamp"].as_str())
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map_or(created, |t| created.min(t.timestamp_millis()));
        // Never hash user files or read transcripts under the single-writer lock.
        let items = collector::collect(&text, &edits, workspace, start);
        let (id, revision, _) = identity;
        let mut state = store.lock()?;
        if let Some(l) = state.ledger.as_mut() {
            if let Some(row) = l
                .data
                .rows
                .get(&id)
                .filter(|r| r.revision == revision)
                .cloned()
            {
                l.publish(row, key, &text, items)?;
                if let Some(r) = state.snapshot.records.get(&id).cloned() {
                    if let Some(l) = state.ledger.as_mut() {
                        l.compare(&r);
                    }
                }
                drop(state);
                ipc::broadcast();
            }
        }
    }
    Ok(())
}
#[cfg(test)]
mod tests;
