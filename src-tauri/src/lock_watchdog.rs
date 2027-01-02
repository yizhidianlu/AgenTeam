//! Opt-in QA diagnostics. The sampler reads only atomic mirrors, never business locks.
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::OpenOptions,
    ops::{Deref, DerefMut},
    path::Path,
    sync::{
        atomic::{
            AtomicBool, AtomicPtr, AtomicU64,
            Ordering::{Relaxed, SeqCst},
        },
        Arc, LockResult, Mutex, MutexGuard, OnceLock, PoisonError,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

static ON: AtomicBool = AtomicBool::new(false);
static REGISTRY: OnceLock<Arc<Registry>> = OnceLock::new();
fn enabled(qa: bool, value: &str) -> bool {
    qa && (value == "1" || value.eq_ignore_ascii_case("true"))
}
#[inline]
pub(crate) fn global() -> Option<&'static Arc<Registry>> {
    if ON.load(Relaxed) {
        REGISTRY.get()
    } else {
        None
    }
}

pub(crate) struct Site(pub &'static str, pub &'static str);
macro_rules! site {
    ($label:literal) => {
        &$crate::lock_watchdog::Site(
            concat!(module_path!(), ":", line!(), ":", column!()),
            $label,
        )
    };
}
pub(crate) use site;

// One writer per reservation. Odd sequence = unpublished, even = free or
// populated. A reader racing reuse skips the row instead of spinning.
#[derive(Default)]
struct Row {
    seq: AtomicU64,
    site: AtomicPtr<Site>,
    tid: AtomicU64,
    since: AtomicU64,
    instance: AtomicU64,
}
struct Observation {
    site: &'static Site,
    tid: u64,
    since: u64,
    instance: u64,
}
impl Row {
    fn reserve(&self, site: &'static Site, since: u64, instance: u64) -> bool {
        let seq = self.seq.load(SeqCst);
        if !seq.is_multiple_of(2)
            || !self.site.load(SeqCst).is_null()
            || self
                .seq
                .compare_exchange(seq, seq + 1, SeqCst, SeqCst)
                .is_err()
        {
            return false;
        }
        self.tid.store(thread_id(), SeqCst);
        self.since.store(since, SeqCst);
        self.instance.store(instance, SeqCst);
        self.site.store(std::ptr::from_ref(site).cast_mut(), SeqCst);
        self.seq.store(seq + 2, SeqCst);
        true
    }
    fn read(&self) -> Option<Observation> {
        let seq = self.seq.load(SeqCst);
        if !seq.is_multiple_of(2) {
            return None;
        }
        // SAFETY: only immutable static sites are published, never reclaimed or modified.
        let site = unsafe { self.site.load(SeqCst).as_ref() }?;
        let result = Observation {
            site,
            tid: self.tid.load(SeqCst),
            since: self.since.load(SeqCst),
            instance: self.instance.load(SeqCst),
        };
        (self.seq.load(SeqCst) == seq).then_some(result)
    }
}
#[cfg(windows)]
fn thread_id() -> u64 {
    // SAFETY: no arguments or handles, queries only this thread.
    unsafe { windows_sys::Win32::System::Threading::GetCurrentThreadId() as u64 }
}
#[cfg(not(windows))]
fn thread_id() -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    thread::current().id().hash(&mut h);
    h.finish()
}

