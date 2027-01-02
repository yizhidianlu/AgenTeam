use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    path::Path,
};
use zeroize::Zeroizing;
type Res<T> = Result<T, &'static str>;
mod tls;
#[cfg(test)]
use tls::tls_pair;
#[cfg(test)]
mod tests;

fn sas(t: &Value) -> Res<String> {
    let fields = t.as_array().ok_or("BAD_INPUT")?;
    if fields.len() != 15
        || fields[0] != "DL1"
        || fields.iter().enumerate().any(|(i, v)| {
            if i == 6 {
                v.as_u64().is_none_or(|n| n == 0 || n > MAX)
            } else {
                !v.is_string()
            }
        })
    {
        return Err("BAD_INPUT");
    }
    // JCS arrays of strings and safe positive integers have no object keys or floats.
    let data = serde_json::to_vec(&json!(["sas", t])).map_err(|_| "BAD_INPUT")?;
    Ok(format!("{:x}", Sha256::digest(data))[..32].into())
}
#[cfg(test)]
fn sas_grid(hex: &str) -> Res<(Vec<String>, Vec<u8>)> {
    if hex.len() != 32
        || !hex
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
    {
        return Err("BAD_INPUT");
    }
    let bytes = (0..32)
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).map_err(|_| "BAD_INPUT"))
        .collect::<Res<Vec<_>>>()?;
    Ok((
        bytes.iter().map(|x| format!("{x:08b}")).collect(),
        (0..9)
            .map(|k| 85 * ((bytes[k >> 2] >> (6 - 2 * (k % 4))) & 3))
            .collect(),
    ))
}
fn reconcile(p: &Value, r: &Value, previous: Option<&Value>) -> &'static str {
    let Some(old) = p["expected_ver"].as_u64().filter(|n| *n < MAX) else {
        return "block";
    };
    if p["share_ver"] != old + 1
        || !p["publish_op_id"].is_string()
        || !p["manifest_sha256"].is_string()
    {
        return "block";
    }
    if old == 0 && r == &json!({"status":404,"code":"NOT_FOUND"}) {
        return "retry";
    }
    if r["live"] != true {
        return "block";
    }
    if old > 0 && r["ver"] == old && previous == Some(r) {
        return "retry";
    }
    if r["cause"] == "publish"
        && r["ver"] == old + 1
        && r["last_publish_ver"] == old + 1
        && r["publish_op_id"] == p["publish_op_id"]
        && r["manifest_sha256"] == p["manifest_sha256"]
    {
        "switch"
    } else {
        "block"
    }
}
#[derive(Default)]
struct Recovery {
    due: Option<u64>,
    requests: std::collections::VecDeque<u64>,
    retry_after: u64,
}
impl Recovery {
    fn invalidate(&mut self, now: u64) {
        self.due.get_or_insert(now.saturating_add(500));
    }
    fn page(&mut self, now: u64) -> bool {
        if self.due.is_none_or(|d| now < d) || now < self.retry_after {
            return false;
        }
        while self
            .requests
            .front()
            .is_some_and(|t| now.saturating_sub(*t) >= 60000)
        {
            self.requests.pop_front();
        }
        if self.requests.len() >= 15 {
            return false;
        }
        self.requests.push_back(now);
        true
    }
}
#[derive(Default)]
struct Lease {
    until: u64,
    seq: u64,
    effective: u64,
    end: u64,
}
impl Lease {
    fn renew(&mut self, seq: u64, sent: u64, now: u64, ttl: u64, effective: u64, end: u64) -> bool {
        if seq <= self.seq
            || now < sent
            || effective < self.effective
            || effective > end
            || ttl > effective
            || self.seq > 0 && (self.end != end || now >= self.until)
        {
            return false;
        }
        let until = sent.saturating_add(ttl.min(30000).saturating_sub(1000));
        if until <= now || until < self.until {
            return false;
        }
        *self = Self {
            until,
            seq,
            effective,
            end,
        };
        true
    }
}
#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImageChunk {
    preview_id: String,
    index: usize,
    rgba: Vec<u8>,
    last: bool,
}
struct Image {
    generation: u64,
    preview: String,
    transfer: String,
    ver: u64,
    end: u64,
    bytes: Zeroizing<Vec<u8>>,
    digest: Option<[u8; 32]>,
    offset: usize,
    claimed: bool,
}
impl Image {
    fn new(
        generation: u64,
        p: &str,
        t: &str,
        ver: u64,
        end: u64,
        bytes: Vec<u8>,
        token: &str,
    ) -> Self {
        Self {
            generation,
            preview: p.into(),
            transfer: t.into(),
            ver,
            end,
            bytes: Zeroizing::new(bytes),
            digest: Some(Sha256::digest(token).into()),
            offset: 0,
            claimed: false,
        }
    }
    fn claim(&mut self, g: u64, p: &str, label: &str, token: &str, now: u64) -> Res<()> {
        if g != self.generation {
            return Err("ACCOUNT_GEN_STALE");
        }
        if label != "main" || p != self.preview {
            return Err("NOT_FOUND");
        }
        if now >= self.end {
            self.bytes = Zeroizing::default();
            self.digest = None;
            return Err("LEASE_EXPIRED");
        }
        if self.digest != Some(Sha256::digest(token).into()) {
            return Err("NOT_FOUND");
        }
        self.digest = None;
        self.claimed = true;
        Ok(())
    }
    fn next(&mut self, g: u64, t: &str, v: u64, now: u64) -> Res<Option<ImageChunk>> {
        let error = if g != self.generation {
            Some("ACCOUNT_GEN_STALE")
        } else if t != self.transfer || v != self.ver || !self.claimed {
            Some("NOT_FOUND")
        } else if now >= self.end {
            Some("LEASE_EXPIRED")
        } else {
            None
        };
        if let Some(e) = error {
            self.bytes = Zeroizing::default();
            self.digest = None;
            self.claimed = false;
            return Err(e);
        }
        if self.offset >= self.bytes.len() {
            return Ok(None);
        }
        let start = self.offset;
        self.offset = (start + 65536).min(self.bytes.len());
        let last = self.offset == self.bytes.len();
        let chunk = ImageChunk {
            preview_id: self.preview.clone(),
            index: start / 65536,
            rgba: self.bytes[start..self.offset].to_vec(),
            last,
        };
        if last {
            self.bytes = Zeroizing::default();
        }
        Ok(Some(chunk))
    }
}
const MAX: u64 = 9007199254740991;
const BLOCK: usize = 262144;
fn frame(mut out: impl Write, kind: u8, body: &[u8]) -> Res<()> {
    if body.len() > BLOCK + if kind == 5 { 36 } else { 0 } {
        return Err("LIMIT");
    }
    out.write_all(&((body.len() + 1) as u32).to_be_bytes())
        .and_then(|_| out.write_all(&[kind]))
        .and_then(|_| out.write_all(body))
        .map_err(|_| "BROKEN")
}
fn read_frame(mut src: impl Read, kind: u8) -> Res<Vec<u8>> {
    let mut header = [0; 5];
    src.read_exact(&mut header).map_err(|_| "BROKEN")?;
    let len = u32::from_be_bytes(header[..4].try_into().map_err(|_| "BROKEN")?) as usize;
    if header[4] != kind || len == 0 || len > BLOCK + if kind == 5 { 37 } else { 1 } {
        return Err("BROKEN");
    }
    let mut data = vec![0; len - 1];
    src.read_exact(&mut data).map_err(|_| "BROKEN")?;
    Ok(data)
}
fn send_file(mut src: impl Read, mut dst: impl Write, size: u64, sha: &str) -> Res<()> {
    if size > 1 << 30 {
        return Err("LIMIT");
    }
    let mut h = Sha256::new();
    let count = size.div_ceil(BLOCK as u64) as u32;
    for index in 0..count {
        let n = (size as usize - index as usize * BLOCK).min(BLOCK);
        let mut chunk = vec![0; 36 + n];
        src.read_exact(&mut chunk[36..]).map_err(|_| "IO")?;
        h.update(&chunk[36..]);
        let hash = Sha256::digest(&chunk[36..]);
        chunk[..4].copy_from_slice(&index.to_be_bytes());
        chunk[4..36].copy_from_slice(&hash);
        frame(&mut dst, 5, &chunk)?;
    }
    if src.read(&mut [0]).map_err(|_| "IO")? != 0 || format!("{:x}", h.finalize()) != sha {
        return Err("HASH");
    }
    frame(
        dst,
        6,
        json!({"count":count,"sha256":sha}).to_string().as_bytes(),
    )
}
fn receive_file(mut src: impl Read, mut dst: impl Write, size: u64, sha: &str) -> Res<()> {
    if size > 1 << 30 {
        return Err("LIMIT");
    }
    let mut h = Sha256::new();
    let count = size.div_ceil(BLOCK as u64) as u32;
    for index in 0..count {
        let n = (size as usize - index as usize * BLOCK).min(BLOCK);
        let chunk = read_frame(&mut src, 5)?;
        if chunk.len() != n + 36
            || chunk[..4] != index.to_be_bytes()
            || chunk[4..36] != Sha256::digest(&chunk[36..])[..]
        {
            return Err("HASH");
        }
        dst.write_all(&chunk[36..]).map_err(|_| "IO")?;
        h.update(&chunk[36..]);
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct End {
        count: u32,
        sha256: String,
    }
    let end: End = serde_json::from_slice(&read_frame(src, 6)?).map_err(|_| "BROKEN")?;
    if end.count != count || end.sha256 != sha || format!("{:x}", h.finalize()) != sha {
        return Err("HASH");
    }
    Ok(())
}
fn validate_context(local: &Value, peer: &[u8]) -> Res<()> {
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct Context {
        u: String,
        e: u64,
        transfer_id: String,
        lease_epoch: u64,
        edge_gen: u64,
        source: String,
        reader: String,
        share_id: String,
        share_version: u64,
        op: String,
        max_bytes: u64,
    }
    let context: Context = serde_json::from_slice(peer).map_err(|_| "BAD_INPUT")?;
    if json!(context) != *local {
        return Err("STALE");
    }
    Ok(())
}
mod snapshot;
#[cfg(test)]
fn source_digest(root: &Path, rel: &Path) -> Res<String> {
    snapshot::CheckedRoot::open(root)?.copy_checked(rel, std::io::sink(), || Ok(()))
}
#[cfg(windows)]
fn mark_download(path: &Path) -> Res<()> {
    let mut name = path.as_os_str().to_owned();
    name.push(":Zone.Identifier");
    let zone = b"[ZoneTransfer]\r\nZoneId=3\r\n";
    let mut f = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&name)
        .map_err(|_| "MOTW_FAILED")?;
    f.write_all(zone)
        .and_then(|_| f.sync_all())
        .map_err(|_| "MOTW_FAILED")?;
    drop(f);
    if std::fs::read(name).map_err(|_| "MOTW_FAILED")? != zone {
        return Err("MOTW_FAILED");
    }
    Ok(())
}
mod ipc;
use ipc::parse_call;
pub(crate) mod commands;
mod control;
mod files;
mod preview;
mod relay;
mod stream;
mod trust;
