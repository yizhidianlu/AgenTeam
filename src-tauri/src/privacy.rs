//! The readable projection is also the only model-facing representation.
use regex::Regex;
use ring::{aead, hmac, rand::{SecureRandom, SystemRandom}};
use std::{collections::HashMap, sync::{LazyLock, Mutex}};
use zeroize::Zeroizing;

fn valid_number(s: &str) -> bool {
    let d: Vec<_> = s.bytes().filter(|b| !matches!(b, b' '|b'-')).collect();
    if d.len() == 18 && d[..17].iter().all(u8::is_ascii_digit) {
        let weights = [7,9,10,5,8,4,2,1,6,3,7,9,10,5,8,4,2];
        let sum: usize = d.iter().zip(weights).map(|(&b,w)| (b-b'0') as usize*w).sum();
        if b"10X98765432"[sum%11] == d[17].to_ascii_uppercase() { return true; }
    }
    if !(13..=19).contains(&d.len()) || !d.iter().all(u8::is_ascii_digit) { return false; }
    d.iter().rev().enumerate().map(|(i,&b)| {
        let n = (b-b'0') as usize * (1+i%2);
        if n>9 { n-9 } else { n }
    }).sum::<usize>() % 10 == 0
}

static HARD: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"(?is)-----BEGIN [^-\n]*PRIVATE KEY-----.*?(?:-----END [^-\n]*PRIVATE KEY-----|\z)|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[\w.-]{6,}|bearer\s+[^\s"',;]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:password|passwd|pwd|密码|api[_-]?key|access[_-]?token|secret)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)"#
).unwrap());
static NUMBERS: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)[0-9]{17}x|[0-9]{13,19}|(?:[0-9]{4}[ -]){3}[0-9]{1,7}"
).unwrap());

static CREDENTIAL_HITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static VERIFIED_NUMBER_HITS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
pub(crate) fn vault_status() -> (bool, bool, u64) {
    use std::sync::atomic::Ordering;
    let protected = read_device_secret()
        .map(|secret| secret.is_some_and(|bytes| Zeroizing::new(bytes).len() != 32))
        .unwrap_or(true);
    let locked = protected && SESSION.lock().map_or(true,|g| g.is_none());
    (protected, locked, CREDENTIAL_HITS.load(Ordering::Relaxed).saturating_add(VERIFIED_NUMBER_HITS.load(Ordering::Relaxed)))
}

// Bare alphabetic words are never keys without a declaration. Require a
// high-diversity value and mixed character classes for whitespace syntax.
static DECLARED: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r#"(?i)(?:\b(?:secret|token|password|passwd|api[_-]?key|access[_-]?token)\b|密码|密钥|凭据)(?:\s+(?:(?:is|was)\s+)?|\s*(?:为|是|[:：=])\s*)("[^"\r\n]{16,}"|'[^'\r\n]{16,}'|[^\s,;，；。]{16,})"#
).unwrap());

fn declared_key(token: &str) -> bool {
    // Score the original key prefix too: punctuation or a low-diversity tail
    // must not downgrade a detected key. Always redact the entire match.
    let value = token.trim_matches(['"', '\'']);
    let prefix = value.split(|c: char| !c.is_ascii_alphanumeric()
        && !matches!(c, '_' | '+' | '/' | '-')).next().unwrap_or_default();
    high_diversity(value) || (prefix != value && high_diversity(prefix))
}

fn high_diversity(value: &str) -> bool {
    if value.len() < 16 { return false; }
    let upper = value.bytes().filter(u8::is_ascii_uppercase).count();
    let lower = value.bytes().filter(u8::is_ascii_lowercase).count();
    let mixed = (upper > 0 && lower > 0)
        || (upper + lower > 0 && value.bytes().any(|b| b.is_ascii_digit()));
    if !mixed { return false; }
    let mut counts = [0u32; 256];
    for b in value.bytes() { counts[b as usize] += 1; }
    let len = value.len() as f64;
    counts.iter().filter(|&&n| n > 0).count() as f64 / len >= 0.70 && entropy(&counts, len) >= 3.5
}

