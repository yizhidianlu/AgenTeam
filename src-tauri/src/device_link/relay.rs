use super::trust::Bound;
use super::*;
use crate::hub_account::PersistedHubIdentity;
use futures_util::{SinkExt, StreamExt};
use p256::pkcs8::EncodePrivateKey;
use serde::Deserialize;
use std::io::{self, ErrorKind};
use std::time::{Duration, Instant};
use tokio_tungstenite::{
    tungstenite::{protocol::WebSocketConfig, Message},
    MaybeTlsStream, WebSocketStream,
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reserved {
    transfer_id: String,
    node: String,
    state: String,
    #[serde(alias = "deadline_ms")]
    deadline: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ticket {
    context: Value,
    url: String,
    ticket: String,
    lease_epoch: u64,
    ttl_ms: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Renewal {
    state: String,
    lease_epoch: u64,
    ttl_ms: u64,
    effective_lease_until: u64,
    transfer_deadline_ms: u64,
}
pub(super) struct Route {
    pub identity: PersistedHubIdentity,
    pub local: Bound,
    pub peer: String,
    pub pin: Vec<u8>,
    pub edge: u64,
    pub share: String,
    pub version: u64,
    pub op: String,
    pub cap: u64,
    pub generation: u64,
    pub window: tauri::WebviewWindow,
}
impl Route {
    fn guard(&self) -> Res<()> {
        use tauri::Manager;
        if !crate::egress_restriction::is_allowed() {
            return Err("UNAVAILABLE");
        }
        let state = self.window.state::<commands::Shared>();
        let s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != self.generation {
            return Err("ACCOUNT_GEN_STALE");
        }
        let view = &s.view;
        if !view["edges"].as_array().is_some_and(|edges| {
            edges.iter().any(|e| {
                e["peerDeviceId"] == self.peer
                    && e["edgeGen"] == self.edge
                    && e["pinReady"] == true
                    && e["status"] == "active"
            })
        }) {
            return Err("REVOKED");
        }
        if !view["devices"].as_array().is_some_and(|devices| {
            devices.iter().any(|d| {
                d["online"] == true
                    && d["shares"].as_array().is_some_and(|shares| {
                        shares.iter().any(|s| {
                            s["shareId"] == self.share
                                && s["ver"] == self.version
                                && s["status"] == "live"
                        })
                    })
            })
        }) {
            return Err("STALE");
        }
        Ok(())
    }
    pub async fn reserve(&self) -> Res<(String, String)> {
        self.guard()?;
        let body = json!({"intent":uuid::Uuid::new_v4().to_string(),"src":self.peer,"dst":self.local.id,"share":self.share,"ver":self.version,"op":self.op,"cap":self.cap});
        let r: Reserved = control::request(
            &self.identity,
            "transfers",
            Some(body),
            self.local.signer(),
            None,
        )
        .await?;
        if r.state != "reserved" || r.deadline == 0 || !valid(&r.transfer_id) || !valid(&r.node) {
            return Err("STALE");
        }
        Ok((r.transfer_id, r.node))
    }
}
fn valid(s: &str) -> bool {
    uuid::Uuid::parse_str(s).is_ok_and(|v| v.to_string() == s)
}
pub(super) fn ready_message(text: &str) -> Res<()> {
    let msg: Value = serde_json::from_str(text).map_err(|_| "BAD_INPUT")?;
    if msg != json!({"ready":true}) {
        return Err("NOT_READY");
    }
    Ok(())
}
pub(super) struct Pipe {
    sender: bool,
    route: Route,
    id: String,
    lease_epoch: u64,
    clock: Instant,
    lease: Lease,
    socket: Socket,
    tls: rustls::Connection,
}
impl Pipe {
    pub async fn connect(
        mut route: Route,
        id: String,
        node: Option<String>,
        sender: bool,
    ) -> Res<Self> {
        route.guard()?;
        if !valid(&id) {
            return Err("BAD_INPUT");
        }
        let clock = Instant::now();
        let role = if sender { "sender" } else { "receiver" };
        let t: Ticket = control::request(
            &route.identity,
            &format!("transfers/{id}/ticket"),
            Some(json!({"role":role})),
            route.local.signer(),
            None,
        )
        .await?;
        let endpoint = t
            .url
            .strip_prefix("wss://relay.agenteamhub.com/v1/n/")
            .ok_or("WRONG_NODE")?;
        if !valid(endpoint)
            || node.is_some_and(|n| n != endpoint)
            || t.lease_epoch == 0
            || t.lease_epoch > MAX
        {
            return Err("WRONG_NODE");
        }
        if sender {
            route.cap = t.context["max_bytes"]
                .as_u64()
                .filter(|cap| (1..=1153433600).contains(cap))
                .ok_or("BAD_INPUT")?;
        }
        {
            let state = route.window.state::<commands::Shared>();
            let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
            if s.generation != route.generation {
                return Err("ACCOUNT_GEN_STALE");
            }
            s.bindings
                .insert(id.clone(), (route.version, t.lease_epoch));
        }
        let (source, reader) = if sender {
            (&route.local.id, &route.peer)
        } else {
            (&route.peer, &route.local.id)
        };
        let ctx = json!({"u":route.identity.user_id,"e":route.local.epoch,"transfer_id":id,"lease_epoch":t.lease_epoch,"edge_gen":route.edge,"source":source,"reader":reader,"share_id":route.share,"share_version":route.version,"op":route.op,"max_bytes":route.cap});
        if t.context != ctx {
            return Err("STALE");
        }
        let ttl = t.ttl_ms.min(30000).saturating_sub(1000);
        let pending = async {
            let tcp = tokio::net::TcpStream::connect(("relay.agenteamhub.com", 443))
                .await
                .map_err(|_| "OFFLINE")?;
            let config = WebSocketConfig {
                max_frame_size: Some(65536),
                max_message_size: Some(65536),
                write_buffer_size: 0,
                max_write_buffer_size: 262144,
                ..Default::default()
            };
            let (mut ws, headers) = tokio_tungstenite::client_async_tls_with_config(
                t.url.as_str(),
                tcp,
                Some(config),
                None,
            )
            .await
            .map_err(|_| "BROKEN")?;
            if headers.headers().contains_key("sec-websocket-extensions") {
                return Err("BROKEN");
            }
            let first = json!({"ticket":t.ticket}).to_string();
            if first.len() > 4096 {
                return Err("LIMIT");
            }
            route.guard()?;
            tokio::time::timeout(Duration::from_secs(5), ws.send(Message::Text(first)))
                .await
                .map_err(|_| "TICKET_EXPIRED")?
                .map_err(|_| "BROKEN")?;
            let Some(Ok(Message::Text(text))) = ws.next().await else {
                return Err("NOT_READY");
            };
            ready_message(&text)?;
            Ok(ws)
        };
        let socket = tokio::time::timeout_at((clock + Duration::from_millis(ttl)).into(), pending)
            .await
            .map_err(|_| "LEASE_EXPIRED")??;
        let der = route.local.key.to_pkcs8_der().map_err(|_| "KEY_LOST")?;
        let key = rcgen::KeyPair::try_from(der.as_bytes()).map_err(|_| "KEY_LOST")?;
        let tls = if sender {
            rustls::Connection::Server(tls::server(&key, &route.pin)?)
        } else {
            rustls::Connection::Client(tls::client(&key, &route.pin)?)
        };
        let mut pipe = Self {
            sender,
            route,
            id,
            lease_epoch: t.lease_epoch,
            clock,
            lease: Lease::default(),
            socket,
            tls,
        };
        tokio::time::timeout_at((clock + Duration::from_millis(ttl)).into(), pipe.renew())
            .await
            .map_err(|_| "LEASE_EXPIRED")??;
        while pipe.tls.is_handshaking() {
            pipe.drain().await?;
            if pipe.tls.is_handshaking() {
                pipe.ingest().await?
            }
        }
        pipe.drain().await?;
        if pipe.tls.alpn_protocol() != Some(b"agenteam-device-link/1") {
            return Err("PROOF_INVALID");
        }
        let mut initial = vec![];
        frame(&mut initial, 1, ctx.to_string().as_bytes())?;
        pipe.tls
            .writer()
            .write_all(&initial)
            .map_err(|_| "BROKEN")?;
        pipe.drain().await?;
        let mut header = [0; 5];
        pipe.exact(&mut header).await?;
        let len = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        if header[4] != 1 || !(2..=BLOCK + 1).contains(&len) {
            return Err("BAD_INPUT");
        }
        let mut bytes = vec![0; len - 1];
        pipe.exact(&mut bytes).await?;
        validate_context(&ctx, &bytes)?;
        Ok(pipe)
    }
    fn now(&self) -> u64 {
        self.clock.elapsed().as_millis() as u64
    }
    async fn renew(&mut self) -> Res<()> {
        self.route.guard()?;
        let start = self.now();
        let r: Renewal = control::request(
            &self.route.identity,
            &format!("transfers/{}/lease", self.id),
            Some(json!({"ver":self.route.version,"lease_epoch":self.lease_epoch})),
            self.route.local.signer(),
            None,
        )
        .await?;
        if r.state != "active"
            || r.lease_epoch != self.lease_epoch
            || !self.lease.renew(
                self.lease.seq + 1,
                start,
                self.now(),
                r.ttl_ms,
                r.effective_lease_until,
                r.transfer_deadline_ms,
            )
        {
            return Err("LEASE_EXPIRED");
        }
        Ok(())
    }
    fn check(&self) -> Res<()> {
        self.route.guard()?;
        if self.sender {
            files::serving(&self.route.identity, &self.route.share, self.route.version)?;
        }
        let state = self.route.window.state::<commands::Shared>();
        if state
            .lock()
            .map_err(|_| "UNAVAILABLE")?
            .cancelled
            .contains(&self.id)
        {
            return Err("CANCELLED");
        }
        if self.now() >= self.lease.until {
            return Err("LEASE_EXPIRED");
        }
        Ok(())
    }
    async fn budget(&mut self) -> Res<Duration> {
        self.check()?;
        if self.lease.until.saturating_sub(self.now()) <= 18000 {
            tokio::time::timeout(
                Duration::from_millis(self.lease.until.saturating_sub(self.now())),
                self.renew(),
            )
            .await
            .map_err(|_| "LEASE_EXPIRED")??;
        }
        self.check()?;
        Ok(Duration::from_millis(
            self.lease.until.saturating_sub(self.now()).min(15000),
        ))
    }
    async fn drain(&mut self) -> Res<()> {
        while self.tls.wants_write() {
            let mut out = vec![];
            self.tls.write_tls(&mut out).map_err(|_| "BROKEN")?;
            for chunk in out.chunks(65536) {
                let wait = self.budget().await?;
                tokio::time::timeout(wait, self.socket.send(Message::Binary(chunk.to_vec())))
                    .await
                    .map_err(|_| "LEASE_EXPIRED")?
                    .map_err(|_| "BROKEN")?;
            }
        }
        Ok(())
    }
    async fn ingest(&mut self) -> Res<()> {
        let wait = self.budget().await?;
        let Some(Ok(Message::Binary(bytes))) = tokio::time::timeout(wait, self.socket.next())
            .await
            .map_err(|_| "LEASE_EXPIRED")?
        else {
            return Err("BROKEN");
        };
        self.check()?;
        if bytes.is_empty() {
            return Err("BROKEN");
        }
        let mut input = bytes.as_slice();
        while !input.is_empty() {
            if self.tls.read_tls(&mut input).map_err(|_| "BROKEN")? == 0 {
                return Err("BROKEN");
            }
            self.tls
                .process_new_packets()
                .map_err(|_| "PROOF_INVALID")?;
        }
        Ok(())
    }
    async fn exact(&mut self, mut dest: &mut [u8]) -> Res<()> {
        while !dest.is_empty() {
            let n = self.read_some(dest).await?;
            dest = &mut dest[n..]
        }
        Ok(())
    }
    async fn read_some(&mut self, dest: &mut [u8]) -> Res<usize> {
        loop {
            self.check()?;
            match self.tls.reader().read(dest) {
                Ok(0) => return Err("BROKEN"),
                Ok(n) => return Ok(n),
                Err(e) if e.kind() == ErrorKind::WouldBlock => self.ingest().await?,
                _ => return Err("BROKEN"),
            }
        }
    }
    pub async fn close(self) {
        let _: Res<Value> = control::request(
            &self.route.identity,
            &format!("transfers/{}/cancel", self.id),
            Some(json!({"ver":self.route.version,"lease_epoch":self.lease_epoch})),
            self.route.local.signer(),
            None,
        )
        .await;
    }
}
// Called only inside spawn_blocking. The TLS layer limits its plaintext
// buffer, and each socket write is backpressured by the relay.
impl Read for Pipe {
    fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
        if b.is_empty() {
            return Ok(0);
        }
        tauri::async_runtime::block_on(self.read_some(b)).map_err(io::Error::other)
    }
}
impl Write for Pipe {
    fn write(&mut self, b: &[u8]) -> io::Result<usize> {
        self.check().map_err(io::Error::other)?;
        let n = self.tls.writer().write(&b[..b.len().min(16384)])?;
        self.flush()?;
        Ok(n)
    }
    fn flush(&mut self) -> io::Result<()> {
        tauri::async_runtime::block_on(self.drain()).map_err(io::Error::other)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    entries: Vec<Entry>,
    next: Option<u64>,
    root_name: Option<String>,
    file_count: Option<u64>,
    total_bytes: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: String,
    parent: String,
    name: String,
    kind: String,
    size: u64,
    mime: String,
    excluded: Option<String>,
}
async fn reader(
    window: tauri::WebviewWindow,
    id: &PersistedHubIdentity,
    g: u64,
    a: &Value,
    op: &str,
    cap: u64,
) -> Res<Pipe> {
    use tauri::Manager;
    let peer = a["peer"].as_str().ok_or("BAD_INPUT")?;
    let share = a["share"].as_str().ok_or("BAD_INPUT")?;
    let version = a["ver"].as_u64().ok_or("BAD_INPUT")?;
    let session = window.state::<commands::Shared>();
    let edge = {
        let s = session.lock().map_err(|_| "UNAVAILABLE")?;
        s.view["edges"]
            .as_array()
            .and_then(|edges| {
                edges
                    .iter()
                    .find(|e| e["peerDeviceId"] == peer && e["pinReady"] == true)
            })
            .cloned()
            .ok_or("REVOKED")?
    };
    let local = trust::current(id).await?.ok_or("KEY_LOST")?;
    let generation = edge["edgeGen"].as_u64().ok_or("BAD_INPUT")?;
    let pin = trust::pair::peer_pin(
        id,
        &local,
        edge["pairingId"].as_str().ok_or("BAD_INPUT")?,
        peer,
        generation,
    )?;
    let route = Route {
        identity: id.clone(),
        local,
        peer: peer.into(),
        pin,
        edge: generation,
        share: share.into(),
        version,
        op: op.into(),
        cap,
        generation: g,
        window: window.clone(),
    };
    let (transfer, node) = route.reserve().await?;
    Pipe::connect(route, transfer, Some(node), false).await
}
pub(super) async fn list(
    window: tauri::WebviewWindow,
    id: &PersistedHubIdentity,
    g: u64,
    a: &Value,
) -> Res<Value> {
    let mut pipe = reader(window.clone(), id, g, a, "list", 2 << 20).await?;
    let mut req = json!({"op":"list","entry_id":a["entry"]});
    if let Some(c) = a.get("cursor") {
        req["cursor"] = c.clone()
    }
    let (pipe, result) = tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            frame(&mut pipe, 2, req.to_string().as_bytes())?;
            let data = read_frame(&mut pipe, 3)?;
            let page: Page = serde_json::from_slice(&data).map_err(|_| "BAD_INPUT")?;
            if page.entries.len() > 128
                || page.next.is_some_and(|n| n > MAX)
                || page.root_name.as_ref().is_some_and(|s| s.len() > 1024)
                || page.file_count.is_some_and(|n| n > 100000)
                || page.total_bytes.is_some_and(|n| n > MAX)
            {
                return Err("LIMIT");
            }
            let mut items = vec![];
            let mut names = std::collections::HashSet::new();
            for e in page.entries {
                if !valid(&e.id)
                    || e.parent != req["entry_id"]
                    || e.name.is_empty()
                    || e.name.len() > 1024
                    || e.name.contains(['/', char::from(92), ':'])
                    || e.name.chars().any(char::is_control)
                    || matches!(e.name.as_str(), "." | "..")
                    || !names.insert(e.name.to_lowercase())
                    || e.size > MAX
                    || e.mime.len() > 128
                    || !matches!(e.kind.as_str(), "file" | "dir" | "directory")
                {
                    return Err("BAD_INPUT");
                }
                let mut item = json!({"id":e.id,"name":e.name,"size":e.size,"kind":e.kind});
                if let Some(reason) = e.excluded {
                    item["excluded"] = json!(reason)
                }
                items.push(item)
            }
            pipe.check()?;
            Ok(json!({"kind":"tree","items":items,"next":page.next}))
        })();
        (pipe, result)
    })
    .await
    .map_err(|_| "BROKEN")?;
    pipe.close().await;
    let tree = result?;
    use tauri::Manager;
    let state = window.state::<commands::Shared>();
    let mut session = state.lock().map_err(|_| "UNAVAILABLE")?;
    if session.generation != g {
        return Err("ACCOUNT_GEN_STALE");
    }
    session.tree.insert(a, &tree)?;
    Ok(tree)
}

