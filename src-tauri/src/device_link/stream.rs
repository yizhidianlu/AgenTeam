use super::*;
use crate::hub_account::PersistedHubIdentity;
use commands::Shared;
use serde::Deserialize;
use std::{collections::HashSet, time::Duration};
use tauri::{Emitter, Manager, WebviewWindow};
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    e: u64,
    state_epoch: u64,
    seq: u64,
    quota: Quota,
    devices: Vec<Device>,
    edges: Vec<Edge>,
    shares: Vec<Share>,
    active_transfers: Vec<Value>,
    pending_pairings: Vec<Value>,
    revoked_since: Vec<Value>,
    cursor: Option<String>,
}
#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Quota {
    actual_charged_bytes: u64,
    abnormal_cap_settled_bytes: u64,
    active_held_bytes: u64,
    abnormal_hold_count: u64,
    limit_bytes: u64,
    reset_at: u64,
}
fn millis(sec: u64) -> Res<u64> {
    sec.checked_mul(1000)
        .filter(|v| *v <= MAX)
        .ok_or("BAD_INPUT")
}
impl Quota {
    fn view(&self) -> Res<Value> {
        let used = self
            .actual_charged_bytes
            .checked_add(self.abnormal_cap_settled_bytes)
            .ok_or("BAD_INPUT")?;
        if [
            used,
            self.active_held_bytes,
            self.abnormal_hold_count,
            self.limit_bytes,
        ]
        .into_iter()
        .any(|n| n > MAX)
        {
            return Err("BAD_INPUT");
        }
        Ok(
            json!({"usedBytes":used,"heldBytes":self.active_held_bytes,"actualChargedBytes":self.actual_charged_bytes,"abnormalCapSettledBytes":self.abnormal_cap_settled_bytes,"abnormalHoldCount":self.abnormal_hold_count,"limitBytes":self.limit_bytes,"resetAtMs":millis(self.reset_at)?}),
        )
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Device {
    id: String,
    name: String,
    platform: String,
    online: bool,
    pair_count: u64,
    last_seen: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edge {
    id: String,
    a: String,
    b: String,
    edge_gen: u64,
    edge_revoked: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Share {
    id: String,
    src: String,
    ver: u64,
    live: bool,
    updated_at: u64,
}
fn valid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s)
}
fn rows<'a>(v: &'a Value, k: &str) -> impl Iterator<Item = &'a Value> {
    v[k].as_array().into_iter().flatten()
}
pub(super) fn active(v: &Value) -> bool {
    rows(v, "devices").any(|d| {
        d["trustStatus"] == "self"
            && rows(d, "shares")
                .any(|s| matches!(s["status"].as_str(), Some("live" | "pending_sync")))
    }) || rows(v, "pairings").any(|p| {
        matches!(
            p["state"].as_str(),
            Some("offered" | "claimed" | "compare" | "one_confirmed")
        )
    }) || rows(v, "transfers")
        .any(|t| matches!(t["state"].as_str(), Some("reserved" | "active" | "closing")))
        || rows(v, "previews").next().is_some()
}
fn project(pages: Vec<Page>, me: &str) -> Res<Value> {
    let mut v = commands::empty();
    let mut incoming = vec![];
    let mut devices = vec![];
    let mut edges = vec![];
    let mut shares = vec![];
    let mut pairs = vec![];
    let mut transfers = vec![];
    let mut generations = std::collections::HashMap::new();
    let mut ids = HashSet::new();
    let mut revoked = vec![];
    let positive = |n: &Value| n.as_u64().is_some_and(|x| (1..=MAX).contains(&x));
    for p in pages {
        v["quota"] = p.quota.view()?;
        v["stateEpoch"] = json!(p.seq);
        for d in p.devices {
            if !valid(&d.id) || !ids.insert(d.id.clone()) || d.pair_count > MAX {
                return Err("BAD_INPUT");
            }
            devices.push(json!({"deviceId":d.id,"name":d.name,"platform":d.platform,"online":d.online,"trustStatus":if d.id==me{"self"}else{"unverified"},"pairCount":d.pair_count,"lastSeenMs":d.last_seen.map(millis).transpose()?,"shares":[]}))
        }
        for edge in p.edges {
            let peer = if edge.a == me {
                edge.b
            } else if edge.b == me {
                edge.a
            } else {
                return Err("STALE");
            };
            if !valid(&peer)
                || peer == me
                || !valid(&edge.id)
                || !(1..=MAX).contains(&edge.edge_gen)
            {
                return Err("BAD_INPUT");
            }
            edges.push(json!({"pairingId":edge.id,"peerDeviceId":peer,"edgeGen":edge.edge_gen,"status":if edge.edge_revoked{"revoked"}else{"active"},"pinReady":false}));
        }
        shares.extend(p.shares);
        for r in p.revoked_since {
            if !r["seq"].as_u64().is_some_and(|n| n > 0 && n <= p.seq)
                || !r["id"].as_str().is_some_and(valid)
                || !matches!(
                    r["kind"].as_str(),
                    Some("share" | "stop" | "device" | "edge" | "reset" | "revoke" | "cancel")
                )
                || ["ver", "edge_gen"]
                    .iter()
                    .any(|k| !r[*k].is_null() && !positive(&r[*k]))
            {
                return Err("BAD_INPUT");
            }
            revoked.push(r);
        }
        for t in p.active_transfers {
            if t["src"] == t["dst"]
                || !matches!(t["op"].as_str(), Some("list" | "fetch" | "preview"))
                || ["edge_gen", "lease_epoch", "deadline"]
                    .iter()
                    .any(|k| !positive(&t[*k]))
                || [
                    "sender_lease_until",
                    "receiver_lease_until",
                    "relay_lease_until",
                ]
                .iter()
                .any(|k| {
                    t.get(*k)
                        .is_none_or(|n| !(positive(n) || n.is_null() && t["state"] != "active"))
                })
            {
                return Err("BAD_INPUT");
            }
            let sending = t["src"] == me;
            if !sending && t["dst"] != me {
                return Err("STALE");
            }
            for k in ["id", "src", "dst", "share_id"] {
                if !t[k].as_str().is_some_and(valid) {
                    return Err("BAD_INPUT");
                }
            }
            if !t["share_ver"]
                .as_u64()
                .is_some_and(|n| (1..=MAX).contains(&n))
                || !matches!(
                    t["state"].as_str(),
                    Some("reserved" | "active" | "closing" | "expired_reaping")
                )
            {
                return Err("BAD_INPUT");
            }
            if generations
                .insert(
                    t["id"].as_str().ok_or("BAD_INPUT")?.to_owned(),
                    t["edge_gen"].clone(),
                )
                .is_some()
            {
                return Err("BAD_INPUT");
            }
            if sending && t["state"] == "reserved" {
                incoming.push(t.clone())
            }
            transfers.push(json!({"transferId":t["id"],"deviceId":if sending{&t["dst"]}else{&t["src"]},"direction":if sending{"send"}else{"receive"},"shareId":t["share_id"],"shareVer":t["share_ver"],"relPath":null,"state":t["state"],"bytesDone":0,"bytesTotal":null,"errorCode":null}))
        }
        for pair in p.pending_pairings {
            if !pair["old_id"].as_str().is_some_and(valid)
                || !positive(&pair["expires"])
                || (pair["old_id"] != me && pair["new_id"] != me)
                || (if pair["state"] == "offered" {
                    !pair["new_id"].is_null() || !pair["edge_gen"].is_null()
                } else {
                    !pair["new_id"].as_str().is_some_and(valid)
                        || pair["new_id"] == pair["old_id"]
                        || !positive(&pair["edge_gen"])
                })
            {
                return Err("BAD_INPUT");
            }
            if !pair["id"].as_str().is_some_and(valid)
                || !matches!(
                    pair["state"].as_str(),
                    Some("offered" | "claimed" | "compare" | "one_confirmed")
                )
                || !matches!(
                    pair["pair_mode"].as_str(),
                    Some("register_device" | "add_edge")
                )
            {
                return Err("BAD_INPUT");
            }
            pairs.push(json!({"pairingId":pair["id"],"pairMode":pair["pair_mode"],"state":pair["state"],"expiresAtMs":millis(pair["expires"].as_u64().ok_or("BAD_INPUT")?)?,"code":null,"sasHex":null,"sasConfirmed":false,"oldConfirmed":false,"candidateConfirmed":false}));
        }
    }
    if !ids.contains(me) {
        return Err("REVOKED");
    }
    for share in shares {
        if !valid(&share.id) || !(1..=MAX).contains(&share.ver) {
            return Err("BAD_INPUT");
        }
        let d = devices
            .iter_mut()
            .find(|d| d["deviceId"] == share.src)
            .ok_or("STALE")?;
        d["shares"].as_array_mut().ok_or("BAD_INPUT")?.push(json!({"shareId":share.id,"name":null,"rootLabel":null,"ver":share.ver,"fileCount":null,"totalBytes":null,"status":if share.live{"live"}else{"stopped"},"updatedAtMs":millis(share.updated_at)?}))
    }
    for r in revoked {
        let id = &r["id"];
        if r["kind"] == "reset" {
            continue;
        }
        if id == me && matches!(r["kind"].as_str(), Some("device" | "revoke")) {
            return Err("REVOKED");
        }
        for edge in &mut edges {
            if (edge["pairingId"] == *id || edge["peerDeviceId"] == *id)
                && r["edge_gen"]
                    .as_u64()
                    .is_none_or(|n| edge["edgeGen"].as_u64() <= Some(n))
            {
                edge["status"] = json!("revoked");
                edge["pinReady"] = json!(false);
            }
        }
        for d in &mut devices {
            if d["deviceId"] == *id {
                d["trustStatus"] = json!("revoked");
                d["online"] = json!(false);
            }
            if let Some(shares) = d["shares"].as_array_mut() {
                for share in shares {
                    if share["shareId"] == *id
                        && r["ver"]
                            .as_u64()
                            .is_none_or(|n| share["ver"].as_u64() <= Some(n))
                    {
                        share["status"] = json!("stopped");
                    }
                }
            }
        }
        transfers.retain(|t| t["transferId"] != *id);
    }
    transfers.retain(|t| {
        edges.iter().any(|e| {
            e["peerDeviceId"] == t["deviceId"]
                && e["status"] == "active"
                && t["transferId"].as_str().and_then(|id| generations.get(id))
                    == Some(&e["edgeGen"])
        }) && devices.iter().any(|d| {
            let source = if t["direction"] == "send" {
                Some(me)
            } else {
                t["deviceId"].as_str()
            };
            d["deviceId"].as_str() == source
                && rows(d, "shares").any(|a| {
                    a["shareId"] == t["shareId"]
                        && a["ver"] == t["shareVer"]
                        && a["status"] == "live"
                })
        })
    });
    incoming.retain(|row| transfers.iter().any(|t| row["id"] == t["transferId"]));
    v["devices"] = Value::Array(devices);
    v["edges"] = Value::Array(edges);
    v["pairings"] = Value::Array(pairs);
    v["transfers"] = Value::Array(transfers);
    v["_incoming"] = Value::Array(incoming);
    Ok(v)
}
async fn snapshot(
    window: &WebviewWindow,
    g: u64,
    identity: &PersistedHubIdentity,
    b: &trust::Bound,
) -> Res<Value> {
    let mut pages: Vec<Page> = vec![];
    let mut cursors = HashSet::new();
    let mut cursor = String::new();
    loop {
        {
            let state = window.state::<Shared>();
            let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
            if s.generation != g {
                return Err("ACCOUNT_CHANGED");
            }
            let now = s.now();
            if !s.recovery.page(now) {
                return Err("RATE");
            }
        }
        let retry = std::cell::Cell::new(0);
        let mut request = Box::pin(control::RETRY_SECONDS.scope(
            retry,
            control::request::<Page>(identity, "state", None, b.signer(), Some(&cursor)),
        ));
        let result = request.as_mut().await;
        if let Some(delay) = request
            .as_mut()
            .take_value()
            .map(|cell| cell.get())
            .filter(|d| *d > 0)
        {
            let state = window.state::<Shared>();
            let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
            if s.generation != g {
                return Err("ACCOUNT_CHANGED");
            }
            s.recovery.retry_after = s.now().saturating_add(delay.saturating_mul(1000));
        }
        drop(request);
        let page = result?;
        if page.e != b.epoch
            || page.state_epoch != page.seq
            || page.seq > MAX
            || pages
                .first()
                .is_some_and(|p| p.seq != page.seq || p.quota != page.quota)
            || page.devices.len()
                + page.shares.len()
                + page.edges.len()
                + page.pending_pairings.len()
                + page.active_transfers.len()
                + page.revoked_since.len()
                > 126
        {
            return Err("STALE");
        }
        let next = page.cursor.clone();
        pages.push(page);
        let Some(next) = next else {
            return project(pages, &b.id);
        };
        if !control::secret(&next) || !cursors.insert(next.clone()) {
            return Err("STALE");
        }
        cursor = next;
    }
}
#[derive(Default)]
pub(super) struct Events {
    buffer: Vec<u8>,
    id: Option<u64>,
    kind: String,
    data: String,
    barrier: bool,
    dirty: bool,
    urgent: bool,
}
impl Events {
    pub(super) fn feed(&mut self, bytes: &[u8], seq: &mut u64) -> Res<bool> {
        let mut refresh = false;
        let mut count = 0;
        for &byte in bytes {
            if byte != 10 {
                if self.buffer.len() >= 65536 {
                    return Err("LIMIT");
                }
                self.buffer.push(byte);
                continue;
            }
            let line = std::str::from_utf8(&self.buffer)
                .map_err(|_| "BAD_INPUT")?
                .trim_end_matches('\r');
            if line.is_empty() {
                if self.kind == "barrier" {
                    if self.id.is_some()
                        || serde_json::from_str::<Value>(&self.data).map_err(|_| "BAD_INPUT")?
                            ["seq"]
                            != *seq
                    {
                        return Err("CURSOR_EXPIRED");
                    }
                    self.barrier = true;
                    refresh = true
                } else if !self.kind.is_empty() || self.id.is_some() || !self.data.is_empty() {
                    count += 1;
                    if !matches!(
                        self.kind.as_str(),
                        "tick"
                            | "transfer"
                            | "quota"
                            | "pair"
                            | "presence"
                            | "share"
                            | "stop"
                            | "revoke"
                            | "reset"
                            | "offer"
                            | "cancel"
                            | "resync"
                    ) || self.id != Some(*seq + 1)
                        || count > 64
                        || *seq >= MAX
                    {
                        return Err("CURSOR_EXPIRED");
                    }
                    *seq += 1;
                    if self.kind != "tick" {
                        self.dirty = true;
                        refresh = true;
                    }
                    if matches!(self.kind.as_str(), "stop" | "reset" | "revoke" | "resync") {
                        self.urgent = true;
                    }
                }
                self.id = None;
                self.kind.clear();
                self.data.clear()
            } else if let Some(id) = line.strip_prefix("id:") {
                self.id = Some(id.trim().parse().map_err(|_| "BAD_INPUT")?)
            } else if let Some(kind) = line.strip_prefix("event:") {
                self.kind = kind.trim().into()
            } else if let Some(data) = line.strip_prefix("data:") {
                self.data = data.trim().into()
            }
            self.buffer.clear();
        }
        Ok(refresh)
    }
}
async fn load_view(
    w: &WebviewWindow,
    g: u64,
    id: &PersistedHubIdentity,
    b: &trust::Bound,
) -> Res<Value> {
    let state = w.state::<Shared>();
    {
        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != g {
            return Err("ACCOUNT_CHANGED");
        }
        let now = s.now();
        s.recovery.due.get_or_insert(now);
    }
    let mut v = snapshot(w, g, id, b).await?;
    let mut paired = HashSet::new();
    if let Some(edges) = v["edges"].as_array_mut() {
        for edge in edges {
            if edge["status"] == "active" {
                let peer = edge["peerDeviceId"].as_str().ok_or("BAD_INPUT")?;
                if trust::pair::peer_pin(
                    id,
                    b,
                    edge["pairingId"].as_str().ok_or("BAD_INPUT")?,
                    peer,
                    edge["edgeGen"].as_u64().ok_or("BAD_INPUT")?,
                )
                .is_ok()
                {
                    paired.insert(peer.to_owned());
                    edge["pinReady"] = json!(true);
                }
            }
        }
    }
    if let Some(devices) = v["devices"].as_array_mut() {
        for d in devices {
            if d["deviceId"].as_str().is_some_and(|id| paired.contains(id)) {
                d["trustStatus"] = json!("paired")
            }
        }
    }
    Ok(v)
}

