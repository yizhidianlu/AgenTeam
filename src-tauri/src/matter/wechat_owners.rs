use super::*;
use std::sync::Mutex;
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sender {
    sender_id: String,
    account_id: Option<String>,
    confirmed_at_ms: i64,
}
#[derive(Serialize, Deserialize)]
struct Registry {
    version: u32,
    channels: BTreeMap<String, Sender>,
}
fn load(root: &Path) -> Result<Registry, String> {
    let path = root.join("matters/confirmed-senders.json");
    if !path.try_exists().map_err(err)? {
        return Ok(Registry {
            version: 1,
            channels: BTreeMap::new(),
        });
    }
    let reg: Registry = serde_json::from_slice(&std::fs::read(path).map_err(err)?).map_err(err)?;
    if reg.version != 1 {
        return Err("Unsupported sender registry".into());
    }
    Ok(reg)
}
fn valid(id: &str) -> bool {
    !id.trim().is_empty() && id.trim() == id && !id.chars().any(char::is_control)
}
pub(crate) fn verified(
    root: &Path,
    channel: &str,
    sender: &str,
    account: Option<&str>,
) -> Result<bool, String> {
    let _guard = LOCK.lock().map_err(err)?;
    let reg = load(root)?;
    let Some(saved) = reg.channels.get(channel) else {
        return Ok(false);
    };
    if !valid(sender)
        || saved.sender_id != sender
        || saved
            .account_id
            .as_deref()
            .zip(account)
            .is_some_and(|(a, b)| !a.is_empty() && !b.is_empty() && a != b)
    {
        return Err("Unverified sender".into());
    }
    Ok(true)
}
fn channels(root: &Path) -> Result<Vec<String>, String> {
    let cfg = crate::config_io::read_config_json(&root.join("config.json")).map_err(err)?;
    let all = cfg["imBotConfigs"].as_array().into_iter().flatten().chain(
        cfg["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .flat_map(|a| a["channels"].as_array().into_iter().flatten()),
    );
    let mut ids = Vec::new();
    for ch in all {
        let Some(id) = ch["id"].as_str() else {
            continue;
        };
        if valid(id)
            && ch
                .get("type")
                .or_else(|| ch.get("platform"))
                .and_then(Value::as_str)
                .is_some_and(|p| p.starts_with("openclaw:") && p.contains("weixin"))
        {
            if ids.iter().any(|v| v == id) {
                return Err("Duplicate WeChat channel".into());
            }
            ids.push(id.to_owned());
        }
    }
    Ok(ids)
}
pub(crate) fn list(root: &Path) -> Result<Value, String> {
    let _guard = LOCK.lock().map_err(err)?;
    let reg = load(root)?;
    Ok(Value::Array(channels(root)?.into_iter().map(|id|json!({"channelId":id,"confirmed":reg.channels.get(&id),"candidates":crate::management_api::matter::wechat_candidates(&id)})).collect()))
}
pub(crate) fn change(
    root: &Path,
    id: String,
    sender: Option<(String, Option<String>)>,
) -> Result<(), String> {
    let _guard = LOCK.lock().map_err(err)?;
    let mut reg = load(root)?;
    if let Some((sender_id, account_id)) = sender {
        if !channels(root)?.contains(&id)
            || !valid(&sender_id)
            || account_id.as_deref().is_some_and(|s| !valid(s))
        {
            return Err("Invalid sender or channel".into());
        }
        reg.channels.insert(
            id,
            Sender {
                sender_id,
                account_id,
                confirmed_at_ms: now(),
            },
        );
    } else {
        reg.channels.remove(&id);
    }
    std::fs::create_dir_all(root.join("matters")).map_err(err)?;
    crate::task::write_atomic_text(
        &root.join("matters/confirmed-senders.json"),
        &serde_json::to_string(&reg).map_err(err)?,
    )
}