use std::collections::HashMap;
use tauri::{Emitter, Manager};
#[derive(Clone)]
struct Node {
    entry: String,
    size: u64,
    version: u64,
    file: bool,
}
#[derive(Default)]
pub(super) struct Tree(HashMap<(String, String, String), Node>);
impl Tree {
    fn insert(&mut self, a: &Value, tree: &Value) -> Res<()> {
        let peer = a["peer"].as_str().ok_or("BAD_INPUT")?;
        let share = a["share"].as_str().ok_or("BAD_INPUT")?;
        let version = a["ver"].as_u64().ok_or("BAD_INPUT")?;
        let parent = a["entry"].as_str().ok_or("BAD_INPUT")?;
        let prefix = if parent == "00000000-0000-0000-0000-000000000000" {
            String::new()
        } else {
            let (k, _) = self
                .0
                .iter()
                .find(|((p, s, _), n)| {
                    p == peer && s == share && n.version == version && n.entry == parent && !n.file
                })
                .ok_or("STALE")?;
            format!("{}/", k.2)
        };
        let mut pending = vec![];
        for entry in tree["items"].as_array().ok_or("BAD_INPUT")? {
            if entry.get("excluded").is_some() {
                continue;
            }
            let path = format!("{}{}", prefix, entry["name"].as_str().ok_or("BAD_INPUT")?);
            if path.len() > 32768 || self.0.len() + pending.len() >= 100000 {
                return Err("LIMIT");
            }
            let key = (peer.to_string(), share.to_string(), path);
            let node = Node {
                entry: entry["id"].as_str().ok_or("BAD_INPUT")?.into(),
                size: entry["size"].as_u64().ok_or("BAD_INPUT")?,
                version,
                file: entry["kind"] == "file",
            };
            if self
                .0
                .get(&key)
                .is_some_and(|old| old.version == version && old.entry != node.entry)
            {
                self.0.clear();
                return Err("STALE");
            }
            pending.push((key, node));
        }
        self.0.extend(pending);
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Header {
    id: String,
    size: u64,
    mime: String,
    sha256: String,
}
pub(super) struct Open {
    pub meta: Value,
    deadline: u64,
    task: tauri::async_runtime::JoinHandle<()>,
}
impl Drop for Open {
    fn drop(&mut self) {
        self.task.abort()
    }
}
pub(super) fn text_mime(name: &str) -> Res<&'static str> {
    match name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("txt" | "rs" | "py" | "js" | "ts" | "c" | "cpp" | "h" | "go" | "java" | "css") => {
            Ok("text/plain")
        }
        Some("md") => Ok("text/markdown"),
        Some("json") => Ok("application/json"),
        Some("yaml" | "yml") => Ok("application/yaml"),
        _ => Err("UNSUPPORTED"),
    }
}
pub(super) fn image_mime(name: &str) -> Res<&'static str> {
    match name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => Ok("image/png"),
        Some("jpg" | "jpeg") => Ok("image/jpeg"),
        Some("webp") => Ok("image/webp"),
        _ => Err("UNSUPPORTED"),
    }
}
fn expiry(ttl: u64) -> u64 {
    chrono::Utc::now().timestamp_millis() as u64 + ttl
}
pub(super) async fn preview_action(
    window: tauri::WebviewWindow,
    identity: &PersistedHubIdentity,
    g: u64,
    a: &Value,
) -> Res<Value> {
    let state = window.state::<commands::Shared>();
    let (peer, share, path, node) = {
        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != g {
            return Err("ACCOUNT_GEN_STALE");
        }
        if let Some(id) = a["previewId"].as_str() {
            if a["op"] == "preview_close" {
                s.open.remove(id);
                if s.image.as_ref().is_some_and(|i| i.preview == id) {
                    s.image = None
                }
                return Ok(Value::Null);
            }
            let open = s.open.get(id).ok_or("NOT_FOUND")?;
            if open.deadline <= s.now() {
                return Err("LEASE_EXPIRED");
            }
            return Ok(
                json!({"kind":"renewed","previewId":id,"leaseExpiresAtMs":open.meta["leaseExpiresAtMs"]}),
            );
        }
        let key = (
            a["deviceId"].as_str().ok_or("BAD_INPUT")?.to_string(),
            a["shareId"].as_str().ok_or("BAD_INPUT")?.to_string(),
            a["relPath"].as_str().ok_or("BAD_INPUT")?.to_string(),
        );
        let n = s
            .tree
            .0
            .get(&key)
            .filter(|n| n.file)
            .cloned()
            .ok_or("STALE")?;
        (key.0, key.1, key.2, n)
    };
    let image = a["op"] == "preview_open_image";
    let mime = if image {
        image_mime(&path)?
    } else {
        text_mime(&path)?
    };
    if node.size > if image { 8 << 20 } else { 1 << 20 } {
        return Err("PREVIEW_LIMIT");
    }
    let query = json!({"peer":peer,"share":share,"ver":node.version});
    let mut pipe = reader(window.clone(), identity, g, &query, "preview", 10 << 20).await?;
    let name = path.clone();
    let (mut pipe, pixels, text) = tauri::async_runtime::spawn_blocking(move || -> Res<_> {
        frame(
            &mut pipe,
            2,
            json!({"op":"preview","entry_id":node.entry})
                .to_string()
                .as_bytes(),
        )?;
        let head: Header =
            serde_json::from_slice(&read_frame(&mut pipe, 4)?).map_err(|_| "BROKEN")?;
        if head.id != node.entry || head.size != node.size || head.mime != mime {
            return Err("UNSUPPORTED");
        }
        let mut bytes = Zeroizing::new(Vec::with_capacity(head.size as usize));
        receive_file(&mut pipe, &mut *bytes, head.size, &head.sha256)?;
        if image {
            let pixels = preview::decode(&name, &bytes)?;
            Ok((pipe, Some(pixels), Value::Null))
        } else {
            let text = std::str::from_utf8(&bytes).map_err(|_| "UNSUPPORTED")?;
            let lower = text.to_ascii_lowercase();
            if text.contains(char::from(0))
                || ["<html", "<svg", "<script", "<!doctype", "%pdf-"]
                    .iter()
                    .any(|p| lower.contains(p))
            {
                return Err("UNSUPPORTED");
            }
            Ok((pipe, None, json!(text)))
        }
    })
    .await
    .map_err(|_| "BROKEN")??;
    pipe.check()?;
    let preview = uuid::Uuid::new_v4().to_string();
    let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
    if s.generation != g
        || !s
            .tree
            .0
            .contains_key(&(peer.clone(), share.clone(), path.clone()))
    {
        return Err("STALE");
    }
    let ttl = pipe.lease.until.saturating_sub(pipe.now());
    if ttl == 0 {
        return Err("LEASE_EXPIRED");
    }
    let deadline = s.now() + ttl;
    let mut meta = json!({"previewId":preview,"deviceId":peer,"transferId":pipe.id,"shareId":share,"shareVer":node.version,"relPath":path,"kind":if image{"image"}else{"text"},"leaseExpiresAtMs":expiry(ttl)});
    let payload = if let Some((width, height, mut bytes)) = pixels {
        if s.image.is_some() {
            return Err("BUSY");
        }
        let token = Zeroizing::new(trust::nonce()?);
        s.image = Some(Image::new(
            g,
            &preview,
            &pipe.id,
            node.version,
            deadline,
            std::mem::take(&mut *bytes),
            &token,
        ));
        json!({"width":width,"height":height,"oneTimeClaimToken":token.as_str()})
    } else {
        text
    };
    let instance = preview.clone();
    let handle = window.clone();
    let task = tauri::async_runtime::spawn(async move {
        loop {
            let left = pipe.lease.until.saturating_sub(pipe.now());
            let delay = left.min(10000);
            let ok = tokio::select! {
            _=tokio::time::sleep(Duration::from_millis(delay))=>false,
            _=pipe.socket.next()=>true
            };
            if ok || pipe.check().is_err() {
                break;
            }
            let time = Duration::from_millis(pipe.lease.until.saturating_sub(pipe.now()));
            if !matches!(tokio::time::timeout(time, pipe.renew()).await, Ok(Ok(()))) {
                break;
            }
            let state = handle.state::<commands::Shared>();
            let Ok(mut s) = state.lock() else { return };
            if s.generation != g {
                return;
            }
            let now = s.now();
            let Some(open) = s.open.get_mut(&instance) else {
                return;
            };
            if open.deadline <= now {
                break;
            }
            let ttl = pipe.lease.until.saturating_sub(pipe.now());
            open.deadline = now + ttl;
            open.meta["leaseExpiresAtMs"] = json!(expiry(ttl));
            if let Some(img) = s.image.as_mut().filter(|img| img.preview == instance) {
                img.end = now + ttl;
            }
        }
        let event = {
            let state = handle.state::<commands::Shared>();
            let Ok(mut s) = state.lock() else { return };
            if s.generation != g {
                return;
            }
            s.open.remove(&instance);
            if s.image.as_ref().is_some_and(|i| i.preview == instance) {
                s.image = None
            }
            s.result(Value::Null, "LEASE_EXPIRED")
        };
        let _ = handle.emit_to("main", "device-link://change", event);
    });
    s.open.insert(
        preview,
        Open {
            meta: meta.clone(),
            deadline,
            task,
        },
    );
    meta["payload"] = payload;
    Ok(json!({"kind":"opened","value":meta}))
}