struct Table {
    rows: Box<[Row]>,
    overflow: AtomicU64,
}
impl Table {
    fn new(n: usize) -> Arc<Self> {
        Arc::new(Self {
            rows: (0..n).map(|_| Row::default()).collect(),
            overflow: AtomicU64::new(0),
        })
    }
    fn enter(self: &Arc<Self>, site: &'static Site, since: u64, instance: u64) -> Ticket {
        let slot = self
            .rows
            .iter()
            .position(|r| r.reserve(site, since, instance));
        if slot.is_none() {
            self.overflow.fetch_add(1, Relaxed);
        }
        Ticket {
            table: self.clone(),
            slot,
        }
    }
    fn active(&self) -> impl Iterator<Item = Observation> + '_ {
        self.rows.iter().filter_map(Row::read)
    }
}
pub(crate) struct Ticket {
    table: Arc<Table>,
    slot: Option<usize>,
}
impl Drop for Ticket {
    fn drop(&mut self) {
        if let Some(i) = self.slot {
            let r = &self.table.rows[i];
            r.seq.fetch_add(1, SeqCst);
            r.site.store(std::ptr::null_mut(), SeqCst);
            r.seq.fetch_add(1, SeqCst);
        } else {
            self.table.overflow.fetch_sub(1, Relaxed);
        }
    }
}

struct Lock {
    holder: Arc<Table>,
    waiters: Arc<Table>,
}
impl Lock {
    fn new() -> Self {
        Self {
            holder: Table::new(1),
            waiters: Table::new(32),
        }
    }
    fn snapshot(&self, name: &str, now: u64) -> Value {
        let h = self.holder.active().next();
        let h = h.as_ref();
        let waiters: Vec<_> = self
            .waiters
            .active()
            .map(|w| {
                json!({
                    "tid": w.tid,
                    "waiting_site_id": w.site.0,
                    "waiting_label": w.site.1,
                    "wait_ms": now.saturating_sub(w.since)
                })
            })
            .collect();
        let overflow = self.waiters.overflow.load(Relaxed);
        json!({
            "lock_name": name,
            "is_held": h.is_some(),
            "holder_tid": h.map(|v| v.tid),
            "holder_site_id": h.map(|v| v.site.0),
            "holder_label": h.map(|v| v.site.1),
            "held_since_mono_ms": h.map(|v| v.since),
            "held_ms": h.map_or(0, |v| now.saturating_sub(v.since)),
            "waiters_count": waiters.len() as u64 + overflow,
            "waiters_overflow_count": overflow,
            "active_waiters": waiters
        })
    }
}

// Field order matters: unpublish before the underlying guard wakes its successor.
pub(crate) struct Guard<G> {
    _ticket: Option<Ticket>,
    guard: G,
}
impl<G: Deref> Deref for Guard<G> {
    type Target = G::Target;
    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}
impl<G: DerefMut> DerefMut for Guard<G> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.guard
    }
}

pub(crate) fn sync_lock<'a, T>(
    m: &'a Mutex<T>,
    r: Option<&Arc<Registry>>,
    site: &'static Site,
) -> LockResult<Guard<MutexGuard<'a, T>>> {
    let wait = r.map(|r| r.manager.waiters.enter(site, r.ms(), 0));
    let result = m.lock();
    drop(wait);
    let ticket = r.map(|r| r.manager.holder.enter(site, r.ms(), 0));
    match result {
        Ok(guard) => Ok(Guard {
            _ticket: ticket,
            guard,
        }),
        Err(e) => Err(PoisonError::new(Guard {
            _ticket: ticket,
            guard: e.into_inner(),
        })),
    }
}
pub(crate) async fn async_lock<'a, T>(
    m: &'a tokio::sync::Mutex<T>,
    r: Option<&Arc<Registry>>,
    site: &'static Site,
) -> Guard<tokio::sync::MutexGuard<'a, T>> {
    let wait = r.map(|r| r.sse.waiters.enter(site, r.ms(), 0));
    let guard = m.lock().await;
    drop(wait);
    Guard {
        _ticket: r.map(|r| r.sse.holder.enter(site, r.ms(), 0)),
        guard,
    }
}

