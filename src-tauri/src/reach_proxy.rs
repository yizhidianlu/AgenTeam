use crate::hub_account::{manager, types::AccountState};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

type Result<T> = std::result::Result<T, String>;
const UNAVAILABLE: &str = "组织授权状态未知，请刷新";
const DENIED: &str = "未获组织授权，请刷新或联系管理员";
const PENDING: &str = "请求结果待核，请勿自动重试";

fn canonical(path: &str, time: &str, nonce: &str, bytes: &[u8]) -> (String, String) {
    let hash = format!("{:x}", Sha256::digest(bytes));
    let message = format!("POST\n{path}\n{time}\n{nonce}\n{hash}");
    (hash, message)
}

fn public_link(s: &str) -> bool {
    if s.len() > 4096 || s.contains('\\') || s.chars().any(char::is_whitespace) {
        return false;
    }
    let Some((_, rest)) = s.split_once("://") else {
        return false;
    };
    if rest
        .split(['/', '?', '#'])
        .next()
        .is_none_or(|a| a.contains('@'))
    {
        return false;
    }
    let Ok(u) = reqwest::Url::parse(s) else {
        return false;
    };
    let Some(d) = u.domain() else { return false };
    matches!(u.scheme(), "http" | "https")
        && u.port().is_none()
        && u.username().is_empty()
        && u.password().is_none()
        && d.contains('.')
        && d.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && ![
            "localhost",
            "local",
            "internal",
            "lan",
            "home",
            "intranet",
            "corp",
            "arpa",
            "test",
            "invalid",
            "onion",
        ]
        .contains(&d.rsplit('.').next().unwrap_or_default())
}

fn validate(action: &str, v: &Value) -> Result<Vec<u8>> {
    let bad = "请求参数无效";
    let bytes = serde_json::to_vec(v).map_err(|_| bad)?;
    let obj = v.as_object().ok_or(bad)?;
    let allowed = match action {
        "search" => &["query", "platforms", "limit"][..],
        "read" => &["url"][..],
        _ => return Err(bad.into()),
    };
    if bytes.len() > 16384
        || obj.keys().any(|k| {
            !matches!(k.as_str(), "team_id" | "client_request_id") && !allowed.contains(&k.as_str())
        })
    {
        return Err(bad.into());
    }
    for k in ["team_id", "client_request_id"] {
        let s = v[k].as_str().ok_or(bad)?;
        if s.len() != 36 || uuid::Uuid::parse_str(s).is_err() {
            return Err(bad.into());
        }
    }
    if action == "read" {
        if !v["url"].as_str().is_some_and(public_link) {
            return Err(bad.into());
        }
    } else {
        let q = v["query"].as_str().ok_or(bad)?;
        if q.trim().is_empty()
            || q.len() > 2048
            || v.get("limit")
                .is_some_and(|n| !n.as_u64().is_some_and(|i| (1..=50).contains(&i)))
        {
            return Err(bad.into());
        }
        if let Some(p) = v.get("platforms") {
            let arr = p.as_array().ok_or(bad)?;
            if arr.len() > 10
                || arr.iter().any(|entry| {
                    !entry.as_str().is_some_and(|s| {
                        (1..=40).contains(&s.len())
                            && s.bytes()
                                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                    })
                })
            {
                return Err(bad.into());
            }
        }
    }
    Ok(bytes)
}

fn scope_key(base: &str, user: &str, team: &str) -> String {
    format!("{:x}", Sha256::digest(format!("{base}\n{user}\n{team}")))
}

fn preference(base: &str, user: &str, team: &str) -> Result<std::path::PathBuf> {
    let key = scope_key(base, user, team);
    Ok(crate::app_dirs::agenteam_data_dir()
        .ok_or(UNAVAILABLE)?
        .join("hub")
        .join(format!("reach-{key}")))
}

fn consent(base: &str, user: &str, team: &str) -> (bool, bool) {
    match preference(base, user, team)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .as_deref()
    {
        Some("on") => (
            true,
            preference(base, user, "*")
                .ok()
                .and_then(|p| std::fs::read_to_string(p).ok())
                .as_deref()
                == Some(team),
        ),
        Some("off") => (true, false),
        _ => (false, false),
    }
}

async fn admit() -> Result<()> {
    admission(
        crate::egress_restriction::admit_async(crate::egress_restriction::ADMISSION_HOLD_TIMEOUT)
            .await,
    )
}