impl commands::Session {
    fn invalidate_access(&mut self) {
        self.tree = Default::default();
        self.open.clear();
        self.image = None;
        self.cancelled.extend(self.bindings.keys().cloned());
        self.bindings.clear();
        self.cancelled.extend(self.serving.drain());
        self.view = commands::empty();
    }
    pub(super) fn install_projection(&mut self, mut v: Value) -> Res<Value> {
        if v["stateEpoch"].as_u64() < self.view["stateEpoch"].as_u64() {
            return Err("STALE");
        }
        let incoming = v
            .as_object_mut()
            .and_then(|o| o.remove("_incoming"))
            .ok_or("BAD_INPUT")?;
        if let Some(ps) = v["pairings"].as_array_mut() {
            ps.retain(|p| {
                !p["pairingId"]
                    .as_str()
                    .is_some_and(|id| self.hidden.contains(id))
            });
        }
        let active_ids: HashSet<_> = rows(&v, "transfers")
            .filter(|t| matches!(t["state"].as_str(), Some("active" | "reserved")))
            .filter_map(|t| t["transferId"].as_str())
            .collect();
        for t in rows(&self.view, "transfers") {
            if let Some(id) = t["transferId"]
                .as_str()
                .filter(|id| !active_ids.contains(id))
            {
                self.cancelled.insert(id.into());
                self.bindings.remove(id);
                self.serving.remove(id);
            }
        }
        self.open.retain(|_, o| {
            let m = &o.meta;
            m["transferId"]
                .as_str()
                .is_some_and(|id| active_ids.contains(id))
                && rows(&v, "edges")
                    .any(|e| e["peerDeviceId"] == m["deviceId"] && e["pinReady"] == true)
                && rows(&v, "devices").any(|d| {
                    d["deviceId"] == m["deviceId"]
                        && d["online"] == true
                        && rows(d, "shares").any(|a| {
                            a["shareId"] == m["shareId"]
                                && a["ver"] == m["shareVer"]
                                && a["status"] == "live"
                        })
                })
        });
        if self
            .image
            .as_ref()
            .is_some_and(|i| !self.open.contains_key(&i.preview))
        {
            self.image = None;
        }
        if self.view["edges"] != v["edges"] || self.view["devices"] != v["devices"] {
            self.tree = Default::default();
        }
        self.view = v;
        self.strong = active(&self.view);
        self.recovery.due = None;
        Ok(incoming)
    }
}
fn install(
    s: &mut commands::Session,
    w: &WebviewWindow,
    g: u64,
    id: &PersistedHubIdentity,
    v: Value,
) -> Res<()> {
    if s.generation != g {
        return Err("ACCOUNT_CHANGED");
    }
    let incoming = s.install_projection(v)?;

    if let Some(transfers) = incoming.as_array() {
        for t in transfers {
            let Some(tid) = t["id"].as_str() else {
                continue;
            };
            if s.cancelled.contains(tid) || !s.serving.insert(tid.to_string()) {
                continue;
            }
            let w = w.clone();
            let id = id.clone();
            let t = t.clone();
            tauri::async_runtime::spawn(async move {
                let _ = relay::serve(w, id, g, t).await;
            });
        }
    }

    Ok(())
}
static FIRST: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(super) async fn ensure(
    w: &WebviewWindow,
    g: u64,
    id: &PersistedHubIdentity,
    force: bool,
) -> Res<()> {
    let _guard = FIRST.lock().await;
    let state = w.state::<Shared>();
    {
        let s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != g {
            return Err("ACCOUNT_GEN_STALE");
        }
        if !force && s.stream.is_some() && s.view["quota"].is_object() {
            return Ok(());
        }
    }
    let Some(b) = trust::current(id).await? else {
        return if force { Err("STALE") } else { Ok(()) };
    };
    let v = load_view(w, g, id, &b).await?;
    let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
    install(&mut s, w, g, id, v)?;
    if s.stream.is_none() {
        s.stream = Some(tauri::async_runtime::spawn(run(
            w.clone(),
            g,
            id.clone(),
            b,
        )));
    }
    Ok(())
}
async fn connection(
    w: &WebviewWindow,
    g: u64,
    id: &PersistedHubIdentity,
    b: &trust::Bound,
) -> Res<()> {
    let state = w.state::<Shared>();
    let prior = {
        let s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != g {
            return Err("ACCOUNT_CHANGED");
        }
        s.view["quota"]
            .is_object()
            .then(|| s.view["stateEpoch"].as_u64())
            .flatten()
    };
    let mut pending = if prior.is_none() {
        Some(load_view(w, g, id, b).await?)
    } else {
        None
    };
    let mut seq = prior
        .or_else(|| pending.as_ref()?["stateEpoch"].as_u64())
        .ok_or("BAD_INPUT")?;
    let mut response = control::send(id, "events", None, b.signer(), None, Some(seq)).await?;
    let mut events = Events::default();
    loop {
        let bytes = tokio::time::timeout(Duration::from_secs(35), response.chunk())
            .await
            .map_err(|_| "OFFLINE")?
            .map_err(|_| "OFFLINE")?
            .ok_or("OFFLINE")?;
        if !events.feed(&bytes, &mut seq)? {
            continue;
        }
        if std::mem::take(&mut events.urgent) {
            let event = {
                let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
                if s.generation != g {
                    return Err("ACCOUNT_CHANGED");
                }
                s.invalidate_access();
                s.result(Value::Null, "REVOKED")
            };
            w.emit_to("main", "device-link://change", event)
                .map_err(|_| "OFFLINE")?;
        }
        if !events.barrier {
            continue;
        }
        let pair_error = commands::refresh_pair(&state, g, id).await;
        if std::mem::take(&mut events.dirty) || matches!(pair_error, Ok(true)) {
            let v = load_view(w, g, id, b).await?;
            if v["stateEpoch"].as_u64() < Some(seq) {
                return Err("CURSOR_EXPIRED");
            }
            pending = Some(v);
        }
        let event = {
            let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
            if s.generation != g {
                return Err("ACCOUNT_CHANGED");
            }
            if let Some(v) = pending.take() {
                install(&mut s, w, g, id, v)?;
            }
            s.reply(
                Value::Null,
                pair_error.err().unwrap_or("OK"),
                "state",
                Value::Null,
                pair_error.is_err(),
            )
        };
        w.emit_to("main", "device-link://change", event)
            .map_err(|_| "OFFLINE")?;
    }
}
pub(super) async fn run(w: WebviewWindow, g: u64, id: PersistedHubIdentity, b: trust::Bound) {
    let mut retry = 1u64;
    loop {
        let error = {
            let connection = connection(&w, g, &id, &b);
            tokio::pin!(connection);
            loop {
                let wait = {
                    let state = w.state::<Shared>();
                    let Ok(mut s) = state.lock() else { return };
                    if s.generation != g {
                        return;
                    }
                    if !s.strong && s.open.is_empty() && s.panel_until <= s.now() {
                        s.stream = None;
                        return;
                    }
                    if s.strong || !s.open.is_empty() {
                        60000
                    } else {
                        s.panel_until - s.now().min(s.panel_until)
                    }
                };
                tokio::select! {
                result=&mut connection=>break result.err().unwrap_or("OFFLINE"),
                _=tokio::time::sleep(Duration::from_millis(wait))=>continue
                }
            }
        };
        let terminal = matches!(
            error,
            "AUTH" | "ACCOUNT_CHANGED" | "REVOKED" | "PROOF_INVALID"
        );
        let payload = {
            let state = w.state::<Shared>();
            let Ok(mut s) = state.lock() else { return };
            if s.generation != g {
                return;
            }
            s.invalidate_access();
            let now = s.now();
            s.recovery.invalidate(now);
            if terminal {
                s.strong = false;
                s.stream = None
            }
            s.result(Value::Null, error)
        };
        let _ = w.emit_to("main", "device-link://change", payload);
        if terminal {
            return;
        }
        let delay = if error == "CURSOR_EXPIRED" {
            500
        } else {
            retry * 1000 + (uuid::Uuid::new_v4().as_u128() % (retry as u128 * 200 + 1)) as u64
        };
        tokio::time::sleep(Duration::from_millis(delay)).await;
        retry = (retry * 2).min(30)
    }
}