#[derive(Default)]
struct Budget {
    next: u64,
    pairs: usize,
}
impl Budget {
    fn ready(&self, now: u64) -> bool {
        self.pairs < 10 && now >= self.next
    }
    fn complete(&mut self, now: u64) {
        self.pairs += 1;
        self.next = now + 15000;
    }
}
pub(crate) struct Registry {
    boot: Instant,
    manager: Lock,
    sse: Lock,
    leases: Arc<Table>,
    drains: Arc<Table>,
    tokio: AtomicU64,
    ui: AtomicU64,
    pending: AtomicU64,
    latency: AtomicU64,
}
impl Registry {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            boot: Instant::now(),
            manager: Lock::new(),
            sse: Lock::new(),
            leases: Table::new(1024),
            drains: Table::new(128),
            tokio: AtomicU64::new(0),
            ui: AtomicU64::new(0),
            pending: AtomicU64::new(0),
            latency: AtomicU64::new(0),
        })
    }
    fn ms(&self) -> u64 {
        Instant::now()
            .saturating_duration_since(self.boot)
            .as_millis() as u64
    }
    pub(crate) fn lease(&self, site: &'static Site, id: u64) -> Ticket {
        self.leases.enter(site, self.ms(), id)
    }
    pub(crate) fn drain(&self, site: &'static Site, id: u64) -> Ticket {
        self.drains.enter(site, self.ms(), id)
    }
    fn locks(&self) -> Value {
        let now = self.ms();
        json!([
            self.manager.snapshot("SidecarManager", now),
            self.sse.snapshot("SseProxyState.connections", now)
        ])
    }

    fn dispatch(&self, now: u64) -> Value {
        let mut sites = BTreeMap::new();
        let mut gates: BTreeMap<u64, BTreeMap<&str, usize>> = BTreeMap::new();
        let overflow = self.leases.overflow.load(Relaxed);
        let mut count = overflow;
        for lease in self.leases.active() {
            count += 1;
            *sites.entry(lease.site.0).or_insert(0usize) += 1;
            *gates
                .entry(lease.instance)
                .or_default()
                .entry(lease.site.0)
                .or_default() += 1;
        }
        let mut drains = self.drains.active().collect::<Vec<_>>();
        drains.sort_by_key(|d| d.since);
        let d = drains.first();
        let waiting = drains
            .iter()
            .map(|d| {
                json!({
                    "gate_id": d.instance,
                    "draining_tid": d.tid,
                    "draining_site_id": d.site.0,
                    "draining_since_mono_ms": d.since,
                    "draining_ms": now.saturating_sub(d.since)
                })
            })
            .collect::<Vec<_>>();
        json!({
            "in_flight": count,
            "active_leases": sites,
            "leases_by_gate": gates,
            "lease_overflow_count": overflow,
            "active_drains": waiting,
            "drain_overflow_count": self.drains.overflow.load(Relaxed),
            "draining_tid": d.map(|d| d.tid),
            "draining_site_id": d.map(|d| d.site.0),
            "draining_since_mono_ms": d.map(|d| d.since),
            "draining_ms": d.map_or(0, |d| now.saturating_sub(d.since))
        })
    }
    fn sample(&self, drift: u64, handle: Option<&tokio::runtime::Handle>) -> Value {
        let now = self.ms();
        let tick = self.tokio.load(Relaxed);
        let ui = self.ui.load(Relaxed);
        let pending = self.pending.load(SeqCst);
        let runtime = handle.map(|h| {
            let m = h.metrics();
            json!({
                "num_workers": m.num_workers(),
                "num_alive_tasks": m.num_alive_tasks(),
                "global_queue_depth": m.global_queue_depth(),
                "unstable_metrics": "unavailable"
            })
        });
        json!({
            "mono_ms": now,
            "tokio_last_tick_mono_ms": tick,
            "tokio_stall_ms": now.saturating_sub(tick),
            "ui_last_exec_mono_ms": ui,
            "ui_stall_ms": now.saturating_sub(ui),
            "ui_last_dispatch_latency_ms": self.latency.load(Relaxed),
            "ui_probe_in_flight_ms": if pending == 0 { 0 } else { now.saturating_sub(pending - 1) },
            "watchdog_sleep_drift_ms": drift,
            "runtime": runtime,
            "locks": self.locks(),
            "dispatch_gate": self.dispatch(now)
        })
    }
    fn run(&self, dir: &Path, handle: Option<tokio::runtime::Handle>, limit: usize) {
        let mut budget = Budget::default();
        while budget.pairs < limit.min(10) {
            let drift = sleep_drift(1000);
            if !budget.ready(self.ms()) {
                continue;
            }
            let first = self.sample(drift, handle.as_ref());
            if !stalled(&first) {
                continue;
            }
            let incident = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let _ = write_sample(dir, incident, 1, first);
            let second = self.sample(sleep_drift(2000), handle.as_ref());
            let _ = write_sample(dir, incident, 2, second);
            budget.complete(self.ms());
        }
    }
}
fn stalled(v: &Value) -> bool {
    ["tokio_stall_ms", "ui_stall_ms", "ui_probe_in_flight_ms"]
        .iter()
        .any(|key| v[*key].as_u64().is_some_and(|n| n > 3000))
        || v["dispatch_gate"]["draining_ms"]
            .as_u64()
            .is_some_and(|n| n > 2000)
        || v["locks"].as_array().is_some_and(|locks| {
            locks
                .iter()
                .any(|l| l["held_ms"].as_u64().is_some_and(|n| n > 2000))
        })
}
fn sleep_drift(ms: u64) -> u64 {
    let start = Instant::now();
    thread::sleep(Duration::from_millis(ms));
    (start.elapsed().as_millis() as u64).saturating_sub(ms)
}
fn write_sample(dir: &Path, id: u64, index: u8, mut v: Value) -> std::io::Result<()> {
    v["incident_id"] = json!(id);
    v["sample_index"] = json!(index);
    std::fs::create_dir_all(dir)?;
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(dir.join(format!("watchdog-freeze-{id}-s{index}.json")))?;
    serde_json::to_writer(&mut file, &v)?;
    file.sync_all()
}

