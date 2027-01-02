use super::*;
use crate::hub_account::{self, PersistedHubIdentity};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::rand::{SecureRandom, SystemRandom};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub(super) async fn request<T: serde::de::DeserializeOwned>(
    identity: &PersistedHubIdentity,
    route: &str,
    body: Option<Value>,
    bound: Option<(&str, &p256::ecdsa::SigningKey)>,
    cursor: Option<&str>,
) -> Res<T> {
    #[cfg(test)]
    if let Some(reply) = mock_factor(route, body.as_ref().unwrap_or(&Value::Null)) {
        return serde_json::from_value(reply?).map_err(|_| "BAD_INPUT");
    }
    let response = send(identity, route, body, bound, cursor, None).await?;
    parse(response).await
}
pub(super) async fn send(
    identity: &PersistedHubIdentity,
    route: &str,
    body: Option<Value>,
    bound: Option<(&str, &p256::ecdsa::SigningKey)>,
    cursor: Option<&str>,
    last: Option<u64>,
) -> Res<reqwest::Response> {
    if route.is_empty()
        || route.split('/').any(|part| {
            part.is_empty() || !part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        || (route == "state") != cursor.is_some()
    {
        return Err("BAD_INPUT");
    }
    let method = if body.is_some() { "POST" } else { "GET" };
    let bytes = Zeroizing::new(body.map(|v| v.to_string()).unwrap_or_default());
    if bytes.len() > 65536 {
        return Err("LIMIT");
    }
    let manager = hub_account::manager().map_err(|_| "AUTH")?;
    #[allow(clippy::disallowed_methods)] // Official HTTPS Hub only, never the local Sidecar.
    let builder = reqwest::Client::builder();
    let client = crate::proxy_config::build_client_with_proxy(
        builder
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(75)),
    )
    .map_err(|_| "UNAVAILABLE")?;
    let path = format!("/v1/device-link/{route}");
    for attempt in 0..2 {
        let session = manager.updater_session().await.map_err(|_| "AUTH")?;
        let origin = &session.base_url;
        if origin != hub_account::OFFICIAL_HUB_URL
            || identity.base_url.as_ref() != Some(origin)
            || identity.user_id.as_ref() != Some(&session.user_id)
            || identity.device_id.as_ref() != Some(&session.device_id)
        {
            return Err("ACCOUNT_CHANGED");
        }
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| "UNAVAILABLE")?
            .as_secs();
        let mut random = [0; 16];
        SystemRandom::new()
            .fill(&mut random)
            .map_err(|_| "UNAVAILABLE")?;
        let nonce = URL_SAFE_NO_PAD.encode(random);
        let mut canonical = json!([
            "DL1-http",
            origin,
            method,
            path,
            session.user_id,
            session.device_id,
            time,
            nonce,
            URL_SAFE_NO_PAD.encode(Sha256::digest(bytes.as_bytes()))
        ]);
        if let Some(c) = cursor {
            canonical.as_array_mut().ok_or("BAD_INPUT")?.push(json!(c));
        }
        let sig = manager
            .sign_device_pop(&canonical.to_string())
            .await
            .map_err(|_| "KEY_LOST")?;
        if !crate::egress_restriction::is_allowed()
            || hub_account::persisted_hub_identity().as_ref() != Some(identity)
        {
            return Err("UNAVAILABLE");
        }
        let mut request = client
            .request(
                if method == "GET" {
                    reqwest::Method::GET
                } else {
                    reqwest::Method::POST
                },
                format!("{origin}{path}"),
            )
            .bearer_auth(&session.access_token)
            .header("DL-Time", time)
            .header("DL-Nonce", nonce)
            .header("DL-Login-Sig", sig);
        if let Some(c) = cursor {
            request = request.header("DL-Cursor", c)
        }
        if let Some((id, key)) = bound {
            request = request.header("DL-Id", id).header(
                "DL-Sig",
                super::trust::sign(key, &json!(["bound", id, canonical])),
            )
        }
        if method == "POST" {
            request = request
                .header("Content-Type", "application/json")
                .body(bytes.to_string())
        }
        if let Some(seq) = last {
            request = request
                .header("Last-Event-ID", seq)
                .header("Accept", "text/event-stream");
        } else {
            request = request.timeout(Duration::from_secs(30));
        }
        let response = request.send().await.map_err(|_| "UNAVAILABLE")?;
        match response.status().as_u16() {
            401 if attempt == 0 => {
                manager
                    .refresh_after_rejection(&session.access_token)
                    .await
                    .map_err(|_| "AUTH")?;
                continue;
            }
            401 => return Err("AUTH"),
            200 => return Ok(response),
            _ => return Err(response_error(response).await),
        }
    }
    Err("AUTH")
}
tokio::task_local! {pub(super) static RETRY_SECONDS:std::cell::Cell<u64>;}
pub(super) async fn response_error(response: reqwest::Response) -> &'static str {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Problem {
        code: String,
        #[serde(rename = "retry_after_s")]
        _retry: Option<u64>,
    }
    let status = response.status().as_u16();
    if status == 429 {
        if let Some(delay) = response
            .headers()
            .get("Retry-After")
            .and_then(|h| h.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
        {
            let _ = RETRY_SECONDS.try_with(|s| s.set(delay));
        }
    }
    if let Ok(p) = parse::<Problem>(response).await {
        if p.code == "NOT_FOUND" && status != 404 {
            return "UNAVAILABLE";
        }
        if status == 429 {
            if let Some(n) = p._retry {
                let _ = RETRY_SECONDS.try_with(|s| s.set(s.get().max(n)));
            }
        }
        if p.code == "cursor_expired" {
            return "CURSOR_EXPIRED";
        }
        const KNOWN: &[&str] = &[
            "AUTH",
            "PROOF_INVALID",
            "REVOKED",
            "BAD_INPUT",
            "NOT_FOUND",
            "NOT_READY",
            "STALE",
            "FACTOR_PENDING",
            "FACTOR_EXPIRED",
            "CODE_INVALID",
            "CODE_EXPIRED",
            "CODE_USED",
            "MODE_CONFLICT",
            "CIRCLE_EXISTS",
            "BUSY",
            "OFFLINE",
            "QUOTA",
            "RATE",
            "UNAVAILABLE",
            "TICKET_USED",
            "TICKET_EXPIRED",
            "WRONG_NODE",
            "LIMIT",
            "INTENT_CONFLICT",
            "CLOSING",
            "CLOSED",
            "PUBLISH_CONFLICT",
            "INVALID_SETTLEMENT_BYTES",
            "ALREADY_REAPED",
            "SETTLEMENT_MISMATCH",
        ];
        return KNOWN
            .iter()
            .copied()
            .find(|c| *c == p.code)
            .unwrap_or("UNKNOWN");
    }
    match status {
        403 => "PROOF_INVALID",
        429 => "RATE",
        _ => "UNAVAILABLE",
    }
}
async fn parse<T: serde::de::DeserializeOwned>(mut response: reqwest::Response) -> Res<T> {
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "UNAVAILABLE")? {
        if data.len() + chunk.len() > 65536 {
            return Err("LIMIT");
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| "BAD_INPUT")
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Challenge {
    challenge_id: String,
    expires: u64,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Verified {
    step_up_token: String,
    expires: u64,
}
pub(super) struct Assertion {
    challenge_id: String,
    secret: Zeroizing<String>,
}
pub(super) trait ReauthProvider: Send + Sync {
    // Rotation intent belongs to the trusted native flow, never to IPC.
    fn rotation_requested(&self, _target: &str) -> bool {
        false
    }
    async fn authenticate(&self, challenge_id: &str, nonce: &str) -> Res<Assertion>;
}
fn now() -> Res<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "UNAVAILABLE")?
        .as_secs())
}
pub(super) fn secret(value: &str) -> bool {
    URL_SAFE_NO_PAD
        .decode(value)
        .is_ok_and(|bytes| bytes.len() == 32)
}
pub(super) struct Factor<'a> {
    pub scope: &'a str,
    pub expected_epoch: u64,
    pub link_id: &'a str,
    pub spki: &'a str,
    pub target: Option<&'a str>,
}
pub(super) async fn step_up(
    identity: &PersistedHubIdentity,
    f: Factor<'_>,
    provider: &impl ReauthProvider,
    bound: Option<(&str, &p256::ecdsa::SigningKey)>,
) -> Res<Zeroizing<String>> {
    if !f.validate()
        || (f.scope == "rotate") != f.target.is_some()
        || f.scope == "rotate" && bound.map(|(id, _)| id) != Some(f.link_id)
    {
        return Err("BAD_INPUT");
    }
    let nonce = trust::nonce()?;
    let mut req = json!({"action_scope":f.scope,"expected_epoch":f.expected_epoch,"link_id":f.link_id,"spki":f.spki,"nonce":nonce});
    if let Some(target) = f.target {
        req["target_device_id"] = json!(target)
    }
    let challenge: Challenge =
        request(identity, "reauth/challenge", Some(req), bound, None).await?;
    let start = now()?;
    if challenge.expires <= start || challenge.expires > start + 300 {
        return Err("FACTOR_EXPIRED");
    }
    let assertion = tokio::time::timeout(
        Duration::from_secs(challenge.expires - start),
        provider.authenticate(&challenge.challenge_id, &nonce),
    )
    .await
    .map_err(|_| "FACTOR_EXPIRED")??;
    if assertion.challenge_id != challenge.challenge_id || !secret(&assertion.secret) {
        return Err("AUTH");
    }
    if now()? >= challenge.expires {
        return Err("FACTOR_EXPIRED");
    }
    let verified:Verified=request(identity,"reauth/verify",Some(json!({"challenge_id":challenge.challenge_id,"action_scope":f.scope,"nonce":nonce,"reauth_assertion":assertion.secret.as_str()})),bound,None).await?;
    let token = Zeroizing::new(verified.step_up_token);
    let t = now()?;
    if verified.expires <= t || verified.expires > t + 60 || !secret(&token) {
        return Err("FACTOR_EXPIRED");
    }
    Ok(token)
}

