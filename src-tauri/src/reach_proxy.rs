use crate::hub_account::{types::AccountState, HubAccountManager};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::Duration;

#[cfg(test)]
tokio::task_local! {
    static FIXTURE: (std::sync::Arc<HubAccountManager>, std::path::PathBuf);
}

fn manager() -> Result<std::sync::Arc<HubAccountManager>> {
    #[cfg(test)]
    if let Ok(m) = FIXTURE.try_with(|(m, _)| m.clone()) {
        return Ok(m);
    }
    crate::hub_account::manager().map_err(|_| failure("manager", UNAVAILABLE))
}

fn data_dir() -> Option<std::path::PathBuf> {
    #[cfg(test)]
    if let Ok(root) = FIXTURE.try_with(|(_, root)| root.clone()) {
        return Some(root);
    }
    crate::app_dirs::agenteam_data_dir()
}

type Result<T> = std::result::Result<T, String>;
const UNAVAILABLE: &str = "组织授权状态未知，请刷新";
const DENIED: &str = "未获组织授权，请刷新或联系管理员";
const STALE: &str = "账号状态已变更，请点击“刷新授权”后重试";
const EXPIRED: &str = "登录状态已过期，请重新登录账号";
const LOGIN: &str = "请先登录账号";
const NO_ACCESS: &str = "当前组织未开启该插件或无可用权限，请刷新授权";
const NETWORK: &str = "连接组织服务超时或网络异常，请检查网络后重试";
const SERVICE: &str = "组织服务返回异常，请稍后重试";
const SAVE: &str = "保存本地插件设置失败，请重试";
const REVOKED: &str = "调用发出前桌面会话授权已变更或标签页已切走，本次请求未发送且未扣费。";
const AUTH: &str = "请检查登录、设备密钥和时钟";
const PENDING: &str = "请求结果待核，请勿自动重试";

// Only fixed local messages may reach diagnostics. Do not log a reqwest
// error, account error, payload, or untrusted renderer argument verbatim.
fn failure(stage: &str, message: &str) -> String {
    crate::ulog_warn!("[reach] {}: {}", stage, message);
    message.to_owned()
}

fn token_error(e: crate::hub_account::types::HubAccountError) -> String {
    use crate::hub_account::types::codes;
    failure(
        "token",
        match e.code.as_str() {
            codes::NEEDS_RELOGIN | codes::SIGNED_OUT => EXPIRED,
            codes::NETWORK => NETWORK,
            _ => "组织授权刷新失败，请稍后重试",
        },
    )
}

fn transport(e: reqwest::Error, paid: bool) -> String {
    crate::ulog_warn!(
        "[reach] paid={} timeout={} connect={} decode={} status={:?}",
        paid,
        e.is_timeout(),
        e.is_connect(),
        e.is_decode(),
        e.status()
    );
    if paid {
        PENDING
    } else if e.is_decode() {
        SERVICE
    } else {
        NETWORK
    }
    .into()
}

async fn current(
    m: &HubAccountManager,
    generation: u64,
) -> Result<crate::hub_account::types::HubAccountStatus> {
    let status = m.status().await;
    if status.generation != generation {
        crate::ulog_warn!(
            "[reach] stale generation={} current={}",
            generation,
            status.generation
        );
        // OrgPluginsSection owns a local status snapshot. Repair a missed
        // account event, never apply the old click to the replacement account.
        if let Some(app) = crate::logger::get_app_handle() {
            use tauri::Emitter;
            let _ = app.emit(crate::hub_account::CHANGED_EVENT, status);
        }
        return Err(STALE.into());
    }
    if status.state != AccountState::SignedIn {
        return Err(failure("account", LOGIN));
    }
    Ok(status)
}