#[tokio::test]
async fn live_updates_and_preview_revocation() {
    let mut s = commands::session(None);
    let mut events = Events::default();
    let mut seq = 8;
    assert!(events
        .feed(b"event: barrier\ndata: {\"seq\":8}\n\n", &mut seq)
        .unwrap());
    assert!(!events.feed(b"id: 9\nevent: tick\n\n", &mut seq).unwrap());
    assert!(events.feed(b"id: 10\nevent: quota\n\n", &mut seq).unwrap());
    assert!(events.dirty && !events.urgent);
    let mut v = sample_projection();
    let meta = relay::sample_preview(&mut s);
    v["transfers"] = json!([{"transferId":meta["transferId"],"state":"active","deviceId":meta["deviceId"],"shareId":meta["shareId"],"shareVer":1}]);
    v["stateEpoch"] = json!(10);
    s.install_projection(v.clone()).unwrap();
    assert_eq!(s.open.len(), 1);
    assert!(events.feed(b"id: 11\nevent: revoke\n\n", &mut seq).unwrap());
    assert!(events.urgent);
    v["stateEpoch"] = json!(11);
    v["edges"][0]["pinReady"] = json!(false);
    v["transfers"] = json!([]);
    s.install_projection(v).unwrap();
    assert!(s.open.is_empty() && s.cancelled.contains(meta["transferId"].as_str().unwrap()));
    assert_eq!(s.install_projection(sample_projection()), Err("STALE"));
}