#[test]
fn factor_binding() {
    for (scope, target, epoch, valid) in [
        ("init", None, 0, true),
        ("reset", None, 4, true),
        ("rotate", Some("b"), 4, true),
        ("init", None, 4, false),
        ("reset", None, 0, false),
        ("rotate", Some("a"), 4, false),
        ("rotate", None, 4, false),
        ("reset", Some("b"), 4, false),
    ] {
        let f = Factor {
            scope,
            expected_epoch: epoch,
            link_id: "a",
            spki: "spki",
            target,
        };
        assert_eq!(f.validate(), valid, "{scope} {target:?} {epoch}");
    }
}
impl Factor<'_> {
    fn validate(&self) -> bool {
        if self.expected_epoch >= MAX || self.spki.is_empty() || self.link_id.is_empty() {
            return false;
        }
        match self.scope {
            "init" => self.expected_epoch == 0 && self.target.is_none(),
            "reset" => self.expected_epoch > 0 && self.target.is_none(),
            "rotate" => {
                self.expected_epoch > 0
                    && self
                        .target
                        .is_some_and(|id| !id.is_empty() && id != self.link_id)
            }
            _ => false,
        }
    }
}
#[cfg(test)]
tokio::task_local! {
static TEST_FLOW:std::cell::RefCell<Vec<(String,Value)>>;
}
#[cfg(test)]
fn mock_factor(route: &str, body: &Value) -> Option<Res<Value>> {
    TEST_FLOW
        .try_with(|calls| {
            let mut calls = calls.borrow_mut();
            let response = match route {
                "reauth/challenge" => json!({"challenge_id":"challenge","expires":now()?+299}),
                "reauth/verify" => {
                    let first = &calls.first().ok_or("STALE")?.1;
                    if calls.len() != 1
                        || body["challenge_id"] != "challenge"
                        || body["action_scope"] != first["action_scope"]
                        || body["nonce"] != first["nonce"]
                        || body["reauth_assertion"] != URL_SAFE_NO_PAD.encode([7u8; 32])
                    {
                        return Err("AUTH");
                    }
                    json!({"step_up_token":URL_SAFE_NO_PAD.encode([19u8;32]),"expires":now()?+59})
                }
                _ => return Err("BAD_INPUT"),
            };
            calls.push((route.into(), body.clone()));
            Ok(response)
        })
        .ok()
}
#[cfg(test)]
struct MockReauthProvider(bool);
#[cfg(test)]
impl ReauthProvider for MockReauthProvider {
    async fn authenticate(&self, challenge: &str, nonce: &str) -> Res<Assertion> {
        assert!(secret(nonce));
        Ok(Assertion {
            challenge_id: if self.0 {
                challenge.to_owned()
            } else {
                "foreign".into()
            },
            secret: Zeroizing::new(URL_SAFE_NO_PAD.encode([7u8; 32])),
        })
    }
}
#[tokio::test]
async fn provider_binds_action_and_assertion() {
    let identity = PersistedHubIdentity {
        signed_in: true,
        base_url: Some(hub_account::OFFICIAL_HUB_URL.into()),
        user_id: Some(uuid::Uuid::new_v4().to_string()),
        device_id: Some(uuid::Uuid::new_v4().to_string()),
    };
    let key = p256::ecdsa::SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
    for scope in ["init", "reset", "rotate"] {
        for good in [false, true] {
            TEST_FLOW
                .scope(Default::default(), async {
                    let target = (scope == "rotate").then_some("peer");
                    let f = Factor {
                        scope,
                        expected_epoch: if scope == "init" { 0 } else { 1 },
                        link_id: "local",
                        spki: "test",
                        target,
                    };
                    let r = step_up(
                        &identity,
                        f,
                        &MockReauthProvider(good),
                        Some(("local", &key)),
                    )
                    .await;
                    if good {
                        assert_eq!(*r.unwrap(), URL_SAFE_NO_PAD.encode([19u8; 32]))
                    } else {
                        assert_eq!(r.unwrap_err(), "AUTH")
                    }
                    TEST_FLOW.with(|calls| {
                        let c = calls.borrow();
                        assert_eq!(c.len(), if good { 2 } else { 1 });
                        assert_eq!(c[0].1["action_scope"], scope);
                        assert_eq!(c[0].1["target_device_id"], json!(target))
                    })
                })
                .await
        }
    }
}
pub(super) struct Native;
impl ReauthProvider for Native {
    async fn authenticate(&self, _challenge_id: &str, _nonce: &str) -> Res<Assertion> {
        Err("FACTOR_PENDING")
    }
}