pub(crate) fn hard(input: &str) -> String {
    use std::sync::atomic::Ordering;

    let explicit = HARD.replace_all(input, |_: &regex::Captures<'_>| {
        CREDENTIAL_HITS.fetch_add(1,Ordering::Relaxed);
        "[凭据]"
    });
    let clean = DECLARED.replace_all(&explicit, |c: &regex::Captures<'_>| {
        if declared_key(&c[1]) {
            CREDENTIAL_HITS.fetch_add(1, Ordering::Relaxed);
            "[凭据]".to_owned()
        } else { c[0].to_owned() }
    });
    NUMBERS.replace_all(&clean, |c: &regex::Captures<'_>| {
        if valid_number(&c[0]) {
            VERIFIED_NUMBER_HITS.fetch_add(1,Ordering::Relaxed);
            "[证件或卡号]".to_owned()
        } else { c[0].to_owned() }
    }).into_owned()
}

static FIELDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(
    r"(?i)(?P<email>[\w.+-]+@[\w.-]+\.[a-z]{2,})|(?P<phone>(?:\+?86[ -]?)?1[3-9][0-9]{9})|(?P<address>(?:地址|address)\s*[:：=]\s*[^\n,，;]+)|(?:姓名\s*[:：=]|\bname\s*[:：])\s*[^\n,，;]+"
).unwrap());

fn mask(clean: &str) -> (String, HashMap<String,String>) {
    let mut map = HashMap::new();
    let mut counts = HashMap::new();
    let text = FIELDS.replace_all(clean, |c: &regex::Captures<'_>| {
        let label = if c.name("phone").is_some() { "手机号" }
            else if c.name("email").is_some() { "邮箱" }
            else if c.name("address").is_some() { "地址" } else { "姓名" };
        map.entry(c[0].to_owned()).or_insert_with(|| {
            let n = counts.entry(label).or_insert(0);
            *n += 1;
            format!("[{label}#{n}]")
        }).clone()
    });
    (text.into_owned(),map)
}
pub(crate) fn unescape_wrapper_entities(text: &str) -> String {
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

pub(crate) fn sanitize_matter_text(text: &str) -> String {
    let decoded = unescape_wrapper_entities(text);
    let text = decoded.as_str();
    // Strip whole injected blocks before redaction. An unfinished block consumes the tail.
    let lower = text.to_ascii_lowercase();
    let mut visible = String::new();
    let mut depth = 0usize;
    let mut pos = 0;
    while let Some(offset) = lower[pos..].find('<') {
        let start = pos + offset;
        if depth == 0 {
            visible.push_str(&text[pos..start]);
        }
        let rest = &lower[start + 1..];
        let closing = rest.starts_with('/');
        let name = rest
            .trim_start_matches('/')
            .split([' ', '>', '/', '\n', '\t', '\r'])
            .next()
            .unwrap_or_default();
        if matches!(
            name,
            "system-reminder"
                | "channel_context"
                | "agenteam-session-event"
                | "quoted_message"
                | "network_resume"
                | "task-notification"
                | "heartbeat"
                | "user-request"
        ) {
            let Some(end) = rest.find('>') else {
                pos = text.len();
                break;
            };
            if name != "user-request" {
                if closing {
                    depth = depth.saturating_sub(1);
                } else if !rest[..end].ends_with('/') {
                    depth += 1;
                }
            }
            visible.push('\n');
            pos = start + end + 2;
        } else {
            if depth == 0 {
                visible.push('<');
            }
            pos = start + 1;
        }
    }
    if depth == 0 {
        visible.push_str(&text[pos..]);
    }

    static TAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)</?(?:system-rem|channel_con|agenteam-ses|quoted_mess|network_res|task-notif)[^>]*$"
    ).unwrap()
    });
    project_parts(&TAIL.replace(&visible, " "), true)
}

static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-zA-Z0-9_-]{12,}").unwrap());
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)https?://[^\s"'<>，。；]+"#).unwrap());
static KEY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)(?:^|[-_])(?:token|key|secret|sig|signature|code|auth|password|access_token|apikey|credential|authorization)$"
).unwrap()
});

fn entropy(counts: &[u32], len: f64) -> f64 {
    counts
        .iter()
        .filter(|&&n| n > 0)
        .map(|&n| {
            let p = n as f64 / len;
            -p * p.log2()
        })
        .sum::<f64>()
}