fn admission(verdict: Result<Option<std::net::IpAddr>>) -> Result<()> {
    verdict.map(|_| ()).map_err(|_| "网络出口受限".into())
}

fn client() -> Result<reqwest::Client> {
    // External Hub only, following the user's general proxy like hub_llm_proxy.
    #[allow(clippy::disallowed_methods)]
    let builder = reqwest::Client::builder()
        .http1_only()
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(180));
    crate::proxy_config::build_client_with_proxy(builder).map_err(|_| UNAVAILABLE.into())
}

struct Catalog {
    base: String,
    user: String,
    token: String,
    rows: Vec<Value>,
}

async fn catalog(generation: u64) -> Result<Catalog> {
    let m = manager().map_err(|_| UNAVAILABLE)?;
    let status = m.status().await;
    if status.state != AccountState::SignedIn || status.generation != generation {
        return Err(DENIED.into());
    }
    let user = status.user_id.ok_or(DENIED)?;
    admit().await?;
    let (base, token) = m.access_token().await.map_err(|_| DENIED)?;
    admit().await?;
    let response = client()?
        .get(format!("{base}/v1/me/org-plugins"))
        .bearer_auth(&token)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let body = match response.status().as_u16() {
        404 => Value::Null,
        200 => response.json::<Value>().await.map_err(|_| UNAVAILABLE)?,
        403 => return Err(DENIED.into()),
        _ => return Err(UNAVAILABLE.into()),
    };
    if m.status().await.generation != generation {
        return Err(DENIED.into());
    }
    let mut rows = vec![];
    for team in status.teams {
        let Some(row) = body["teams"]
            .as_array()
            .and_then(|a| a.iter().find(|r| r["team_id"] == team.id))
        else {
            continue;
        };
        let r = &row["agent_reach"];
        if r["enabled"] != true
            || !r["daily_remaining"].is_u64()
            || !r["monthly_remaining"].is_u64()
        {
            continue;
        }
        let actions: Vec<_> = ["search", "read"]
            .into_iter()
            .filter(|a| {
                r["actions"]
                    .as_array()
                    .is_some_and(|list| list.iter().any(|x| x == *a))
            })
            .collect();
        if actions.is_empty() {
            continue;
        }
        let (accepted, active) = consent(&base, &user, &team.id);
        rows.push(json!({"team_id":team.id,"daily_remaining":r["daily_remaining"],"monthly_remaining":r["monthly_remaining"],"actions":actions,"consent":accepted,"active":active}));
    }
    Ok(Catalog {
        base,
        user,
        token,
        rows,
    })
}

#[tauri::command]
pub async fn cmd_reach_catalog(generation: u64) -> Result<Vec<Value>> {
    Ok(catalog(generation).await?.rows)
}

#[tauri::command]
pub async fn cmd_reach_toggle(generation: u64, team_id: String, active: bool) -> Result<()> {
    let m = manager().map_err(|_| UNAVAILABLE)?;
    let status = m.status().await;
    if status.state != AccountState::SignedIn
        || status.generation != generation
        || !status.teams.iter().any(|t| t.id == team_id)
    {
        return Err(DENIED.into());
    }
    if active
        && !catalog(generation)
            .await?
            .rows
            .iter()
            .any(|r| r["team_id"] == team_id)
    {
        return Err(DENIED.into());
    }
    let base = status.base_url.ok_or(DENIED)?;
    let user = status.user_id.ok_or(DENIED)?;
    let path = preference(&base, &user, &team_id)?;
    let selected = preference(&base, &user, "*")?;
    if m.status().await.generation != generation {
        return Err(DENIED.into());
    }
    // The tool arguments never choose a billing organization. Exactly one
    // organization per account is active, independently of remembered consent.
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITE.lock().map_err(|_| UNAVAILABLE)?;
    if active {
        crate::task::write_atomic_text(&path, "on").map_err(|_| UNAVAILABLE)?;
        crate::task::write_atomic_text(&selected, &team_id).map_err(|_| UNAVAILABLE)?;
    } else if consent(&base, &user, &team_id).1 {
        crate::task::write_atomic_text(&selected, "").map_err(|_| UNAVAILABLE)?;
    }
    Ok(())
}
type Delivery = (StatusCode, Value);