#[test]
fn domain_refresh() {
    for kind in [
        "pair", "presence", "share", "stop", "revoke", "reset", "offer", "cancel", "resync",
        "transfer", "quota",
    ] {
        let mut events = Events::default();
        let mut seq = 0;
        assert_eq!(
            events.feed(
                format!("id: 1\nevent: {kind}\ndata: {{}}\n\n").as_bytes(),
                &mut seq
            ),
            Ok(true),
            "{kind}"
        );
    }
}
#[test]
fn quota_keys() {
    let q = Quota {
        actual_charged_bytes: 1,
        abnormal_cap_settled_bytes: 2,
        active_held_bytes: 4,
        abnormal_hold_count: 1,
        limit_bytes: 10,
        reset_at: 100,
    };
    assert_eq!(
        q.view().unwrap(),
        json!({"usedBytes":3,"heldBytes":4,"actualChargedBytes":1,"abnormalCapSettledBytes":2,"abnormalHoldCount":1,"limitBytes":10,"resetAtMs":100000})
    );
}
#[test]
fn tick_and_barrier() {
    let mut events = Events::default();
    let mut seq = 8;
    assert!(!events
        .feed(b": heartbeat\r\n\r\nid: 9\nevent: ti", &mut seq)
        .unwrap());
    assert!(events
        .feed(b"ck\n\nevent: barrier\ndata: {\"seq\":9}\n\n", &mut seq)
        .unwrap());
    assert_eq!(seq, 9);
    assert!(events.feed(b"id: 11\nevent: tick\n\n", &mut seq).is_err());
}