fn bare_key(word: &str) -> bool {
    let mut counts = [0u32; 128];
    let mut last = None;
    let mut changes = 0;
    for b in word.bytes().filter(u8::is_ascii_alphanumeric) {
        counts[b as usize] += 1;
        let digit = b.is_ascii_digit();
        changes += usize::from(last.is_some_and(|prev| prev != digit));
        last = Some(digit);
    }
    if changes == 0 {
        return false;
    }
    let len = counts.iter().sum::<u32>() as f64;
    let entropy = entropy(&counts, len);
    (word.bytes().all(|b| b.is_ascii_hexdigit()) && entropy >= 2.5)
        || (changes >= 4 && entropy >= 3.0 && changes as f64 / len >= 0.2)
}

fn scrub_keys(text: &str) -> String {
    WORD.replace_all(&hard(text), |c: &regex::Captures<'_>| {
        if bare_key(&c[0]) {
            " ".to_owned()
        } else {
            c[0].to_owned()
        }
    })
    .into_owned()
}

pub(crate) fn locator(value: &str) -> String {
    if URL.find(value).is_none_or(|m| m.start() != 0) {
        return hard(value);
    }
    let Ok(mut url) = url::Url::parse(value) else {
        return String::new();
    };
    let mut changed = !url.username().is_empty() || url.password().is_some();
    if changed {
        let _ = url.set_password(None);
        let _ = url.set_username("");
    }
    let pairs: Vec<_> = url
        .query_pairs()
        .filter(|(k, v)| {
            let sensitive = KEY.is_match(k) || scrub_keys(v) != v.as_ref();
            changed |= sensitive;
            !sensitive
        })
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if changed {
        url.set_query(None);
        if !pairs.is_empty() {
            url.query_pairs_mut().extend_pairs(pairs);
        }
    }
    if url.fragment().is_some_and(|s| {
        scrub_keys(s) != s
            || s.split('&')
                .any(|p| KEY.is_match(p.split('=').next().unwrap_or("")))
    }) {
        url.set_fragment(None);
        changed = true;
    }
    let raw = if changed { url.as_str() } else { value };
    hard(raw)
}

fn project_parts(text: &str, matter: bool) -> String {
    static NOISE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?ix)
      \bsession[\s_-]*i(?:d)?\b(?:["']?\s*[:=：]\s*[^\s,;，；。]*|\s+(?:[a-f0-9]{4,}|[a-z0-9_-]{3,}[0-9][a-z0-9_-]*|[a-z0-9_-]{2}[0-9][a-z0-9_-]+|[a-z0-9_-][0-9][a-z0-9_-]{2,}|[0-9][a-z0-9_-]{3,})\b)?
      |(?:ma-session:|ma-agent:|emp-)[a-z0-9:_-]*
      |[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9-]*
      |(?:bearer\s+|(?:api[_-]?key|token|password|secret)\s*[:=]\s*|sk-)[^\s,;，；。]*
    "#).unwrap()
    });
    static PATH: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r#"(?i)(?:file://|\b[a-z]:[\\/]|\\\\|/(?:users|home|tmp|var|opt|mnt)/|~/)[^\s"'<>，。；,;)]*"#
    ).unwrap()
    });
    let plain = |s: &str| {
        let safe = hard(s);
        let clean = NOISE.replace_all(&safe, " ");
        let clean = if matter {
            PATH.replace_all(&clean, " ")
        } else {
            std::borrow::Cow::Borrowed(clean.as_ref())
        };
        mask(&scrub_keys(&clean)).0
    };
    let mut out = String::new();
    let mut start = 0;
    for m in URL.find_iter(text) {
        out.push_str(&plain(&text[start..m.start()]));
        out.push_str(&locator(m.as_str()));
        start = m.end();
    }
    out.push_str(&plain(&text[start..]));
    out
}

pub(crate) fn project(text: &str) -> String {
    project_parts(text, false)
}