fn delivered(code: u16, v: Value) -> Result<Delivery> {
    match code {
        200 if v["replayed"] == false
            && matches!(v["status"].as_str(), Some("success" | "partial"))
            && v["data"].is_object() =>
        {
            Ok((StatusCode::OK, v))
        }
        403 => Err(DENIED.into()),
        401 => Err("请检查登录、设备密钥和时钟".into()),
        429 => Ok((
            StatusCode::TOO_MANY_REQUESTS,
            json!({"message":v["message"].as_str().unwrap_or("组织额度已用完")}),
        )),
        400 => Err("请求参数无效".into()),
        _ => Err(PENDING.into()),
    }
}

// Only a trusted desktop session adapter may call this. Never expose as a renderer command.
async fn forward(
    generation: u64,
    action: &str,
    input: Value,
    still_attended: impl Fn() -> bool,
) -> Result<Delivery> {
    let bytes = validate(action, &input)?;
    let c = catalog(generation).await?;
    let team = input["team_id"].as_str().ok_or(DENIED)?;
    if !c.rows.iter().any(|r| {
        r["team_id"] == team
            && r["active"] == true
            && r["actions"]
                .as_array()
                .is_some_and(|a| a.iter().any(|x| x == action))
    }) {
        return Err(DENIED.into());
    }
    let m = manager().map_err(|_| UNAVAILABLE)?;
    let path = format!("/v1/org-plugins/agent-reach/{action}");
    let nonce = uuid::Uuid::new_v4().to_string();
    let time = chrono::Utc::now().timestamp().to_string();
    let (hash, message) = canonical(&path, &time, &nonce, &bytes);
    let sig = m.sign_device_pop(&message).await.map_err(|_| DENIED)?;
    admit().await?;
    if !still_attended()
        || m.status().await.generation != generation
        || !consent(&c.base, &c.user, team).1
    {
        return Err(DENIED.into());
    }
    let response = client()?
        .post(format!("{}{path}", c.base))
        .bearer_auth(c.token)
        .header("content-type", "application/json")
        .header("X-Hub-Nonce", nonce)
        .header("X-Hub-Timestamp", time)
        .header("X-Hub-Body-SHA256", hash)
        .header("X-Hub-Device-Sig", sig)
        .body(bytes)
        .send()
        .await
        .map_err(|_| PENDING)?;
    let code = response.status().as_u16();
    let body = response.json().await.unwrap_or(Value::Null);
    delivered(code, body)
}
use axum::{
    extract::Path,
    http::{HeaderMap, StatusCode},
    Json,
};

fn desktop_turn(
    attended: bool,
    origin: Option<crate::session_activity::TurnOriginKind>,
    turn: Option<String>,
    paid: bool,
) -> Option<String> {
    if !attended {
        return None;
    }
    match origin {
        Some(crate::session_activity::TurnOriginKind::Desktop) => turn.filter(|s| !s.is_empty()),
        None if !paid => Some(String::new()),
        _ => None,
    }
}

fn caller(
    state: &crate::sidecar::ManagedSidecarManager,
    headers: &HeaderMap,
    paid: bool,
    born: fn(&str) -> bool,
) -> Option<String> {
    let generation = crate::management_api::request_sidecar_generation(headers).ok()?;
    let sidecar = headers.get("x-agenteam-sidecar-id")?.to_str().ok()?;
    let session = headers.get("x-agenteam-session-id")?.to_str().ok()?;
    if session.is_empty() || session.starts_with("pending-") {
        return None;
    }
    let manager = state.lock().ok()?;
    let source = manager.resolve_session_process_source(sidecar, generation)?;
    let turn = desktop_turn(
        source.attended_desktop,
        source.active_turn_origin,
        source.active_turn_id,
        paid,
    )?;
    if source.product_session_id != session {
        return None;
    }
    drop(manager);
    born(session).then_some(turn)
}

async fn dispatch(headers: &HeaderMap, action: &str, input: Value) -> Result<Delivery> {
    let paid = action != "catalog";
    let state = crate::management_api::get_sidecar_state().ok_or(DENIED)?;
    let born = crate::session_visibility::session_born_on_desktop;
    let turn = caller(state, headers, paid, born).ok_or(DENIED)?;
    let status = manager().map_err(|_| UNAVAILABLE)?.status().await;
    let team = input["team_id"].as_str().ok_or(DENIED)?;
    let base = status.base_url.ok_or(DENIED)?;
    let user = status.user_id.ok_or(DENIED)?;
    if status.state != AccountState::SignedIn
        || !status.teams.iter().any(|t| t.id == team)
        || headers.get("x-reach-scope").and_then(|h| h.to_str().ok())
            != Some(scope_key(&base, &user, team).as_str())
        || !consent(&base, &user, team).1
    {
        return Err(DENIED.into());
    }
    if !paid {
        if input.as_object().is_none_or(|o| o.len() != 1) {
            return Err(DENIED.into());
        }
        let row = catalog(status.generation)
            .await?
            .rows
            .into_iter()
            .find(|r| r["team_id"] == team && r["active"] == true)
            .ok_or(DENIED)?;
        return Ok((StatusCode::OK, json!({"actions":row["actions"]})));
    }
    forward(
        status.generation,
        action,
        input,
        || matches!(caller(state, headers, true, born), Some(current) if current == turn),
    )
    .await
}

