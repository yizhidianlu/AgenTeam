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

fn preference(base: &str, user: &str, team: &str) -> Result<std::path::PathBuf> {
    let key = format!("{:x}", Sha256::digest(format!("{base}\n{user}\n{team}")));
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
        Some("on") => (true, true),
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
    let path = preference(
        &status.base_url.ok_or(DENIED)?,
        &status.user_id.ok_or(DENIED)?,
        &team_id,
    )?;
    if m.status().await.generation != generation {
        return Err(DENIED.into());
    }
    crate::task::write_atomic_text(&path, if active { "on" } else { "off" })
        .map_err(|_| "无法保存组织授权".into())
}

fn delivered(code: u16, v: Value) -> Result<Value> {
    match code {
        200 if v["replayed"] == false
            && matches!(v["status"].as_str(), Some("success" | "partial"))
            && v["data"].is_object() =>
        {
            Ok(v)
        }
        403 => Err(DENIED.into()),
        401 => Err("请检查登录、设备密钥和时钟".into()),
        429 => Err(v["message"].as_str().unwrap_or("组织额度已用完").into()),
        400 => Err("请求参数无效".into()),
        _ => Err(PENDING.into()),
    }
}

// Only a trusted desktop session adapter may call this. Never expose as a renderer command.
pub(crate) async fn forward(generation: u64, action: &str, input: Value) -> Result<Value> {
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
    if m.status().await.generation != generation || !consent(&c.base, &c.user, team).1 {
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
    delivered(code, response.json().await.unwrap_or(Value::Null))
}
#[cfg(test)]
mod tests {
    use super::*;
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
        for code in [404, 403, 429, 504] {
            assert!(delivered(code, json!({"message":"成员今日次数已用完"})).is_err());
        }
        assert_eq!(
            delivered(429, json!({"message":"成员今日次数已用完"})).unwrap_err(),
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