#[cfg(test)]
fn sample_page() -> Page {
    let a = "00000000-0000-4000-8000-000000000001";
    let b = "00000000-0000-4000-8000-000000000002";
    let device = |id: &str, name: &str| Device {
        id: id.into(),
        name: name.into(),
        platform: "windows".into(),
        online: true,
        pair_count: 1,
        last_seen: None,
    };
    Page {
        e: 1,
        state_epoch: 8,
        seq: 8,
        devices: vec![device(a, "Desktop"), device(b, "Laptop")],
        quota: Quota {
            actual_charged_bytes: 30,
            abnormal_cap_settled_bytes: 0,
            active_held_bytes: 10,
            abnormal_hold_count: 0,
            limit_bytes: 10737418240,
            reset_at: 4102444800,
        },
        edges: vec![Edge {
            id: "00000000-0000-4000-8000-000000000003".into(),
            a: a.into(),
            b: b.into(),
            edge_gen: 1,
            edge_revoked: false,
        }],
        shares: vec![Share {
            id: "00000000-0000-4000-8000-000000000004".into(),
            src: b.into(),
            live: true,
            ver: 1,
            updated_at: 1700000000,
        }],
        active_transfers: vec![],
        pending_pairings: vec![],
        revoked_since: vec![],
        cursor: None,
    }
}
#[cfg(test)]
pub(super) fn sample_projection() -> Value {
    let page = sample_page();
    let me = page.devices[0].id.clone();
    let mut v = project(vec![page], &me).unwrap();
    v["devices"][1]["trustStatus"] = json!("paired");
    v["edges"][0]["pinReady"] = json!(true);
    v
}
#[test]
fn tombstones_and_malformed_rows() {
    let mut p = sample_page();
    let me = p.devices[0].id.clone();
    p.revoked_since = vec![
        json!({"seq":7,"kind":"stop","id":p.shares[0].id,"ver":2}),
        json!({"seq":8,"kind":"edge","id":p.edges[0].id,"edge_gen":1}),
    ];
    let v = project(vec![p], &me).unwrap();
    assert_eq!(v["edges"][0]["status"], "revoked");
    assert_eq!(v["devices"][1]["shares"][0]["status"], "stopped");
    for i in 0..3 {
        let mut p = sample_page();
        let rows = match i {
            0 => &mut p.revoked_since,
            1 => &mut p.pending_pairings,
            _ => &mut p.active_transfers,
        };
        rows.push(json!({"id":me,"state":"offered","pair_mode":"add_edge"}));
        assert!(project(vec![p], &me).is_err());
    }
}