pub(crate) async fn handle(
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> (StatusCode, Json<Value>) {
    if !matches!(action.as_str(), "catalog" | "search" | "read") {
        return (StatusCode::NOT_FOUND, Json(Value::Null));
    }
    match dispatch(&headers, &action, input).await {
        Ok((status, body)) => (status, Json(body)),
        Err(message) => {
            let status = if message == DENIED {
                StatusCode::FORBIDDEN
            } else if message == PENDING {
                StatusCode::GATEWAY_TIMEOUT
            } else {
                StatusCode::SERVICE_UNAVAILABLE
            };
            (status, Json(json!({"message":message})))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    // Optional cross-process fixture for agent-reach-mcp.integration.test.ts.
    // No listener, account, real process or paid backend. The JS test owns stdin.
    #[test]
    #[ignore = "run via AGENTEAM_TEST_REACH_NATIVE=<app_lib test executable>"]
    fn reach_native_stdio() {
        use crate::sidecar::{create_sidecar_manager, SidecarOwner};
        let state = create_sidecar_manager();
        let pending = "pending-tab-cold";
        {
            let mut manager = state.lock().unwrap();
            manager.insert_test_ready_frontend_sidecar(
                pending,
                32001,
                SidecarOwner::Tab("cold".into()),
            );
            println!(
                "REACH {}",
                json!({
                    "generation": manager.generation_for(pending),
                    "token": manager.test_activity_token(pending)
                })
            );
        }
        for line in std::io::stdin().lines() {
            let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
            let mut headers = HeaderMap::new();
            for key in [
                "x-agenteam-sidecar-id",
                "x-agenteam-sidecar-generation",
                "x-agenteam-session-id",
            ] {
                if let Some(value) = request["headers"][key].as_str() {
                    headers.insert(key, value.parse().unwrap());
                }
            }
            let body = &request["body"];
            let ok = match request["action"].as_str().unwrap() {
                "upgrade" => state.lock().unwrap().upgrade_session_id_for_tab(
                    pending,
                    body["id"].as_str().unwrap(),
                    "cold",
                ),
                "activity" => state.lock().unwrap().report_session_activity_with_context(
                    &request["headers"]["x-agenteam-session-activity-token"]
                        .as_str()
                        .unwrap()
                        .parse()
                        .unwrap(),
                    serde_json::from_value(body["activity"].clone()).unwrap(),
                    serde_json::from_value(body["turnOrigin"].clone()).unwrap(),
                    body["turnId"].as_str(),
                ),
                action => caller(&state, &headers, action != "catalog", |_| true).is_some(),
            };
            println!("REACH {}", json!({"ok":ok}));
        }
    }

    #[test]
    fn tab_upgrade_precedes_first_tools_list() {
        use crate::sidecar::{create_sidecar_manager, SidecarOwner};
        let state = create_sidecar_manager();
        let pending = "pending-tab-a";
        let generation = {
            let mut manager = state.lock().unwrap();
            manager.insert_test_ready_frontend_sidecar(
                pending,
                32001,
                SidecarOwner::Tab("tab-a".into()),
            );
            manager.generation_for(pending).unwrap()
        };
        let mut headers = HeaderMap::new();
        headers.insert("x-agenteam-sidecar-id", pending.parse().unwrap());
        headers.insert("x-agenteam-sidecar-generation", generation.into());
        headers.insert("x-agenteam-session-id", "real".parse().unwrap());
        let born = |id: &str| id == "real";
        let mut forged = headers.clone();
        forged.insert("x-agenteam-session-id", "forged".parse().unwrap());
        assert!(caller(&state, &headers, false, born).is_none());
        assert!(caller(&state, &headers, true, born).is_none());
        {
            let mut manager = state.lock().unwrap();
            manager.insert_test_ready_frontend_sidecar(
                "forged",
                32003,
                SidecarOwner::Tab("tab-b".into()),
            );
            assert!(manager.upgrade_session_id_for_tab(pending, "real", "tab-a"));
        }
        assert!(caller(&state, &forged, false, |_| true).is_none());
        let listed = caller(&state, &headers, false, born);
        assert_eq!(
            listed,
            Some(String::new()),
            "first tools/list must see the adopted tab"
        );
        assert_eq!(caller(&state, &headers, false, born), listed);
        assert!(caller(&state, &headers, false, |_| false).is_none());
        assert!(caller(&state, &headers, true, born).is_none());
        let token = state.lock().unwrap().test_activity_token("real");
        assert!(state.lock().unwrap().report_session_activity_with_context(
            &token,
            crate::session_activity::ActivityReport::Running,
            Some(crate::session_activity::TurnOriginKind::Desktop),
            Some("desktop-turn"),
        ));
        assert_eq!(
            caller(&state, &headers, true, born).as_deref(),
            Some("desktop-turn")
        );
        headers.insert("x-agenteam-sidecar-generation", (generation + 1).into());
        assert!(caller(&state, &headers, false, born).is_none());
        headers.insert("x-agenteam-sidecar-generation", generation.into());
        headers.insert("x-agenteam-session-id", "forged".parse().unwrap());
        assert!(caller(&state, &headers, false, |_| true).is_none());
    }

    #[test]
    fn unadopted_tab_cannot_claim_the_requested_session() {
        use crate::sidecar::{create_sidecar_manager, SidecarOwner};
        let state = create_sidecar_manager();
        let pending = "pending-tab-timeout";
        let generation = {
            let mut manager = state.lock().unwrap();
            manager.insert_test_ready_frontend_sidecar(
                pending,
                32002,
                SidecarOwner::Tab("tab-timeout".into()),
            );
            manager.generation_for(pending).unwrap()
        };
        let mut headers = HeaderMap::new();
        headers.insert("x-agenteam-sidecar-id", pending.parse().unwrap());
        headers.insert("x-agenteam-sidecar-generation", generation.into());
        headers.insert("x-agenteam-session-id", "unverified".parse().unwrap());
        let result = caller(&state, &headers, false, |_| true);
        assert!(result.is_none());
        assert_eq!(
            state.lock().unwrap().generation_for(pending),
            Some(generation)
        );
    }

    #[test]
    fn only_attended_desktop_turns_can_spend() {
        use crate::session_activity::TurnOriginKind::*;
        for origin in [
            ImPrivate,
            ImGroup,
            Automation,
            SessionInbox,
            PeerReview,
            Unknown,
        ] {
            assert!(desktop_turn(true, Some(origin), Some("turn".into()), true).is_none());
            assert!(desktop_turn(true, Some(origin), Some("turn".into()), false).is_none());
        }
        assert!(desktop_turn(false, Some(Desktop), Some("turn".into()), true).is_none());
        assert!(desktop_turn(false, None, None, false).is_none());
        assert!(desktop_turn(true, None, None, true).is_none());
        assert!(desktop_turn(true, None, None, false).is_some());
        assert!(desktop_turn(true, Some(Desktop), Some("turn".into()), true).is_some());
    }

    #[test]
    fn contract() {
        let mut input = serde_json::json!({"team_id":uuid::Uuid::new_v4().to_string(),"client_request_id":uuid::Uuid::new_v4().to_string(),"query":"文"});
        assert!(validate("search", &input).is_ok());
        input["target"] = "account".into();
        assert!(validate("search", &input).is_err());
        assert_eq!(canonical("/read","1","nonce",b"abc").1,"POST\n/read\n1\nnonce\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn no_delivery_on_errors_or_ledger_hits() {
        for code in [404, 403, 504] {
            assert!(delivered(code, json!({"message":"成员今日次数已用完"})).is_err());
        }
        assert_eq!(
            delivered(429, json!({"message":"成员今日次数已用完"}))
                .unwrap()
                .1["message"],
            "成员今日次数已用完"
        );
        assert!(delivered(200, json!({"status":"success","data":{},"replayed":true})).is_err());
        assert!(delivered(200, json!({"status":"partial","data":{},"replayed":false})).is_ok());
    }
    #[test]
    fn restricts_links_and_egress() {
        assert!(admission(Err("locked".into())).is_err());
        assert!(public_link("https://example.org/p"));
        for s in [
            "https://example.org:8080",
            "http://127.0.0.1/",
            "http://[::1]/",
            "https://a.local",
            "http://a@b.org",
            "file:///etc/hosts",
        ] {
            assert!(!public_link(s));
        }
    }
}