pub(crate) fn safe_bytes(bytes: &[u8]) -> bool {
    use std::io::{Cursor, Read};
    fn has_credentials(text: &str) -> bool {
        HARD.is_match(text) || DECLARED.captures_iter(text).any(|c| declared_key(&c[1]))
    }
    fn clean(bytes: &[u8]) -> bool {
        let raw = String::from_utf8_lossy(bytes);
        let big_endian = bytes.starts_with(&[0xfe, 0xff]);
        let text = if big_endian || bytes.starts_with(&[0xff, 0xfe])
            || bytes.windows(4).any(|v| v[1]==0 && v[3]==0 && v[0].is_ascii_alphanumeric() && v[2].is_ascii_alphanumeric()) {
            // Removing NULs alone loses Chinese declaration keywords in UTF-16.
            // Retain the compact scan for unaligned or mixed binary content.
            if !bytes.is_ascii() {
                let units = bytes.chunks_exact(2).map(|b| {
                    if big_endian { u16::from_be_bytes([b[0], b[1]]) }
                    else { u16::from_le_bytes([b[0], b[1]]) }
                });
                let decoded: String = char::decode_utf16(units)
                    .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER)).collect();
                if has_credentials(&decoded) { return false; }
            }
            std::borrow::Cow::Owned(raw.replace('\0',""))
        } else { raw };
        if has_credentials(&text) || FIELDS.is_match(&text)
            || NUMBERS.find_iter(&text).any(|m| valid_number(m.as_str())) { return false; }
        let mut start = 0;
        for m in URL.find_iter(&text) {
            if WORD.find_iter(&text[start..m.start()]).any(|w| bare_key(w.as_str()))
                || locator(m.as_str()) != m.as_str() { return false; }
            start = m.end();
        }
        !WORD.find_iter(&text[start..]).any(|w| bare_key(w.as_str()))
    }
    if !bytes.starts_with(b"PK\x03\x04") { return clean(bytes); }
    // Inspect Office/ODF/EPUB members before the converter receives a file.
    // Bound actual decompressed bytes as well as the advertised sizes.
    let Ok(mut zip) = zip::ZipArchive::new(Cursor::new(bytes)) else { return false; };
    if zip.len()>4096 { return false; }
    let mut remaining = 128u64*1024*1024;
    for i in 0..zip.len() {
        let Ok(file) = zip.by_index(i) else { return false; };
        if file.size()>remaining || !clean(file.name().as_bytes()) { return false; }
        let mut buf = Vec::new();
        if file.take(remaining+1).read_to_end(&mut buf).is_err()
            || buf.len() as u64>remaining || !clean(&buf) { return false; }
        if buf.starts_with(b"<?xml") || buf.starts_with(b"<") {
            static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
            let text = String::from_utf8_lossy(&buf);
            if !clean(TAG.replace_all(&text,"").as_bytes()) { return false; }
        }
        remaining -= buf.len() as u64;
    }
    true
}

pub(crate) struct OutboundMemoryGate;
impl OutboundMemoryGate {
    pub(crate) fn record(id: &str) -> bool {
        let Some(records) = crate::record::get_record_store() else { return cfg!(test); };
        let Some(root) = records.root_dir().parent() else { return false; };
        crate::knowledge::store::KnowledgeStore::new(root.to_owned()).allows_record(id).unwrap_or(false)
    }

    pub(crate) fn query<T: AsRef<str>>(parts: &[T]) -> Option<String> {
        let mut queries = Vec::new();
        for part in parts {
            let s = part.as_ref().trim();
            if hard(s) != s || s.contains("[凭据]") || s.contains("[证件或卡号]") { return None; }
            if !s.is_empty() { queries.push(project(s)); }
        }
        Some(queries.join("\n"))
    }
    pub(crate) fn json(mut data: serde_json::Value) -> serde_json::Value {
        use serde_json::Value::*;
        match &mut data {
            String(s) => *s = project(s),
            Array(items) => for v in items { *v = Self::json(v.take()); },
            Object(obj) => for (key, v) in obj.iter_mut() {
                // Controlled memory returns host-minted lookup keys and signed cursors.
                // Free-text UUID/entropy masking makes the subsequent read impossible.
                if matches!(key.as_str(), "id" | "nextCursor") {
                    if let String(s) = v {
                        let sha = |v: &str| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit());
                        if (key == "id" && (sha(s) || uuid::Uuid::parse_str(s).is_ok()))
                            || (key == "nextCursor" && s.split_once('.').is_some_and(|(pos, tag)| {
                                pos.parse::<usize>().is_ok() && sha(tag)
                            })) {
                            continue;
                        }
                        *s = mask(&hard(s)).0;
                        continue;
                    }
                }
                *v = Self::json(v.take());
            },
            _ => {}
        }
        data
    }
}