async fn refresh(
    m: &HubAccountManager,
    generation: u64,
    base: &str,
    rejected: &str,
) -> Result<String> {
    admit().await?;
    current(m, generation).await?;
    let (issuer, token) = m
        .refresh_after_rejection(rejected)
        .await
        .map_err(token_error)?;
    if issuer != base {
        return Err(failure("issuer", STALE));
    }
    Ok(token)
}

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
    Ok(data_dir()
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
    #[cfg(test)]
    if FIXTURE.try_with(|_| ()).is_ok() {
        return Ok(());
    }
    admission(
        crate::egress_restriction::admit_async(crate::egress_restriction::ADMISSION_HOLD_TIMEOUT)
            .await,
    )
}

fn admission(verdict: Result<Option<std::net::IpAddr>>) -> Result<()> {
    verdict
        .map(|_| ())
        .map_err(|_| failure("egress", "网络出口受限"))
}

fn client() -> Result<reqwest::Client> {
    #[cfg(test)]
    if FIXTURE.try_with(|_| ()).is_ok() {
        return Ok(crate::local_http::json_client(Duration::from_millis(800)));
    }
    // External Hub only, following the user's general proxy like hub_llm_proxy.
    #[allow(clippy::disallowed_methods)]
    let builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .user_agent(format!(
            "AgenTeam/{} ({})",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::OS
        ))
        .retry(reqwest::retry::never())
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(180));
    crate::proxy_config::build_client_with_proxy(builder).map_err(|_| failure("client", NETWORK))
}

struct Catalog {
    base: String,
    user: String,
    token: String,
    rows: Vec<Value>,
}

async fn catalog(generation: u64) -> Result<Catalog> {
    let m = manager()?;
    let status = current(&m, generation).await?;
    let user = status.user_id.ok_or(LOGIN)?;
    admit().await?;
    let (base, mut token) = m.access_token().await.map_err(token_error)?;
    let mut retried = false;
    let body = loop {
        admit().await?;
        current(&m, generation).await?;
        let response = client()?
            .get(format!("{base}/v1/me/org-plugins"))
            .bearer_auth(&token)
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| transport(e, false))?;
        let code = response.status().as_u16();
        if code != 200 {
            crate::ulog_warn!("[reach] catalog HTTP {} retried={}", code, retried);
        }
        match code {
            401 if !retried => {
                token = refresh(&m, generation, &base, &token).await?;
                retried = true;
            }
            401 => return Err(EXPIRED.into()),
            404 => break Value::Null,
            200 => {
                break response
                    .json::<Value>()
                    .await
                    .map_err(|e| transport(e, false))?
            }
            403 => return Err(DENIED.into()),
            _ => return Err(SERVICE.into()),
        }
    };
    let status = current(&m, generation).await?;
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
    Ok(catalog(generation)
        .await
        .map_err(|e| failure("catalog", &e))?
        .rows)
}

#[tauri::command]
pub async fn cmd_reach_toggle(generation: u64, team_id: String, active: bool) -> Result<()> {
    toggle(generation, team_id, active)
        .await
        .map_err(|e| failure("toggle", &e))
}

