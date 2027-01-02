use super::*;
use crate::durable_journal::{recover_and_read, DurableRecordJournal};
use crate::task::write_atomic_text;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

const LIMIT: usize = 4 * 1024 * 1024;
const ID: &str = "matters";

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    pub sequence: u64,
    pub records: BTreeMap<String, MatterRecord>,
    pub archived: BTreeSet<String>,
    #[serde(default)]
    pub suppressed_goals: BTreeSet<(String, String)>,
    pub suppressed_sources: BTreeSet<(String, String)>,
    pub retirements: BTreeMap<String, BTreeMap<String, u64>>,
}

#[derive(Serialize, Deserialize)]
struct Event {
    sequence: u64,
    changes: Vec<Change>,
}

#[derive(Serialize, Deserialize)]
pub(super) enum Change {
    Save(Box<MatterRecord>),
    Suppress(String, String, String),
    Archive(String),
    Retired(String),
}

impl Snapshot {
    fn apply(&mut self, event: Event) {
        self.sequence = event.sequence;
        for change in event.changes {
            match change {
                Change::Save(row) => {
                    if row.status == Status::Delivered && !row.watcher_generations.is_empty() {
                        self.retirements
                            .insert(row.id.clone(), row.watcher_generations.clone());
                    }
                    self.records.insert(row.id.clone(), *row);
                }
                Change::Suppress(id, session, turn) => {
                    if let Some(row) = self.records.remove(&id) {
                        if let Some(goal) = row.source_anchor.goal_id {
                            self.suppressed_goals.insert((session.clone(), goal));
                        }
                    }
                    self.suppressed_sources.insert((session, turn));
                }
                Change::Archive(id) => {
                    if let Some(row) = self.records.remove(&id) {
                        if !row.watcher_generations.is_empty() {
                            self.retirements.insert(id.clone(), row.watcher_generations);
                        }
                    }
                    self.archived.insert(id);
                }
                Change::Retired(id) => {
                    self.retirements.remove(&id);
                }
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacyIndex {
    version: u32,
    migrated_at_ms: i64,
    record_ids: BTreeSet<String>,
}

fn legacy_ids(dir: &Path, snapshot: &Snapshot) -> Result<BTreeSet<String>, String> {
    let path = dir.join("legacy-history-v1.json");
    if path.try_exists().map_err(err)? {
        let index: LegacyIndex =
            serde_json::from_slice(&fs::read(path).map_err(err)?).map_err(err)?;
        if index.version != 1 {
            return Err("Unsupported legacy history version".into());
        }
        return Ok(index.record_ids);
    }
    let ids: BTreeSet<_> = snapshot
        .records
        .keys()
        .chain(&snapshot.archived)
        .cloned()
        .collect();
    if !ids.is_empty() {
        let backup = dir.join("legacy-v1-readonly");
        fs::create_dir_all(&backup).map_err(err)?;
        for name in ["snapshot.json", "wal.jsonl"] {
            let source = dir.join(name);
            if source.try_exists().map_err(err)? && source.metadata().map_err(err)?.len() > 0 {
                let dest = backup.join(name);
                let bytes = fs::read(source).map_err(err)?;
                if !dest.try_exists().map_err(err)? {
                    write_atomic_text(&dest, std::str::from_utf8(&bytes).map_err(err)?)?;
                }
                if fs::read(&dest).map_err(err)? != bytes {
                    return Err("Legacy backup mismatch".into());
                }
                let mut perms = dest.metadata().map_err(err)?.permissions();
                perms.set_readonly(true);
                fs::set_permissions(dest, perms).map_err(err)?;
            }
        }
    }
    let index = LegacyIndex {
        version: 1,
        migrated_at_ms: now(),
        record_ids: ids,
    };
    write_atomic_text(&path, &serde_json::to_string(&index).map_err(err)?)?;
    Ok(index.record_ids)
}

pub(super) struct State {
    pub legacy_history_ids: BTreeSet<String>,
    // Exclude history from all mutation, merge and scheduler scans.
    pub history: BTreeMap<String, MatterRecord>,
    pub cold: BTreeMap<String, MatterRecord>,
    pub mode: trace::MatterEngineMode,
    pub ledger: Option<trace::Ledger>,
    pub shadow_error: bool,
    dir: PathBuf,
    pub snapshot: Snapshot,
    journal: Option<DurableRecordJournal<Event>>,
}

impl State {
    pub fn open(root: &Path) -> Result<Self, String> {
        let dir = root.join(ID);
        fs::create_dir_all(dir.join("archive")).map_err(err)?;
        let path = dir.join("snapshot.json");
        let mut snapshot = match fs::read(path) {
            Ok(bytes) => serde_json::from_slice::<Snapshot>(&bytes).map_err(err)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Snapshot::default(),
            Err(e) => return Err(err(e)),
        };
        let wal = dir.join("wal.jsonl");
        for entry in recover_and_read::<Event>(&wal, ID, 1, LIMIT)? {
            if entry.event.sequence <= snapshot.sequence {
                continue;
            }
            if entry.event.sequence != snapshot.sequence + 1 {
                return Err("Matter journal gap".into());
            }
            snapshot.apply(entry.event);
        }
        let legacy_history_ids = legacy_ids(&dir, &snapshot)?;
        let history: BTreeMap<_, _> = legacy_history_ids
            .iter()
            .filter_map(|id| snapshot.records.remove(id).map(|row| (id.clone(), row)))
            .collect();
        let mut cold = BTreeMap::new();
        for id in &snapshot.archived {
            // archived minus cold is the quarantine set. Never republish an unreadable row.
            match read_archive(&dir, id) {
                Ok(row) => {
                    cold.insert(id.clone(), index_row(row));
                }
                Err(_) => crate::ulog_warn!("[matter] isolated unreadable archive"),
            }
        }
        let journal = DurableRecordJournal::open(wal, ID, 1, LIMIT)?;
        let mode = trace::MatterEngineMode::read(root);
        let mut shadow_error = false;
        let ledger = if mode == trace::MatterEngineMode::Wave1Only {
            None
        } else {
            match trace::Ledger::open(root).and_then(|mut l| {
                for r in snapshot.records.values() {
                    l.observe(r)?;
                }
                for r in history.values() {
                    l.sync(r, true)?;
                }
                for id in &snapshot.archived {
                    if cold.contains_key(id) && !l.has_archive(id, legacy_history_ids.contains(id))
                    {
                        l.sync(&read_archive(&dir, id)?, legacy_history_ids.contains(id))?;
                    }
                }
                l.reconcile_removed(&snapshot, &history)?;
                l.defer_writes();
                Ok(l)
            }) {
                Ok(l) => Some(l),
                Err(_) => {
                    shadow_error = true;
                    None
                }
            }
        };
        Ok(Self {
            mode,
            cold,
            ledger,
            shadow_error,
            dir,
            legacy_history_ids,
            history,
            snapshot,
            journal: Some(journal),
        })
    }

    pub fn get(&self, id: &str) -> Result<MatterRecord, String> {
        if let Some(row) = self
            .snapshot
            .records
            .get(id)
            .or_else(|| self.history.get(id))
        {
            return Ok(row.clone());
        }
        Err("Matter not found".into())
    }

    pub fn save(&mut self, row: &MatterRecord) -> Result<(), String> {
        if self.legacy_history_ids.contains(&row.id) {
            return Err("Read-only matter".into());
        }
        if row.status == Status::Archived {
            // Publish immutable content before making the cold index visible.
            let path = self.dir.join("archive").join(format!("{}.json", row.id));
            write_atomic_text(&path, &serde_json::to_string(row).map_err(err)?)?;
            self.commit_inner(vec![Change::Archive(row.id.clone())], Some(row))
        } else {
            self.commit(vec![Change::Save(Box::new(row.clone()))])
        }
    }

    pub fn commit(&mut self, changes: Vec<Change>) -> Result<(), String> {
        self.commit_inner(changes, None)
    }
    fn commit_inner(
        &mut self,
        changes: Vec<Change>,
        archived: Option<&MatterRecord>,
    ) -> Result<(), String> {
        if changes.iter().any(|c| match c {
            Change::Save(r) => self.legacy_history_ids.contains(&r.id),
            Change::Suppress(id, ..) | Change::Archive(id) => self.legacy_history_ids.contains(id),
            Change::Retired(_) => false,
        }) {
            return Err("Read-only matter".into());
        }
        let event = Event {
            sequence: self.snapshot.sequence + 1,
            changes,
        };
        if serde_json::to_vec(&event).map_err(err)?.len() > LIMIT - 1024 {
            return Err("Matter change too large".into());
        }
        // A failed append can leave an ambiguous tail. Fence this writer until
        // recovery rather than appending more events behind it.
        let mut writer = self.journal.take().ok_or("Matter journal needs recovery")?;
        let entry = writer.append(now(), 0, event)?;
        self.journal = Some(writer);
        // Stage only in-memory deltas. Guard::drop flushes after releasing the primary lock.
        if let Some(ledger) = self.ledger.as_mut() {
            let sync = entry
                .event
                .changes
                .iter()
                .try_for_each(|change| match change {
                    Change::Save(r) => ledger.observe(r),
                    Change::Archive(id) => ledger.observe(
                        archived
                            .filter(|r| r.id == *id)
                            .ok_or("Missing archive row")?,
                    ),
                    Change::Suppress(id, ..) => ledger.suppress(id),
                    Change::Retired(_) => Ok(()),
                });
            if sync.is_err() {
                self.shadow_error = true;
                self.ledger = None;
            }
        }
        if let Some(row) = archived {
            self.cold.insert(row.id.clone(), index_row(row.clone()));
        }
        self.snapshot.apply(entry.event);
        // The journal is the commit point. A failed checkpoint never turns a
        // successful claim into a client retry or truncates uncheckpointed data.
        if (self.checkpoint(entry.seq)).is_err() {
            crate::ulog_warn!("[matter] checkpoint deferred");
        }
        Ok(())
    }

    fn checkpoint(&mut self, seq: u64) -> Result<(), String> {
        let mut combined;
        let disk = if self.history.is_empty() {
            &self.snapshot
        } else {
            combined = self.snapshot.clone();
            combined.records.extend(self.history.clone());
            &combined
        };
        write_atomic_text(
            &self.dir.join("snapshot.json"),
            &serde_json::to_string(disk).map_err(err)?,
        )?;
        if seq >= 128 {
            let wal = self.dir.join("wal.jsonl");
            self.journal = None;
            let result = write_atomic_text(&wal, "");
            self.journal = Some(DurableRecordJournal::open(wal, ID, 1, LIMIT)?);
            result?;
        }
        Ok(())
    }
}

fn index_row(mut r: MatterRecord) -> MatterRecord {
    r.deliverables = vec![];
    r.decisions = vec![];
    r.undo_history = vec![];
    r.external_waits = vec![];
    r.title = String::new();
    r.progress_summary = String::new();
    r.source_anchor.quote = String::new();
    r.direct_bypasses = vec![];
    r
}

pub(super) fn read_archive(dir: &Path, id: &str) -> Result<MatterRecord, String> {
    #[cfg(test)]
    crate::matter::io_probe(0);
    if uuid::Uuid::parse_str(id).is_err() {
        return Err("Invalid archive id".into());
    }
    let bytes = fs::read(dir.join("archive").join(format!("{id}.json"))).map_err(err)?;
    let row: MatterRecord = serde_json::from_slice(&bytes).map_err(err)?;
    if row.id != id || row.status != Status::Archived {
        return Err("Archive mismatch".into());
    }
    Ok(row)
}