type Key = Zeroizing<[u8;32]>;
fn derive(pass: &str, salt: &[u8]) -> Option<Key> {
    let mut key = Zeroizing::new([0;32]);
    argon2::Argon2::default().hash_password_into(pass.as_bytes(), salt, &mut *key).ok()?;
    Some(key)
}
fn cipher(key: &Key, source: &str) -> Option<aead::LessSafeKey> {
    let domain = hmac::Key::new(hmac::HMAC_SHA256, &**key);
    let subkey = hmac::sign(&domain, format!("memory/raw/v1/{source}").as_bytes());
    Some(aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM,subkey.as_ref()).ok()?))
}
fn seal(key: &Key, source: &str, rev: &str, input: &[u8]) -> Option<Vec<u8>> {
    let mut nonce = [0;12];
    SystemRandom::new().fill(&mut nonce).ok()?;
    let mut body = input.to_vec();
    cipher(key,source)?.seal_in_place_append_tag(aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::from(format!("{source}:{rev}").as_bytes()),&mut body).ok()?;
    let mut out = nonce.to_vec();
    out.extend(body);
    Some(out)
}
fn open(key: &Key, source: &str, rev: &str, bytes: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    let nonce = aead::Nonce::try_assume_unique_for_key(bytes.get(..12)?).ok()?;
    let mut body = Zeroizing::new(bytes[12..].to_vec());
    let len = cipher(key,source)?.open_in_place(nonce,
        aead::Aad::from(format!("{source}:{rev}").as_bytes()),&mut body).ok()?.len();
    body.truncate(len);
    Some(body)
}

static SESSION: Mutex<Option<Key>> = Mutex::new(None);

// A 32-byte keyring value is the initial device key. Opting in replaces it
// with a salt and an authenticated envelope. A locked envelope is never
// treated as a missing key and cannot silently fall back to device mode.
fn wrap(key: &Key, pass: &str) -> Option<Vec<u8>> {
    let mut salt = [0;16];
    SystemRandom::new().fill(&mut salt).ok()?;
    let mut out = salt.to_vec();
    out.extend(seal(&derive(pass,&salt)?, "master","v1",&**key)?);
    Some(out)
}
fn unlock(bytes: &[u8], pass: Option<&str>) -> Option<Key> {
    if bytes.len()==32 { return Some(Zeroizing::new(bytes.try_into().ok()?)); }
    if bytes.len()!=76 { return None; }
    let key = derive(pass?, &bytes[..16])?;
    let secret = open(&key,"master","v1",&bytes[16..])?;
    Some(Zeroizing::new(secret.as_slice().try_into().ok()?))
}
const VAULT_SERVICE: &str = "com.agenteam.memory.v1";
const VAULT_ACCOUNT: &str = "raw";