fn save(path: &std::path::Path, content: &str) -> Result<()> {
    use std::io::Write;
    let write = || -> std::io::Result<()> {
        let dir = path.parent().ok_or(std::io::ErrorKind::InvalidInput)?;
        std::fs::create_dir_all(dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        temp.write_all(content.as_bytes())?;
        temp.as_file().sync_all()?;
        temp.persist(path).map_err(|e| e.error)?;
        Ok(())
    };
    let mut retries = 0;
    loop {
        match write() {
            Ok(()) => return Ok(()),
            Err(e)
                if cfg!(windows)
                    && retries < 3
                    && (e.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(e.raw_os_error(), Some(32 | 33))) =>
            {
                retries += 1;
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                crate::ulog_warn!("[reach] save kind={:?} os={:?}", e.kind(), e.raw_os_error());
                return Err(SAVE.into());
            }
        }
    }
}

async fn toggle(generation: u64, team_id: String, active: bool) -> Result<()> {
    let m = manager()?;
    let status = current(&m, generation).await?;
    if !status.teams.iter().any(|t| t.id == team_id) {
        return Err(failure("membership", DENIED));
    }
    if active
        && !catalog(generation)
            .await?
            .rows
            .iter()
            .any(|r| r["team_id"] == team_id)
    {
        return Err(NO_ACCESS.into());
    }
    let base = status.base_url.ok_or(DENIED)?;
    let user = status.user_id.ok_or(DENIED)?;
    let path = preference(&base, &user, &team_id)?;
    let selected = preference(&base, &user, "*")?;
    current(&m, generation).await?;
    // The tool arguments never choose a billing organization. Exactly one
    // organization per account is active, independently of remembered consent.
    static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITE.lock().map_err(|_| UNAVAILABLE)?;
    if active {
        save(&path, "on")?;
        save(&selected, &team_id)?;
    } else if consent(&base, &user, &team_id).1 {
        save(&selected, "")?;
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
        401 => Err(AUTH.into()),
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
    mut still_attended: impl FnMut() -> bool,
) -> Result<Delivery> {
    let bytes = validate(action, &input)?;
    let c = catalog(generation)
        .await
        .map_err(|e| failure("forward catalog", &e))?;
    let team = input["team_id"].as_str().ok_or(DENIED)?;
    if !c.rows.iter().any(|r| {
        r["team_id"] == team
            && r["active"] == true
            && r["actions"]
                .as_array()
                .is_some_and(|a| a.iter().any(|x| x == action))
    }) {
        return Err(NO_ACCESS.into());
    }
    let m = manager()?;
    let path = format!("/v1/org-plugins/agent-reach/{action}");
    let mut token = c.token;
    let mut retried = false;
    loop {
        let nonce = uuid::Uuid::new_v4().to_string();
        let time = chrono::Utc::now().timestamp().to_string();
        let (hash, message) = canonical(&path, &time, &nonce, &bytes);
        let sig = m
            .sign_device_pop(&message)
            .await
            .map_err(|_| failure("sign", AUTH))?;
        admit().await?;
        let current_account = current(&m, generation).await.map_err(|_| REVOKED)?;
        if !still_attended()
            || !current_account.teams.iter().any(|t| t.id == team)
            || !consent(&c.base, &c.user, team).1
        {
            return Err(REVOKED.into());
        }
        let response = client()?
            .post(format!("{}{path}", c.base))
            .bearer_auth(&token)
            .header("content-type", "application/json")
            .header("X-Hub-Nonce", nonce)
            .header("X-Hub-Timestamp", time)
            .header("X-Hub-Body-SHA256", hash)
            .header("X-Hub-Device-Sig", sig)
            .body(bytes.clone())
            .send()
            .await
            .map_err(|e| transport(e, true))?;
        let code = response.status().as_u16();
        if code != 200 {
            crate::ulog_warn!("[reach] forward HTTP {} retried={}", code, retried);
        }
        // Hub rejects authentication/PoP before creating a usage event. Other
        // failures can be post-charge. Never replay an ambiguous outcome.
        if code == 401 && !retried {
            token = refresh(&m, generation, &c.base, &token).await?;
            retried = true;
            continue;
        }
        let body = if matches!(code, 200 | 429) {
            response.json().await.map_err(|e| transport(e, true))?
        } else {
            Value::Null
        };
        return delivered(code, body);
    }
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

#[derive(Default)]
struct Audit {
    generation: Option<u64>,
    tab: bool,
    bg: bool,
    unattended: bool,
    origin: Option<crate::session_activity::TurnOriginKind>,
    has_turn: bool,
    matches: bool,
    born: Option<bool>,
}

type Denial = (&'static str, &'static str);
const INVALID: Denial = ("invalid_sidecar_headers", "会话标识无效，请重新打开会话");
const RETIRED: Denial = ("sidecar_process_mismatch", "会话进程已变更，请在新回合重试");
const UNCONFIRMED: Denial = (
    "turn_unconfirmed",
    "桌面会话活动状态或当前执行回合未确认，请保持标签页打开后重试。",
);
const BACKGROUND: &str = "当前回合由后台自动续跑或非桌面渠道触发，无法调用组织付费插件；请在桌面会话标签页重新发起请求。";

fn header<'a>(h: &'a HeaderMap, key: &str) -> Option<&'a str> {
    h.get(key)?.to_str().ok().filter(|v| !v.trim().is_empty())
}

fn check_caller(
    state: &crate::sidecar::ManagedSidecarManager,
    headers: &HeaderMap,
    paid: bool,
    born: fn(&str) -> bool,
    a: &mut Audit,
) -> std::result::Result<String, Denial> {
    *a = Audit::default();
    a.generation = crate::management_api::request_sidecar_generation(headers).ok();
    let generation = a.generation.ok_or(INVALID)?;
    let sidecar = header(headers, "x-agenteam-sidecar-id").ok_or(INVALID)?;
    let session = header(headers, "x-agenteam-session-id")
        .filter(|id| !id.starts_with("pending-"))
        .ok_or(INVALID)?;
    let manager = state.lock().map_err(|_| RETIRED)?;
    let source = manager
        .resolve_session_process_source(sidecar, generation)
        .ok_or(RETIRED)?;
    if source.product_session_id != session {
        return Err(("session_id_mismatch", "会话身份已变更，请重新打开会话"));
    }
    (a.tab, a.bg, a.unattended) = manager.reach_owners(session).ok_or(RETIRED)?;
    drop(manager);
    a.origin = source.active_turn_origin;
    a.has_turn = source.active_turn_id.is_some();
    a.matches =
        a.has_turn && source.active_turn_id.as_deref() == header(headers, "x-agenteam-turn-id");
    a.born = Some(born(session));
    if a.unattended {
        return Err((
            "shared_unattended_owner",
            "当前会话正与自动化任务或后台智能体共享执行环境，已阻止组织付费插件调用。",
        ));
    }
    if !source.attended_desktop {
        return Err((
            "desktop_tab_unattended",
            "当前会话未在前台桌面标签页打开（或已切至后台），请保持该会话标签页打开后重试。",
        ));
    }
    if a.born != Some(true) {
        return Err(("session_not_born_on_desktop", BACKGROUND));
    }
    if a.origin
        .is_some_and(|o| o != crate::session_activity::TurnOriginKind::Desktop)
    {
        return Err(("non_desktop_turn_origin", BACKGROUND));
    }
    let turn = desktop_turn(
        source.attended_desktop,
        a.origin,
        source.active_turn_id,
        paid,
    )
    .ok_or(UNCONFIRMED)?;
    if paid && !a.matches {
        return Err(("turn_mismatch", UNCONFIRMED.1));
    }
    Ok(turn)
}

#[cfg(test)]
fn caller(
    state: &crate::sidecar::ManagedSidecarManager,
    headers: &HeaderMap,
    paid: bool,
    born: fn(&str) -> bool,
) -> Option<String> {
    check_caller(state, headers, paid, born, &mut Audit::default()).ok()
}

fn classify(message: String) -> Denial {
    match message.as_str() {
        LOGIN => ("account_not_signed_in", LOGIN),
        STALE => ("account_stale_generation", STALE),
        EXPIRED => ("account_expired", EXPIRED),
        NO_ACCESS => ("no_org_access", NO_ACCESS),
        REVOKED => ("post_sign_revoked", REVOKED),
        DENIED => ("hub_denied", DENIED),
        AUTH => ("hub_auth_failed", AUTH),
        NETWORK => ("hub_network_error", NETWORK),
        "网络出口受限" => ("egress_restricted", "网络出口受限"),
        "请求参数无效" => ("invalid_input", "请求参数无效"),
        PENDING => ("outcome_pending", PENDING),
        _ => ("hub_service_error", SERVICE),
    }
}

async fn dispatch(
    headers: &HeaderMap,
    action: &str,
    input: Value,
    a: &mut Audit,
) -> std::result::Result<Delivery, Denial> {
    let paid = action != "catalog";
    let state = crate::management_api::get_sidecar_state().ok_or(RETIRED)?;
    let born = crate::session_visibility::session_born_on_desktop;
    let turn = check_caller(state, headers, paid, born, a)?;
    let status = manager().map_err(classify)?.status().await;
    let team = input["team_id"]
        .as_str()
        .ok_or(("invalid_input", "请求参数无效"))?;
    let login = ("account_not_signed_in", LOGIN);
    if status.state == AccountState::NeedsRelogin {
        return Err(("account_expired", EXPIRED));
    }
    if status.state != AccountState::SignedIn {
        return Err(login);
    }
    let base = status.base_url.ok_or(login)?;
    let user = status.user_id.ok_or(login)?;
    if !status.teams.iter().any(|t| t.id == team) {
        return Err(("team_membership_denied", "当前账号不属于该组织，请刷新授权"));
    }
    if header(headers, "x-reach-scope") != Some(scope_key(&base, &user, team).as_str()) {
        return Err(("scope_mismatch", "组织已变更，请刷新授权"));
    }
    if !consent(&base, &user, team).1 {
        return Err(("plugin_not_active", "插件已停用或组织已切换，请刷新授权"));
    }
    if !paid {
        if input.as_object().is_none_or(|o| o.len() != 1) {
            return Err(("invalid_input", "请求参数无效"));
        }
        let row = catalog(status.generation)
            .await
            .map_err(classify)?
            .rows
            .into_iter()
            .find(|r| r["team_id"] == team && r["active"] == true)
            .ok_or(("no_org_access", NO_ACCESS))?;
        return Ok((StatusCode::OK, json!({"actions":row["actions"]})));
    }
    forward(status.generation, action, input, || {
        check_caller(state, headers, true, born, a).is_ok_and(|current| current == turn)
    })
    .await
    .map_err(classify)
}

fn error_status(message: &str) -> StatusCode {
    match message {
        DENIED | LOGIN | STALE | EXPIRED | NO_ACCESS => StatusCode::FORBIDDEN,
        PENDING => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::SERVICE_UNAVAILABLE,
    }
}

pub(crate) async fn handle(
    Path(action): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> (StatusCode, Json<Value>) {
    if !matches!(action.as_str(), "catalog" | "search" | "read") {
        crate::ulog_warn!("[reach] unsupported action");
        return (StatusCode::NOT_FOUND, Json(Value::Null));
    }
    let safe = |key: &str, n| {
        header(&headers, key)
            .unwrap_or_default()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(n)
            .collect::<String>()
    };
    let call_id = safe("x-reach-call-id", 64);
    let mut a = Audit::default();
    let (code, message, status, mut body) = match dispatch(&headers, &action, input, &mut a).await {
        Ok((StatusCode::OK, body)) => return (StatusCode::OK, Json(body)),
        Ok((status, body)) => ("quota_exhausted", "组织额度已用完", status, body),
        Err((code, message)) => {
            let status = match code {
                "outcome_pending" | "hub_service_error" | "hub_network_error"
                | "egress_restricted" => error_status(message),
                _ => StatusCode::FORBIDDEN,
            };
            (code, message, status, json!({}))
        }
    };
    let stage = match code {
        "post_sign_revoked" => "post_sign",
        "turn_unconfirmed" | "turn_mismatch" | "non_desktop_turn_origin" => "activity",
        "account_expired"
        | "account_not_signed_in"
        | "account_stale_generation"
        | "team_membership_denied" => "account",
        "plugin_not_active" | "scope_mismatch" | "no_org_access" => "scope",
        "egress_restricted" => "egress",
        "quota_exhausted" | "outcome_pending" | "hub_denied" | "hub_service_error"
        | "hub_network_error" | "hub_auth_failed" => {
            if action == "catalog" {
                "catalog"
            } else {
                "forward"
            }
        }
        _ => "caller",
    };
    let retry = a.tab && !a.unattended && matches!(code, "turn_unconfirmed" | "turn_mismatch");
    crate::ulog_warn!("[reach] call_id={} stage={} action={} code={} sidecar_gen={:?} has_tab={} has_bg_completion={} has_unattended_owner={} turn_origin={:?} has_turn_id={} turn_matches={} born_on_desktop={:?} session_prefix={}",
        call_id,stage,action,code,a.generation,a.tab,a.bg,a.unattended,a.origin,a.has_turn,a.matches,a.born,safe("x-agenteam-session-id",8));
    if body["message"].is_null() {
        body["message"] = json!(message);
    }
    body["code"] = json!(code);
    body["stage"] = json!(stage);
    body["call_id"] = json!(call_id);
    body["retryable_activity_sync"] = json!(retry);
    (status, Json(body))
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
                "x-agenteam-turn-id",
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
        assert!(caller(&state, &headers, true, born).is_none());
        headers.insert("x-agenteam-turn-id", "old".parse().unwrap());
        assert!(caller(&state, &headers, true, born).is_none());
        headers.insert("x-agenteam-turn-id", "desktop-turn".parse().unwrap());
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
    fn error_contract() {
        for reason in [DENIED, LOGIN, STALE, EXPIRED, NO_ACCESS] {
            assert_eq!(error_status(reason), StatusCode::FORBIDDEN);
        }
        assert_eq!(error_status(PENDING), StatusCode::GATEWAY_TIMEOUT);
        for reason in [SERVICE, NETWORK, UNAVAILABLE] {
            assert_eq!(error_status(reason), StatusCode::SERVICE_UNAVAILABLE);
        }
        assert_eq!(
            token_error(crate::hub_account::types::HubAccountError::new(
                "network",
                "Bearer SECRET"
            )),
            NETWORK
        );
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

#[cfg(test)]
mod integration {
    use super::*;
    use axum::{
        routing::{get, post},
        Router,
    };
    use std::sync::{Arc, Mutex};
    const TEAM: &str = "31f760fb-322c-4b80-a742-b28b98524648";

    type PaidCall = (String, String, Value);

    #[derive(Default)]
    struct Calls {
        catalog: Arc<Mutex<Vec<String>>>,
        paid: Arc<Mutex<Vec<PaidCall>>>,
    }

    async fn run(reject: usize, code: u16, check: impl AsyncFnOnce(u64, Calls)) {
        let calls = Calls::default();
        let gets = calls.catalog.clone();
        let posts = calls.paid.clone();
        let catalog_route = get(move |h: HeaderMap| async move {
            let mut log = gets.lock().unwrap();
            log.push(h["authorization"].to_str().unwrap().to_owned());
            if log.len() <= reject {
                return (StatusCode::UNAUTHORIZED, Json(Value::Null));
            }
            (
                StatusCode::OK,
                Json(
                    json!({"teams":[{"team_id":TEAM,"agent_reach":{"enabled":true,"daily_remaining":1,"monthly_remaining":2,"actions":["search"]}}]}),
                ),
            )
        });
        let paid_route = post(move |h: HeaderMap, Json(body): Json<Value>| async move {
            let n = {
                let mut log = posts.lock().unwrap();
                log.push((
                    h["authorization"].to_str().unwrap().to_owned(),
                    h["x-hub-nonce"].to_str().unwrap().to_owned(),
                    body,
                ));
                log.len()
            };
            if code == 0 {
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            if n == 1 && code != 0 {
                return (StatusCode::from_u16(code).unwrap(), Json(Value::Null));
            }
            (
                StatusCode::OK,
                Json(json!({"status":"success","replayed":false,"data":{}})),
            )
        });
        let app = Router::new()
            .route("/v1/me/org-plugins", catalog_route)
            .route("/v1/org-plugins/agent-reach/search", paid_route);
        let fixture = crate::hub_account::tests::Fixture::with_routes(app).await;
        fixture.seed_team(TEAM);
        let m = Arc::new(fixture.signed_in().await);
        let status = m.refresh_profile().await.unwrap();
        assert_eq!(status.teams[0].id, TEAM);
        let dir = tempfile::tempdir().unwrap();
        assert!(dir.path().starts_with(std::env::temp_dir()));
        FIXTURE
            .scope((m, dir.path().to_owned()), async {
                assert_eq!(data_dir().unwrap(), dir.path());
                check(status.generation, calls).await;
            })
            .await;
    }

    #[tokio::test]
    async fn reach_owner_matrix() {
        use crate::session_activity::{ActivityReport::Running, TurnOriginKind::*};
        use crate::sidecar::{create_sidecar_manager, SidecarOwner::*};
        async fn verify(g: u64, calls: Calls) {
            cmd_reach_toggle(g, TEAM.into(), true).await.unwrap();
            let state = create_sidecar_manager();
            let tab = Tab("t".into());
            let (generation, token) = {
                let mut m = state.lock().unwrap();
                m.insert_test_ready_frontend_sidecar("s", 32001, tab.clone());
                let generation = m.generation_for("s").unwrap();
                let token = m.test_activity_token("s");
                (generation, token)
            };
            let mut h = HeaderMap::new();
            h.insert("x-agenteam-sidecar-id", "s".parse().unwrap());
            h.insert("x-agenteam-session-id", "s".parse().unwrap());
            h.insert("x-agenteam-sidecar-generation", generation.into());
            h.insert("x-agenteam-turn-id", "turn".parse().unwrap());
            let active = |origin| {
                assert!(state.lock().unwrap().report_session_activity_with_context(
                    &token,
                    Running,
                    Some(origin),
                    Some("turn")
                ))
            };
            let check = || check_caller(&state, &h, true, |_| true, &mut Audit::default());
            let allowed = || check().is_ok();
            assert_eq!(check().unwrap_err().0, "turn_unconfirmed");
            for origin in [
                ImPrivate,
                ImGroup,
                Automation,
                SessionInbox,
                PeerReview,
                Unknown,
            ] {
                active(origin);
                assert_eq!(check().unwrap_err().0, "non_desktop_turn_origin");
            }
            active(Desktop);
            for o in [Task("a".into()), Goal("a".into()), Agent("a".into())] {
                state.lock().unwrap().add_session_owner("s", o.clone());
                assert_eq!(check().unwrap_err().0, "shared_unattended_owner");
                let _ = state.lock().unwrap().remove_session_owner("s", &o);
            }
            assert!(allowed());
            assert!(caller(&state, &h, false, |_| true).is_some());
            state
                .lock()
                .unwrap()
                .add_session_owner("s", BackgroundCompletion("s".into()));
            let _ = state.lock().unwrap().remove_session_owner("s", &tab);
            assert_eq!(check().unwrap_err().0, "desktop_tab_unattended");
            let mut old = h.clone();
            old.insert("x-agenteam-sidecar-generation", (generation + 1).into());
            assert_eq!(
                check_caller(&state, &old, true, |_| true, &mut Audit::default())
                    .unwrap_err()
                    .0,
                "sidecar_process_mismatch"
            );
            let body = json!({"team_id":TEAM,"query":"sample","client_request_id":uuid::Uuid::new_v4().to_string()});
            state.lock().unwrap().add_session_owner("s", tab.clone());
            assert!(allowed());
            let err = forward(g, "search", body, || {
                let _ = state.lock().unwrap().remove_session_owner("s", &tab);
                allowed()
            })
            .await
            .unwrap_err();
            assert!(calls.paid.lock().unwrap().is_empty());
            assert!(err.contains("未扣费"));
        }
        run(0, 200, verify).await;
    }

    #[tokio::test]
    async fn reach_scope_revoked_at_signing() {
        async fn verify(g: u64, calls: Calls) {
            let base = manager().unwrap().status().await.base_url.unwrap();
            for (key, value) in [(TEAM, "off"), ("*", "other")] {
                cmd_reach_toggle(g, TEAM.into(), true).await.unwrap();
                let body = json!({"team_id":TEAM,"query":"sample","client_request_id":uuid::Uuid::new_v4().to_string()});
                let result = forward(g, "search", body, || {
                    save(&preference(&base, "user-1", key).unwrap(), value).unwrap();
                    true
                })
                .await;
                assert_eq!(result.unwrap_err(), REVOKED);
                assert!(calls.paid.lock().unwrap().is_empty());
            }
        }
        run(0, 200, verify).await;
    }

    #[tokio::test]
    async fn toggle_refresh_and_consent() {
        run(1, 200, async |g, calls| {
            let toggle = |active| cmd_reach_toggle(g, TEAM.into(), active);
            let m = manager().unwrap();
            let status = m.status().await;
            let state = || consent(status.base_url.as_ref().unwrap(), "user-1", TEAM);
            assert_eq!(state(), (false, false));
            toggle(true).await.unwrap();
            {
                let gets = calls.catalog.lock().unwrap();
                assert_eq!(gets.len(), 2);
                assert_ne!(gets[0], gets[1]);
            }
            assert_eq!(state(), (true, true));
            toggle(false).await.unwrap();
            assert_eq!(state(), (true, false));
            toggle(true).await.unwrap();
            assert_eq!(state(), (true, true));
        })
        .await;
    }

    #[tokio::test]
    async fn repeated_rejection_stops() {
        run(3, 200, async |g, calls| {
            let error = cmd_reach_toggle(g, TEAM.into(), true).await.unwrap_err();
            assert_eq!(calls.catalog.lock().unwrap().len(), 2);
            assert_eq!(error, "登录状态已过期，请重新登录账号");
            assert!(!data_dir().unwrap().join("hub").exists());
        })
        .await;
    }

    #[tokio::test]
    async fn stale_generation_does_not_write() {
        run(0, 200, async |g, calls| {
            let error = cmd_reach_toggle(g + 1, TEAM.into(), true)
                .await
                .unwrap_err();
            assert_eq!(error, "账号状态已变更，请点击“刷新授权”后重试");
            assert!(calls.catalog.lock().unwrap().is_empty());
            assert!(!data_dir().unwrap().join("hub").exists());
        })
        .await;
    }

    #[tokio::test]
    async fn revoked_turn_cannot_replay() {
        run(0, 401, async |g, calls| {
            cmd_reach_toggle(g, TEAM.into(), true).await.unwrap();
            let body = json!({
                "team_id": TEAM,
                "client_request_id": uuid::Uuid::new_v4().to_string(),
                "query": "sample"
            });
            let attended = std::cell::Cell::new(true);
            let result = forward(g, "search", body, || attended.replace(false)).await;
            assert_eq!(result.unwrap_err(), REVOKED);
            assert_eq!(calls.paid.lock().unwrap().len(), 1);
        })
        .await;
    }

    #[tokio::test]
    async fn only_auth_rejection_can_replay_paid_action() {
        for code in [403, 500, 504, 0, 401] {
            run(0, code, async |g, calls| {
                cmd_reach_toggle(g, TEAM.into(), true).await.unwrap();
                let body = json!({
                    "team_id": TEAM,
                    "client_request_id": uuid::Uuid::new_v4().to_string(),
                    "query": "sample"
                });
                let result = forward(g, "search", body.clone(), || true).await;
                let log = calls.paid.lock().unwrap();
                if code == 401 {
                    assert_eq!(log.len(), 2);
                    assert_ne!(log[0].0, log[1].0);
                    assert_ne!(log[0].1, log[1].1);
                    assert_eq!(log[0].2, body);
                    assert_eq!(log[1].2, body);
                    assert_eq!(result.unwrap().0, StatusCode::OK);
                } else {
                    assert_eq!(log.len(), 1);
                    assert_eq!(
                        result.unwrap_err(),
                        if code == 403 { DENIED } else { PENDING }
                    );
                }
            })
            .await;
        }
    }
}