pub(crate) fn start(app: &tauri::AppHandle) {
    start_if_enabled(
        crate::qa_sandbox::is_qa_sandbox(),
        &std::env::var("AGENTEAM_QA_LOCK_WATCHDOG").unwrap_or_default(),
        || launch(app),
    );
}

fn start_if_enabled(qa: bool, value: &str, launch: impl FnOnce()) {
    if enabled(qa, value) {
        launch();
    }
}

fn launch(app: &tauri::AppHandle) {
    let Some(dir) = crate::qa_sandbox::data_dir().map(|p| p.join("logs")) else {
        return;
    };
    if REGISTRY.set(Registry::new()).is_err() {
        return;
    }
    let Some(r) = REGISTRY.get() else { return };
    let handle = tauri::async_runtime::handle().inner().clone();
    if thread::Builder::new()
        .name("agenteam-freeze-watchdog".into())
        .spawn(move || {
            r.run(&dir, Some(handle), 10);
            ON.store(false, Relaxed);
        })
        .is_err()
    {
        return;
    }
    ON.store(true, Relaxed);
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if !ON.load(Relaxed) {
                break;
            }
            r.tokio.store(r.ms(), Relaxed);
        }
    });
    let app = app.clone();
    let _ = thread::Builder::new()
        .name("agenteam-ui-probe".into())
        .spawn(move || {
            while ON.load(Relaxed) {
                thread::sleep(Duration::from_secs(1));
                let sent = r.ms();
                if r.pending
                    .compare_exchange(0, sent + 1, SeqCst, SeqCst)
                    .is_err()
                {
                    continue;
                }
                if app
                    .run_on_main_thread(move || {
                        let now = r.ms();
                        r.ui.store(now, Relaxed);
                        r.latency.store(now.saturating_sub(sent), Relaxed);
                        r.pending.store(0, SeqCst);
                    })
                    .is_err()
                {
                    r.pending.store(0, SeqCst);
                }
            }
        });
}