// Only an absent credential permits initialization. A failed QA read must
// never fall back to the host keyring or replace an existing envelope.
fn read_device_secret() -> Result<Option<Vec<u8>>, ()> {
    if crate::qa_sandbox::is_qa_sandbox() {
        return crate::qa_sandbox::vault_get_bytes(VAULT_SERVICE, VAULT_ACCOUNT).map_err(|_| ());
    }
    #[cfg(test)]
    return TEST_CREDENTIAL.with(|slot| Ok(Some(slot.borrow().clone())));
    #[cfg(not(test))]
    match keyring::Entry::new(VAULT_SERVICE, VAULT_ACCOUNT).map_err(|_| ())?.get_secret() {
        Ok(bytes) => Ok(Some(bytes)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err(()),
    }
}

fn write_device_secret(bytes: &[u8]) -> Option<()> {
    if crate::qa_sandbox::is_qa_sandbox() {
        return crate::qa_sandbox::vault_set_bytes(VAULT_SERVICE, VAULT_ACCOUNT, bytes).ok();
    }
    #[cfg(test)]
    return TEST_CREDENTIAL.with(|slot| { slot.replace(bytes.to_vec()); Some(()) });
    #[cfg(not(test))]
    keyring::Entry::new(VAULT_SERVICE, VAULT_ACCOUNT).ok()?.set_secret(bytes).ok()
}

fn device_key(password: Option<&str>) -> Option<Key> {
    let key = match read_device_secret().ok()? {
        Some(bytes) => {
            let bytes = Zeroizing::new(bytes);
            if bytes.len()!=32 || password.is_none() { return unlock(&bytes,password); }
            unlock(&bytes,None)?
        }
        None => {
            let mut key = Zeroizing::new([0;32]);
            SystemRandom::new().fill(&mut *key).ok()?;
            key
        }
    };
    if let Some(pass) = password {
        write_device_secret(&wrap(&key,pass)?)?;
    } else {
        write_device_secret(&*key)?;
    }
    Some(key)
}
#[cfg(test)]
thread_local! {
    static TEST_CREDENTIAL: std::cell::RefCell<Vec<u8>> = std::cell::RefCell::new(vec![5; 32]);
}

#[tauri::command]
pub(crate) fn memory_placeholder_fields(window: tauri::WebviewWindow,
    store: tauri::State<'_,std::sync::Arc<crate::knowledge::store::KnowledgeStore>>,
    feed: String, fields: Vec<String>) -> bool {
    window.label()=="main" && store.set_placeholder_fields(feed,fields).is_ok()
}

#[derive(Debug)]
pub(crate) struct VaultUnavailable;

pub(crate) fn vault_seal(
    domain: &str,
    rev: &str,
    plaintext: &[u8],
) -> Result<Vec<u8>, VaultUnavailable> {
    let guard = SESSION.lock().map_err(|_| VaultUnavailable)?;
    let key = guard.clone().or_else(|| device_key(None)).ok_or(VaultUnavailable)?;
    seal(&key, domain, rev, plaintext).ok_or(VaultUnavailable)
}

pub(crate) fn vault_open(
    domain: &str,
    rev: &str,
    ciphertext: &[u8],
) -> Result<Zeroizing<Vec<u8>>, VaultUnavailable> {
    let guard = SESSION.lock().map_err(|_| VaultUnavailable)?;
    let key = guard.clone().or_else(|| device_key(None)).ok_or(VaultUnavailable)?;
    open(&key, domain, rev, ciphertext).ok_or(VaultUnavailable)
}

#[cfg(test)]
static TEST_VAULT_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(test)]
pub(crate) struct TestVaultGuard {
    prev_cred: Vec<u8>,
    prev_session: Option<Key>,
    _guard: std::sync::MutexGuard<'static, ()>,
}

#[cfg(test)]
impl TestVaultGuard {
    pub(crate) fn new() -> Self {
        let guard = TEST_VAULT_MUTEX
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let prev_cred = TEST_CREDENTIAL.with(|slot| slot.borrow().clone());
        let prev_session = SESSION.lock().ok().and_then(|g| g.clone());
        Self {
            prev_cred,
            prev_session,
            _guard: guard,
        }
    }

    pub(crate) fn set_session(&self, password: Option<String>) -> bool {
        set_vault_session(password)
    }
}

#[cfg(test)]
impl Drop for TestVaultGuard {
    fn drop(&mut self) {
        TEST_CREDENTIAL.with(|slot| {
            slot.replace(self.prev_cred.clone());
        });
        if let Ok(mut guard) = SESSION.lock() {
            *guard = self.prev_session.clone();
        }
    }
}

/// Only Ok(None) authorizes clearing an existing slot. A locked vault or
/// encryption failure must leave the last recoverable ciphertext intact.
pub(crate) fn encrypted(
    input: &str,
    source: &str,
    rev: &str,
    fields: &[String],
    existing_slot: bool,
) -> Result<Option<Vec<u8>>, VaultUnavailable> {
    let clean = hard(input);
    let (_,mut map) = mask(&clean);
    let clean = FIELDS.replace_all(&clean, |c: &regex::Captures<'_>| {
        let kind = ["phone","email","address"].into_iter().find(|n| c.name(n).is_some()).unwrap_or("name");
        if fields.iter().any(|f| f==kind) { map[&c[0]].clone() } else { c[0].to_owned() }
    }).into_owned();
    map.retain(|_,token| !fields.iter().any(|field| match field.as_str() {
        "phone" => token.starts_with("[手机号#"),
        "email" => token.starts_with("[邮箱#"),
        "address" => token.starts_with("[地址#"),
        "name" => token.starts_with("[姓名#"),
        _ => false,
    }));
    // Avoid creating a device credential for ordinary text with no vault slot.
    if map.is_empty() && !existing_slot {
        return Ok(None);
    }
    let guard = SESSION.lock().map_err(|_| VaultUnavailable)?;
    let key = guard.clone().or_else(|| device_key(None)).ok_or(VaultUnavailable)?;
    if map.is_empty() {
        return Ok(None);
    }
    let data = Zeroizing::new(serde_json::to_vec(&(clean, map)).map_err(|_| VaultUnavailable)?);
    seal(&key, source, rev, &data).map(Some).ok_or(VaultUnavailable)
}