pub(super) async fn fetch(
    w: tauri::WebviewWindow,
    id: &PersistedHubIdentity,
    g: u64,
    a: &Value,
) -> Res<Value> {
    let peer = a["peer"].as_str().ok_or("BAD_INPUT")?;
    let share = a["share"].as_str().ok_or("BAD_INPUT")?;
    let (name, node) = {
        let state = w.state::<commands::Shared>();
        let s = state.lock().map_err(|_| "UNAVAILABLE")?;
        let (k, n) = s
            .tree
            .0
            .iter()
            .find(|((p, sh, _), n)| {
                p == peer && sh == share && n.file && n.entry == a["entry"] && n.version == a["ver"]
            })
            .ok_or("STALE")?;
        (
            k.2.rsplit('/').next().ok_or("BAD_INPUT")?.to_owned(),
            n.clone(),
        )
    };
    if node.size > 1 << 30 {
        return Err("LIMIT");
    }
    let root = files::area(id)?.join("inbox");
    let mut pipe = reader(
        w,
        id,
        g,
        a,
        "fetch",
        (node.size * 105).div_ceil(100) + (2 << 20),
    )
    .await?;
    let transfer = pipe.id.clone();
    let (pipe, outcome) = tauri::async_runtime::spawn_blocking(move || {
        let result = (|| {
            frame(
                &mut pipe,
                2,
                json!({"op":"fetch","entry_id":node.entry})
                    .to_string()
                    .as_bytes(),
            )?;
            let h: Header =
                serde_json::from_slice(&read_frame(&mut pipe, 4)?).map_err(|_| "BROKEN")?;
            if h.id != node.entry || h.size != node.size {
                return Err("STALE");
            }
            let item = files::Item {
                id: uuid::Uuid::new_v4().to_string(),
                name,
                size: h.size,
                digest: h.sha256,
            };
            let guard = &pipe.route;
            let window = guard.window.clone();

            files::receive(&root, &transfer, &item, &mut pipe, |guard| {
                let state = window.state::<commands::Shared>();
                let s = state.lock().map_err(|_| "UNAVAILABLE")?;
                if s.generation != g || s.cancelled.contains(&transfer) {
                    return Err("CANCELLED");
                }
                drop(s);
                guard.check()?;
                Ok(())
            })?;
            Ok(json!({"kind":"job","id":transfer,"done":h.size,"total":h.size}))
        })();
        (pipe, result)
    })
    .await
    .map_err(|_| "IO")?;
    pipe.close().await;
    outcome
}
pub(super) async fn cancel(
    w: &tauri::WebviewWindow,
    id: &PersistedHubIdentity,
    g: u64,
    transfer: &str,
) -> Res<()> {
    let (version, lease) = {
        let state = w.state::<commands::Shared>();
        let mut s = state.lock().map_err(|_| "UNAVAILABLE")?;
        if s.generation != g {
            return Err("ACCOUNT_GEN_STALE");
        }
        let binding = s.bindings.get(transfer).copied().ok_or("NOT_FOUND")?;
        s.cancelled.insert(transfer.into());
        binding
    };
    let b = trust::current(id).await?.ok_or("KEY_LOST")?;
    let _: Value = control::request(
        id,
        &format!("transfers/{transfer}/cancel"),
        Some(json!({"ver":version,"lease_epoch":lease})),
        b.signer(),
        None,
    )
    .await?;
    Ok(())
}
pub(super) async fn serve(
    window: tauri::WebviewWindow,
    id: PersistedHubIdentity,
    g: u64,
    row: Value,
) -> Res<()> {
    let local = trust::current(&id).await?.ok_or("KEY_LOST")?;
    let peer = row["dst"].as_str().ok_or("BAD_INPUT")?;
    let transfer = row["id"].as_str().ok_or("BAD_INPUT")?;
    let share = row["share_id"].as_str().ok_or("BAD_INPUT")?;
    let version = row["share_ver"].as_u64().ok_or("BAD_INPUT")?;
    let op = row["op"].as_str().ok_or("BAD_INPUT")?;
    if !matches!(op, "list" | "preview" | "fetch")
        || row["src"] != local.id
        || row["state"] != "reserved"
    {
        return Err("STALE");
    }
    let edge = row["edge_gen"].as_u64().ok_or("BAD_INPUT")?;
    let pair = {
        let state = window.state::<commands::Shared>();
        let s = state.lock().map_err(|_| "UNAVAILABLE")?;
        s.view["edges"]
            .as_array()
            .and_then(|edges| {
                edges.iter().find(|e| {
                    e["peerDeviceId"] == peer && e["edgeGen"] == edge && e["pinReady"] == true
                })
            })
            .and_then(|e| e["pairingId"].as_str())
            .ok_or("REVOKED")?
            .to_owned()
    };
    let pin = trust::pair::peer_pin(&id, &local, &pair, peer, edge)?;
    files::serving(&id, share, version)?;
    let route = Route {
        identity: id.clone(),
        local,
        peer: peer.into(),
        pin,
        edge,
        share: share.into(),
        version,
        op: op.into(),
        cap: 0,
        generation: g,
        window,
    };
    let mut pipe = Pipe::connect(route, transfer.into(), None, true).await?;
    let share = share.to_owned();
    let op = op.to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        files::respond(&id, &share, version, &op, &mut pipe)?;
        if op == "preview" {
            tauri::async_runtime::block_on(async {
                loop {
                    let wait = pipe.budget().await?.min(Duration::from_secs(10));
                    if tokio::time::timeout(wait, pipe.socket.next()).await.is_ok() {
                        break;
                    }
                }
                Ok::<(), &'static str>(())
            })?;
        }
        Ok(())
    })
    .await
    .map_err(|_| "BROKEN")?
}

#[cfg(test)]
pub(super) fn sample_preview(s: &mut commands::Session) -> Value {
    let id = "00000000-0000-4000-8000-000000000006";
    let meta = json!({"previewId":id,"deviceId":"00000000-0000-4000-8000-000000000002","transferId":"00000000-0000-4000-8000-000000000005","shareId":"00000000-0000-4000-8000-000000000004","shareVer":1,"relPath":"example.txt","kind":"text","leaseExpiresAtMs":4102444800000u64});
    s.open.insert(
        id.into(),
        Open {
            meta: meta.clone(),
            deadline: u64::MAX,
            task: tauri::async_runtime::spawn(std::future::pending()),
        },
    );
    meta
}
