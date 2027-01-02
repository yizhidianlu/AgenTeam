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
            json!({"usedBytes":used,"heldBytes":self.active_held_bytes,"actualChargedBytes":self.actual_charged_bytes,"abnormalCapSettledBytes":self.abnormal_cap_settled_bytes,"activeHeldBytes":self.active_held_bytes,"abnormalHoldCount":self.abnormal_hold_count,"limitBytes":self.limit_bytes,"resetAtMs":millis(self.reset_at)?}),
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
    let mut ids = HashSet::new();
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
        for t in p.active_transfers {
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
            if sending && t["state"] == "reserved" {
                incoming.push(t.clone())
            }
            transfers.push(json!({"transferId":t["id"],"deviceId":if sending{&t["dst"]}else{&t["src"]},"direction":if sending{"send"}else{"receive"},"shareId":t["share_id"],"shareVer":t["share_ver"],"relPath":null,"state":t["state"],"bytesDone":0,"bytesTotal":null,"errorCode":null}))
        }
        for pair in p.pending_pairings {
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
}
impl Events {
    pub(super) fn feed(&mut self, bytes: &[u8], seq: &mut u64) -> Res<bool> {
        let mut barrier = false;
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
                    barrier = true
                } else if !self.kind.is_empty() || self.id.is_some() || !self.data.is_empty() {
                    count += 1;
                    if !matches!(self.kind.as_str(), "tick" | "transfer" | "quota")
                        || self.id != Some(*seq + 1)
                        || count > 64
                        || *seq >= MAX
                    {
                        return Err("CURSOR_EXPIRED");
                    }
                    *seq += 1;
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
        Ok(barrier)
    }
}
async fn connection(
    w: &WebviewWindow,
    g: u64,
    id: &PersistedHubIdentity,
    b: &trust::Bound,
) -> Res<()> {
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
    let mut seq = v["stateEpoch"].as_u64().ok_or("BAD_INPUT")?;
    let mut response = control::send(id, "events", None, b.signer(), None, Some(seq)).await?;
    let mut events = Events::default();
    let mut ready = false;
    loop {
        let bytes = tokio::time::timeout(Duration::from_secs(35), response.chunk())
            .await
            .map_err(|_| "OFFLINE")?
            .map_err(|_| "OFFLINE")?
            .ok_or("OFFLINE")?;
        if events.feed(&bytes, &mut seq)? && !ready {
            let event = {
                let state = w.state::<Shared>();
                let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
                if s.generation != g {
                    return Err("ACCOUNT_CHANGED");
                }
                s.recovery.due = None;
                let incoming = v
                    .as_object_mut()
                    .and_then(|o| o.remove("_incoming"))
                    .unwrap_or(Value::Null);
                s.view = v.take();
                if let Some(transfers) = incoming.as_array() {
                    for t in transfers {
                        let Some(tid) = t["id"].as_str() else {
                            continue;
                        };
                        if !s.serving.insert(tid.to_string()) {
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
                s.strong = active(&s.view);
                s.result(Value::Null, "OK")
            };
            w.emit_to("main", "device-link://change", event)
                .map_err(|_| "OFFLINE")?;
            ready = true;
        }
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
            s.tree = Default::default();
            s.bindings.clear();
            let serving = std::mem::take(&mut s.serving);
            s.cancelled.extend(serving);
            s.open.clear();
            s.image = None;
            s.view = commands::empty();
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