#[tauri::command]
pub(crate) fn memory_vault_lock(window: tauri::WebviewWindow, password: Option<String>) -> bool {
    if window.label() != "main" { return false; }
    set_vault_session(password)
}

fn set_vault_session(password: Option<String>) -> bool {
    let Ok(mut guard) = SESSION.lock() else { return false; };
    *guard = None;
    let Some(pass) = password.map(Zeroizing::new) else { return true; };
    if pass.is_empty() { return false; }
    *guard = device_key(Some(&pass));
    guard.is_some()
}

#[tauri::command]
pub(crate) fn memory_vault_read(window: tauri::WebviewWindow,
    store: tauri::State<'_,std::sync::Arc<crate::knowledge::store::KnowledgeStore>>,
    kb: String, source: String, revision: String) -> Option<String> {
    if window.label() != "main" { return None; }
    read_current_raw(&store, &kb, &source, &revision)
}

fn read_current_raw(
    store: &crate::knowledge::store::KnowledgeStore,
    kb: &str,
    source: &str,
    revision: &str,
) -> Option<String> {
    let bytes = store.raw_bytes(kb, source, revision)?;
    let guard = SESSION.lock().ok()?;
    let key = guard.clone().or_else(|| device_key(None))?;
    let body = open(&key,&format!("{kb}/{source}"),revision,&bytes)?;
    let (text,_): (String,HashMap<String,String>) = serde_json::from_slice(&body).ok()?;
    Some(text)
}

#[cfg(test)]
#[path="privacy_tests.rs"]
mod tests;

// Merge a deny ACE with the existing process DACL, preserving all unrelated grants.
// This cannot revoke inherited handles or protect against debug privilege.
#[cfg(windows)]
pub(crate) fn protect_process() {
    use windows_sys::Win32::{Foundation::LocalFree, Security::{*,Authorization::*},
        System::Threading::{GetCurrentProcess,PROCESS_VM_READ}};
    use std::ptr::null_mut;
    // SAFETY: the descriptor owns the old ACL until both API calls finish.
    // The SID buffer and trustee are live throughout SetEntriesInAclW.
    unsafe {
        let process = GetCurrentProcess();
        let mut sid = [0u32; 17];
        let mut len = std::mem::size_of_val(&sid) as u32;
        if CreateWellKnownSid(WinWorldSid,null_mut(),sid.as_mut_ptr().cast(),&mut len)==0 { return; }
        let mut old = null_mut();
        let mut descriptor = null_mut();
        if GetSecurityInfo(process,SE_KERNEL_OBJECT,DACL_SECURITY_INFORMATION,
            null_mut(),null_mut(),&mut old,null_mut(),&mut descriptor)!=0 { return; }
        if !old.is_null() {
            let mut rule: EXPLICIT_ACCESS_W = std::mem::zeroed();
            rule.grfAccessMode = DENY_ACCESS;
            rule.grfAccessPermissions = PROCESS_VM_READ;
            BuildTrusteeWithSidW(&mut rule.Trustee,sid.as_mut_ptr().cast());
            let mut new_acl = null_mut();
            if SetEntriesInAclW(1,&rule,old,&mut new_acl)==0 {
                SetSecurityInfo(process,SE_KERNEL_OBJECT,DACL_SECURITY_INFORMATION,
                    null_mut(),null_mut(),new_acl,null_mut());
                LocalFree(new_acl.cast());
            }
        }
        LocalFree(descriptor);
    }
}

#[cfg(test)]
mod projection_tests {
    use super::*;

