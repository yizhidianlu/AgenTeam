use super::*;
use crate::hub_account::{self, PersistedHubIdentity};
use std::sync::Mutex;
use tauri::{
    ipc::{Channel, InvokeBody, Request},
    Emitter, Listener, Manager, WebviewWindow,
};

pub(crate) struct Session {
    identity: Option<PersistedHubIdentity>,
    pub(super) generation: u64,
    pub(super) stream: Option<tauri::async_runtime::JoinHandle<()>>,
    pub(super) panel_until: u64,
    pub(super) strong: bool,
    pub(super) recovery: Recovery,
    pub(super) view: Value,
    seq: u64,
    pub(super) bindings: std::collections::HashMap<String, (u64, u64)>,
    pub(super) cancelled: std::collections::HashSet<String>,
    pub(super) serving: std::collections::HashSet<String>,
    items: Vec<Value>,
    pub(super) open: std::collections::HashMap<String, relay::Open>,
    pub(super) tree: relay::Tree,
    pub(super) pair: Option<trust::pair::Pair>,
    pair_gate: std::sync::Arc<tokio::sync::Mutex<()>>,
    pub(super) hidden: std::collections::HashSet<String>,
    pub(super) image: Option<Image>,
    started: std::time::Instant,
}
pub(super) fn empty() -> Value {
    json!({"stateEpoch":0,"devices":[],"edges":[],"quota":null,"transfers":[],"pairings":[],"previews":[],"items":[]})
}
impl Session {
    pub(super) fn decode(&mut self, raw: Value) -> Result<Value, Value> {
        let body = raw.get("call").unwrap_or(&raw);
        let rid = match (body.get("requestId"), body.get("request_id")) {
            (Some(v), None) | (None, Some(v))
                if v.as_str().is_some_and(|x| {
                    uuid::Uuid::parse_str(x).is_ok_and(|i| i.to_string() == x)
                }) =>
            {
                v.clone()
            }
            _ => Value::Null,
        };
        let pair = matches!(
            body["action"]["op"].as_str(),
            Some("offer" | "claim" | "decide")
        );
        parse_call(raw, self.generation).map_err(|e| self.reply(rid, e, "", Value::Null, pair))
    }
    pub(super) fn result(&mut self, id: Value, code: &str) -> Value {
        self.reply(id, code, "", Value::Null, false)
    }
    pub(super) fn discard(&mut self, p: &trust::pair::Pair) {
        let id = p.view()["pairingId"].clone();
        if let Some(rows) = self.view["pairings"].as_array_mut() {
            rows.retain(|v| v["pairingId"] != id);
        }
        if let Some(id) = id.as_str() {
            self.hidden.insert(id.into());
        }
        self.pair = None;
    }
    pub(super) fn reply(
        &mut self,
        id: Value,
        code: &str,
        op: &str,
        detail: Value,
        pair_error: bool,
    ) -> Value {
        self.seq += 1;
        let mut view = self.view.clone();
        view["items"] = json!(self.items);
        view["previews"] = Value::Array(self.open.values().map(|o| o.meta.clone()).collect());
        if let Some(pair) = self.pair.as_ref() {
            let p = pair.view();
            if let Some(pairs) = view["pairings"].as_array_mut() {
                pairs.retain(|prior| prior["pairingId"] != p["pairingId"]);
                pairs.push(p)
            }
        }
        let local = self.pair.as_ref().map(|p| p.view()).unwrap_or_default();
        let done = matches!(local["state"].as_str(), Some("active" | "already_paired"));
        let detail = if code == "OK" { detail } else { Value::Null };
        let scene = if matches!(code, "ACCOUNT_CHANGED" | "AUTH") {
            "S0"
        } else if !detail.is_null() {
            match op {
                "publish" | "pickShare" | "stop" | "update" => "S4",
                "fetch" => "S6",
                _ => "S5",
            }
        } else if local["state"] == "rejected"
            || view["pairings"].as_array().is_some_and(|ps| {
                ps.iter().any(|p| {
                    matches!(
                        p["state"].as_str(),
                        Some("offered" | "claimed" | "compare" | "one_confirmed")
                    )
                })
            })
        {
            "S1"
        } else if done {
            "S3"
        } else if pair_error && code != "OK" {
            "S1"
        } else if view["devices"].as_array().is_some_and(|d| !d.is_empty()) {
            "S3"
        } else {
            "S0"
        };
        if done && code == "OK" && view["devices"].as_array().is_some_and(|d| !d.is_empty()) {
            if let Some(p) = self.pair.take() {
                self.discard(&p);
            }
        }
        json!({"request_id":id,"account_generation":self.generation,"seq":self.seq,"scene":scene,"neg":if code=="ACCOUNT_CHANGED"{"account_switched"}else{""},"code":code,"data":view,"detail":detail})
    }
    fn clear(&mut self) {
        if let Some(task) = self.stream.take() {
            task.abort()
        }
        self.open.clear();
        self.bindings.clear();
        self.cancelled.clear();
        self.serving.clear();
        self.tree = Default::default();
        self.image = None;
        self.pair = None;
        self.pair_gate = Default::default();
        self.hidden.clear();
        self.panel_until = 0;
        self.strong = false;
        self.view = empty();
    }
    fn switch(&mut self, next: Option<PersistedHubIdentity>) -> Option<Value> {
        if self.identity == next {
            return None;
        }
        self.identity = next;
        self.items.clear();
        self.generation += 1;
        self.clear();
        self.recovery = Recovery::default();
        Some(self.result(Value::Null, "ACCOUNT_CHANGED"))
    }
    pub(super) fn now(&self) -> u64 {
        self.started.elapsed().as_millis() as u64
    }
}
pub(super) type Shared = Mutex<Session>;
pub(super) fn session(identity: Option<PersistedHubIdentity>) -> Session {
    Session {
        identity,
        generation: 1,
        stream: None,
        panel_until: 0,
        strong: false,
        recovery: Recovery::default(),
        view: empty(),
        seq: 0,
        bindings: Default::default(),
        cancelled: Default::default(),
        serving: Default::default(),
        items: vec![],
        open: Default::default(),
        tree: Default::default(),
        pair: None,
        pair_gate: Default::default(),
        hidden: Default::default(),
        image: None,
        started: std::time::Instant::now(),
    }
}
pub(crate) fn install(app: &tauri::App) {
    app.manage(Mutex::new(session(hub_account::persisted_hub_identity())));
    let handle = app.handle().clone();
    if let Some(main) = handle.get_webview_window("main") {
        let app_handle = handle.clone();
        main.on_window_event(move |e| {
            if matches!(e, tauri::WindowEvent::Destroyed) {
                if let Ok(mut s) = app_handle.state::<Shared>().lock() {
                    s.clear()
                }
            }
        });
    }
    app.listen(hub_account::CHANGED_EVENT, move |_| {
        let state = handle.state::<Shared>();
        let event = state
            .lock()
            .ok()
            .and_then(|mut s| s.switch(hub_account::persisted_hub_identity()));
        if let Some(payload) = event {
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.emit_to("main", "device-link://change", payload);
            }
        }
    });
}
pub(super) async fn refresh_pair(state: &Shared, g: u64, id: &PersistedHubIdentity) -> Res<bool> {
    let (mut p, gate) = {
        let s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != g {
            return Err("ACCOUNT_GEN_STALE");
        }
        let Some(p) = s.pair.clone() else {
            return Ok(false);
        };
        let Ok(gate) = s.pair_gate.clone().try_lock_owned() else {
            return Ok(false);
        };
        (p, gate)
    };
    match p.view()["state"].as_str() {
        Some("active" | "already_paired") => return Ok(true),
        Some("offered" | "claimed" | "compare" | "one_confirmed" | "expired") => (),
        _ => return Ok(false),
    }
    let result = p.refresh(id).await;
    let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
    if s.generation != g
        || !std::sync::Arc::ptr_eq(&s.pair_gate, tokio::sync::OwnedMutexGuard::mutex(&gate))
    {
        return Err("ACCOUNT_GEN_STALE");
    }
    if let Err(code) = result {
        s.discard(&p);
        return Err(code);
    }
    let complete = p.view()["state"] == "active";
    s.pair = Some(p);
    Ok(complete)
}
#[tauri::command]
pub(crate) async fn device_link_call(
    window: WebviewWindow,
    request: Request<'_>,
    state: tauri::State<'_, Shared>,
) -> Res<Value> {
    if window.label() != "main" {
        return Err("NOT_FOUND");
    }
    let raw = match request.body() {
        InvokeBody::Json(v) => v.clone(),
        _ => Value::Null,
    };
    let (call, identity) = {
        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
        let call = match s.decode(raw) {
            Ok(c) => c,
            Err(frame) => return Ok(frame),
        };
        s.panel_until = s.now().saturating_add(60000);
        (call, s.identity.clone())
    };
    let op = call["action"]["op"].as_str().ok_or("BAD_INPUT")?;
    let mut detail = Value::Null;
    let g = call["account_generation"].as_u64().ok_or("BAD_INPUT")?;
    let mut pair_error = matches!(op, "offer" | "claim" | "decide");
    let result = match identity.as_ref().filter(|id| id.signed_in) {
        None => Err("AUTH"),
        Some(id) if matches!(op, "offer" | "claim" | "decide") => {
            let (mut pair, gate) = {
                let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
                if s.generation != g {
                    return Err("ACCOUNT_GEN_STALE");
                }
                let Ok(gate) = s.pair_gate.clone().try_lock_owned() else {
                    return Ok(s.reply(call["request_id"].clone(), "BUSY", op, Value::Null, true));
                };
                (s.pair.clone(), gate)
            };
            let outcome = if op == "decide" {
                match pair.as_mut() {
                    Some(p) => p.decide(id, &call["action"]).await,
                    None => Err("STALE"),
                }
            } else {
                match trust::pair::start(id, &call["action"]).await {
                    Ok(p) => {
                        pair = Some(p);
                        Ok(())
                    }
                    Err(e) => Err(e),
                }
            };
            let complete = {
                let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
                if s.generation != g
                    || !std::sync::Arc::ptr_eq(
                        &s.pair_gate,
                        tokio::sync::OwnedMutexGuard::mutex(&gate),
                    )
                {
                    return Ok(s.result(call["request_id"].clone(), "ACCOUNT_GEN_STALE"));
                }
                if matches!(
                    outcome,
                    Err("MISMATCH"
                        | "PROOF_INVALID"
                        | "CODE_USED"
                        | "CODE_EXPIRED"
                        | "CODE_INVALID"
                        | "MODE_CONFLICT"
                        | "STALE"
                        | "REVOKED"
                        | "KEY_LOST")
                ) {
                    if let Some(p) = pair.as_ref() {
                        s.discard(p);
                    }
                } else {
                    if op != "decide" && outcome.is_ok() {
                        if let Some(old) = s.pair.take() {
                            s.discard(&old);
                        }
                    }
                    s.pair = pair;
                }
                s.pair.as_ref().is_some_and(|p| {
                    matches!(
                        p.view()["state"].as_str(),
                        Some("active" | "already_paired")
                    )
                })
            };
            if complete && outcome.is_ok() {
                stream::ensure(&window, g, id, true).await
            } else {
                outcome
            }
        }
        Some(id) if op == "state" => match refresh_pair(&state, g, id).await {
            Err(code) => {
                pair_error = true;
                Err(code)
            }
            Ok(force) => stream::ensure(&window, g, id, force).await,
        },
        Some(id) if matches!(op, "init" | "reset") => {
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
            let reset = op == "reset";
            let accepted = tauri::async_runtime::spawn_blocking(move || {
                window
                    .dialog()
                    .message(if reset {
                        "重置会清空全部共享、绑定和旧设备。确认重置？"
                    } else {
                        "确认初始化设备信任圈？"
                    })
                    .buttons(MessageDialogButtons::OkCancel)
                    .blocking_show()
            })
            .await
            .map_err(|_| "UNAVAILABLE")?;
            if !accepted {
                Err("CANCELLED")
            } else if state.lock().map_err(|_| "UNAVAILABLE")?.generation
                != call["account_generation"].as_u64().ok_or("BAD_INPUT")?
            {
                Err("ACCOUNT_GEN_STALE")
            } else {
                trust::change(id, op, &control::Native).await
            }
        }
        Some(id) if matches!(op, "revokeEdge" | "revokeDevice") => {
            trust::revoke(id, &call["action"], &control::Native).await
        }
        Some(id) if op == "list" => match relay::list(
            window.clone(),
            id,
            call["account_generation"].as_u64().ok_or("BAD_INPUT")?,
            &call["action"],
        )
        .await
        {
            Ok(tree) => {
                detail = tree;
                Ok(())
            }
            Err(e) => Err(e),
        },
        Some(id)
            if matches!(
                op,
                "preview_open" | "preview_open_image" | "preview_heartbeat" | "preview_close"
            ) =>
        {
            match relay::preview_action(
                window.clone(),
                id,
                call["account_generation"].as_u64().ok_or("BAD_INPUT")?,
                &call["action"],
            )
            .await
            {
                Ok(d) => {
                    detail = d;
                    Ok(())
                }
                Err(e) => Err(e),
            }
        }
        Some(id) if matches!(op, "pickShare" | "publish" | "update" | "stop") => {
            match files::share(
                window.clone(),
                id,
                call["account_generation"].as_u64().ok_or("BAD_INPUT")?,
                &call["action"],
            )
            .await
            {
                Ok(d) => {
                    detail = d;
                    Ok(())
                }
                Err(e) => Err(e),
            }
        }
        Some(id) if op == "cancel" => {
            relay::cancel(
                &window,
                id,
                call["account_generation"].as_u64().ok_or("BAD_INPUT")?,
                call["action"]["id"].as_str().ok_or("BAD_INPUT")?,
            )
            .await
        }
        Some(id) if matches!(op, "fetch" | "inbox" | "export" | "openLocal") => {
            let g = call["account_generation"].as_u64().ok_or("BAD_INPUT")?;
            let r = match op {
                "fetch" => relay::fetch(window.clone(), id, g, &call["action"])
                    .await
                    .map(|v| {
                        detail = v;
                    }),
                "inbox" => Ok(()),
                _ => files::export(window.clone(), id, g, &call["action"]).await,
            };
            if r.is_ok() {
                match files::inbox(id) {
                    Ok(items) => {
                        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
                        if g != s.generation {
                            Err("ACCOUNT_GEN_STALE")
                        } else {
                            s.items = items;
                            Ok(())
                        }
                    }
                    Err(e) => Err(e),
                }
            } else {
                r
            }
        }
        Some(_) => Err("BAD_INPUT"),
    };
    let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
    let code = if call["account_generation"] != s.generation
        || identity != hub_account::persisted_hub_identity()
    {
        "ACCOUNT_GEN_STALE"
    } else {
        result.err().unwrap_or("OK")
    };
    if code == "AUTH"
        || code == "OK" && matches!(op, "reset" | "init" | "revokeEdge" | "revokeDevice")
    {
        s.clear()
    }
    Ok(s.reply(call["request_id"].clone(), code, op, detail, pair_error))
}
#[tauri::command]
pub(crate) fn preview_claim_image(
    window: WebviewWindow,
    account_generation: u64,
    preview_id: String,
    token: String,
    channel: Channel<ImageChunk>,
    state: tauri::State<'_, Shared>,
) -> Res<()> {
    if window.label() != "main" {
        return Err("NOT_FOUND");
    }
    let token = Zeroizing::new(token);
    let (transfer, ver) = {
        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != account_generation {
            return Err("ACCOUNT_GEN_STALE");
        }
        let now = s.now();
        let img = s.image.as_mut().ok_or("NOT_FOUND")?;
        img.claim(account_generation, &preview_id, window.label(), &token, now)?;
        (img.transfer.clone(), img.ver)
    };
    loop {
        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != account_generation {
            return Err("ACCOUNT_GEN_STALE");
        }
        let now = s.now();
        let img = s
            .image
            .as_mut()
            .filter(|i| i.preview == preview_id)
            .ok_or("NOT_FOUND")?;
        let Some(chunk) = img.next(account_generation, &transfer, ver, now)? else {
            return Ok(());
        };
        let last = chunk.last;
        if channel.send(chunk).is_err() {
            s.image = None;
            return Err("BROKEN");
        }
        if last {
            return Ok(());
        }
    }
}