pub(crate) trait ManagerLock<T> {
    fn lock_at(&self, site: &'static Site) -> LockResult<Guard<MutexGuard<'_, T>>>;
}
impl ManagerLock<crate::sidecar::SidecarManager> for Mutex<crate::sidecar::SidecarManager> {
    fn lock_at(
        &self,
        site: &'static Site,
    ) -> LockResult<Guard<MutexGuard<'_, crate::sidecar::SidecarManager>>> {
        sync_lock(self, global(), site)
    }
}
pub(crate) trait SseLock<T: 'static> {
    async fn sse_lock(&self, site: &'static Site) -> Guard<tokio::sync::MutexGuard<'_, T>>;
}
impl<T: 'static> SseLock<T> for tokio::sync::Mutex<T> {
    async fn sse_lock(&self, site: &'static Site) -> Guard<tokio::sync::MutexGuard<'_, T>> {
        async_lock(self, global(), site).await
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::sidecar::types::DispatchGate;
    use serde_json::Value;
    use std::{sync::Mutex, thread, time::Duration};

    #[test]
    fn disabled_is_inert() {
        let dir = tempfile::tempdir().unwrap();
        for (qa, value) in [(false, "true"), (false, "1"), (true, ""), (true, "yes")] {
            assert!(!enabled(qa, value));
            start_if_enabled(qa, value, || panic!("unexpected watchdog launch"));
        }
        assert!(!ON.load(Relaxed));
        assert!(REGISTRY.get().is_none());
        assert!(global().is_none());
        let lock = Mutex::new(());
        let _held = sync_lock(&lock, global(), &Site("test:off", "test")).unwrap();
        thread::sleep(Duration::from_millis(2250));
        assert_eq!(dir.path().read_dir().unwrap().count(), 0);
        assert!(enabled(true, "TrUe") && enabled(true, "1"));
    }

    #[test]
    fn real_contention_pair() {
        let dir = tempfile::tempdir().unwrap();
        let r = Registry::new();
        let lock = Mutex::new("private-message");
        let gate = DispatchGate::new();
        let held = sync_lock(&lock, Some(&r), &Site("test:holder_site", "test")).unwrap();
        let lease =
            DispatchGate::acquire_observed(&gate, Some(&r), &Site("test:lease_site", "lease"))
                .unwrap();
        thread::scope(|scope| {
            scope.spawn(|| {
                let _guard = sync_lock(&lock, Some(&r), &Site("test:waiter_site", "test")).unwrap();
            });
            // Do not let a delayed waiter turn this into a timing lottery.
            let start = Instant::now();
            while r.manager.waiters.active().next().is_none() {
                if start.elapsed() > Duration::from_secs(5) {
                    drop(held);
                    panic!("waiter did not register");
                }
                thread::sleep(Duration::from_millis(5));
            }
            let watch = scope.spawn(|| r.run(dir.path(), None, 1));
            thread::sleep(Duration::from_millis(2400));
            let result = watch.join();
            drop(held);
            drop(lease);
            result.unwrap();
        });
        let mut files = dir
            .path()
            .read_dir()
            .unwrap()
            .map(|f| f.unwrap().path())
            .collect::<Vec<_>>();
        files.sort();
        assert_eq!(files.len(), 2);
        let mut incident = None;
        for (i, path) in files.iter().enumerate() {
            let raw = std::fs::read_to_string(path).unwrap();
            assert!(
                !raw.contains("private-message")
                    && !raw.contains(dir.path().file_name().unwrap().to_str().unwrap())
            );
            let v: Value = serde_json::from_str(&raw).unwrap();
            assert!(path.ends_with(format!(
                "watchdog-freeze-{}-s{}.json",
                v["incident_id"],
                i + 1
            )));
            assert_eq!(v["sample_index"], i + 1);
            assert_eq!(
                *incident.get_or_insert(v["incident_id"].clone()),
                v["incident_id"]
            );
            let l = &v["locks"][0];
            assert_eq!(l["lock_name"], "SidecarManager");
            assert_eq!(l["holder_site_id"], "test:holder_site");
            assert_eq!(
                l["active_waiters"][0]["waiting_site_id"],
                "test:waiter_site"
            );
            assert!(l["held_ms"].as_u64().unwrap() >= 2000);
            assert_eq!(v["dispatch_gate"]["in_flight"], 1);
            assert_eq!(v["dispatch_gate"]["active_leases"]["test:lease_site"], 1);
            assert!(v["watchdog_sleep_drift_ms"].is_number());
        }
    }

    #[test]
    fn async_cancel_move_and_drop() {
        let r = Registry::new();
        let lock = tokio::sync::Mutex::new(());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let held = rt.block_on(async_lock(&lock, Some(&r), &Site("test:first", "test")));
        rt.block_on(async {
            assert!(tokio::time::timeout(
                Duration::from_millis(10),
                async_lock(&lock, Some(&r), &Site("test:second", "test"))
            )
            .await
            .is_err());
        });
        assert_eq!(r.locks()[1]["is_held"], true);
        thread::scope(|s| {
            s.spawn(move || drop(held));
        });
        assert_eq!(r.locks()[1]["is_held"], false);
        assert_eq!(r.locks()[1]["waiters_count"], 0);
    }

    #[test]
    fn cooldown_and_cap() {
        let mut budget = Budget::default();
        for i in 0..10 {
            assert!(budget.ready(i * 17000));
            budget.complete(i * 17000 + 2000);
            assert!(!budget.ready(i * 17000 + 16999));
        }
        assert!(!budget.ready(u64::MAX));
    }

    #[test]
    fn heartbeat_and_drain_thresholds() {
        let r = Registry::new();
        let mut sample = r.sample(37, None);
        sample["locks"][0]["held_ms"] = json!(2001);
        assert!(stalled(&sample));
        sample["locks"][0]["held_ms"] = json!(2000);
        assert!(!stalled(&sample));
        for key in ["ui_stall_ms", "tokio_stall_ms", "ui_probe_in_flight_ms"] {
            sample[key] = json!(3000);
            assert!(!stalled(&sample));
            sample[key] = json!(3001);
            assert!(stalled(&sample));
            sample[key] = json!(0);
        }
        let drain = r.drain(&Site("test:drain", "test"), 42);
        let ticket = r.lease(&Site("test:lease", "test"), 42);
        let dispatch = r.dispatch(r.ms() + 2001);
        assert_eq!(dispatch["draining_site_id"], "test:drain");
        assert_eq!(dispatch["leases_by_gate"]["42"]["test:lease"], 1);
        sample["dispatch_gate"] = dispatch;
        assert!(stalled(&sample));
        drop((ticket, drain));
        assert_eq!(r.dispatch(r.ms())["in_flight"], 0);
        assert_eq!(r.dispatch(r.ms())["draining_ms"], 0);
    }
    #[test]
    fn overflow_and_panic_cleanup() {
        let r = Registry::new();
        let tickets = (0..35)
            .map(|_| {
                r.manager
                    .waiters
                    .enter(&Site("test:wait", "test"), r.ms(), 0)
            })
            .collect::<Vec<_>>();
        assert_eq!(r.locks()[0]["waiters_overflow_count"], 3);
        assert_eq!(r.locks()[0]["waiters_count"], 35);
        drop(tickets);
        let lock = Mutex::new(());
        assert!(std::panic::catch_unwind(|| {
            let _held = sync_lock(&lock, Some(&r), &Site("test:panic", "test")).unwrap();
            panic!("test unwind");
        })
        .is_err());
        assert_eq!(r.locks()[0]["is_held"], false);
        assert_eq!(r.locks()[0]["waiters_count"], 0);
        let recovered = sync_lock(&lock, Some(&r), &Site("test:recover", "test"))
            .unwrap_or_else(PoisonError::into_inner);
        assert_eq!(r.locks()[0]["is_held"], true);
        drop(recovered);
        assert_eq!(r.locks()[0]["is_held"], false);
    }
}