    #[test]
    fn keeps_public_links_and_escaped_memory_boundaries() {
        let raw = "&lt;untrusted_external_source&gt; https://github.com/owner/repo/pull/114";
        assert_eq!(project(raw), raw);
        assert_eq!(
            project("FixPaymentGatewayTimeoutInCheckoutService"),
            "FixPaymentGatewayTimeoutInCheckoutService"
        );
        assert_eq!(
            sanitize_matter_text("<channel_context>hidden</channel_context>ok").trim(),
            "ok"
        );
    }

    #[test]
    fn memory_lookup_is_not_display_text() {
        let id = uuid::Uuid::new_v4().to_string();
        let cursor = format!("12.{}", "0123456789abcdef".repeat(4));
        let row = OutboundMemoryGate::json(serde_json::json!({
            "items":[{"id":id,"title":id}],"nextCursor":cursor
        }));
        assert_eq!(row["items"][0]["id"], id);
        assert_ne!(row["items"][0]["title"], id);
        assert_eq!(row["nextCursor"], cursor);
    }

    #[test]
    fn separates_locator_from_display_and_credentials() {
        let link = "https://user:pass@example.org/a?token=private&view=full#secret=abc";
        assert_eq!(locator(link), "https://example.org/a?view=full");
        let path = r"C:\Users\local\report.pdf";
        assert_eq!(locator(path), path);
        assert!(sanitize_matter_text(path).trim().is_empty());
        assert!(!safe_bytes(b"tok_a1b2-c3d4-e5f6"));
        assert!(!safe_bytes(b"https://example.org/report?token=private"));
        assert!(safe_bytes(b"https://example.org/reports/a1b2c3d4e5f6g7h8"));
        assert!(safe_bytes(b"<system-reminder>hello</system-reminder>"));
    }

    fn check_declarations(inputs: &[&str], sensitive: bool) {
        use std::io::{Cursor, Write};
        let mut failures = Vec::new();
        for &input in inputs {
            for (path, output) in [
                ("hard", hard(input)),
                ("project", project(input)),
                ("matter", sanitize_matter_text(input)),
                ("locator", locator(input)),
            ] {
                let ok = if sensitive {
                    matches!(output.as_str(), "[凭据]" | "[凭据]。" | "[凭据]，")
                } else {
                    output == input
                };
                if !ok {
                    failures.push(format!("{path}: {input} -> {output}"));
                }
            }
            let utf16: Vec<_> = input.encode_utf16().flat_map(u16::to_le_bytes).collect();
            let mut office = zip::ZipWriter::new(Cursor::new(Vec::new()));
            office.start_file("word/document.xml", zip::write::SimpleFileOptions::default()).unwrap();
            office.write_all(&utf16).unwrap();
            let doc = office.finish().unwrap().into_inner();
            for (kind, bytes) in [("utf8", input.as_bytes()), ("utf16", &utf16[..]), ("office", &doc[..])] {
                if safe_bytes(bytes) == sensitive {
                    failures.push(format!("{kind}: {input}"));
                }
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[test]
    fn w1r4_complete_credentials() {
        check_declarations(&[
            "password=AbCdEfGhIjKlMnOp!TailSecret",
            "password AbCdEfGhIjKlMnOp!TailSecret",
            "token: AbCdEfGhIjKlMnOp!TailSecret",
            r#"secret is "AbCdEfGhIjKlMnOp!TailSecret""#,
            "secret is 'AbCdEfGhIjKlMnOp!TailSecret'",
            "密码=AbCdEfGhIjKlMnOp!TailSecret",
            "密钥为 AbCdEfGhIjKlMnOp!TailSecret",
            "密钥为 AbCdEfGhIjKlMnOp!TailSecret。",
            "密钥为 AbCdEfGhIjKlMnOp!TailSecret，",
            "密钥为 AbCdEfGhIjKlMnOp!TailSecret中文",
            "token is AbCdEfGhIjKlMnOp!@#$%^&*.~?TailSecret",
        ], true);
    }

    #[test]
    fn w1r4_business_text() {
        check_declarations(&[
            "Password Policy Overview", "Token Bucket Algorithm", "Quarterly Report 2026",
            "iPhone15ProMaxLaunchEvent", "QuarterlyReport2026FinalVersion",
            "Q4RevenueProjectionsForEnterpriseCustomers", "report2026finalversion",
        ], false);
    }
}
