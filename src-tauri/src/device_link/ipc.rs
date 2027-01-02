use super::*;
use serde::Deserialize;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    #[serde(alias = "requestId")]
    request_id: String,
    #[serde(alias = "accountGeneration")]
    account_generation: Value,
    action: Value,
}
fn id(v: &str) -> bool {
    uuid::Uuid::parse_str(v).is_ok_and(|id| id.to_string() == v)
}
pub(super) fn parse_call(body: Value, generation: u64) -> Res<Value> {
    let raw = if body
        .as_object()
        .is_some_and(|o| o.len() == 1 && o.contains_key("call"))
    {
        body["call"].clone()
    } else {
        body
    };
    let call: Call = serde_json::from_value(raw).map_err(|_| "BAD_INPUT")?;
    if !id(&call.request_id) {
        return Err("BAD_INPUT");
    }
    let a = &call.action;
    let op = a["op"].as_str().ok_or("BAD_INPUT")?;
    match &call.account_generation {
        Value::Null if op == "state" => (),
        v if v.as_u64().is_some_and(|n| (1..=MAX).contains(&n)) => {
            if v != &json!(generation) {
                return Err("ACCOUNT_GEN_STALE");
            }
        }
        _ => return Err("BAD_INPUT"),
    }
    let fields: &[&str] = match op {
        "state" | "init" | "reset" | "pickShare" | "inbox" => &[],
        "offer" => &["pairMode"],
        "claim" => &["code"],
        "decide" => &["pair", "match"],
        "revokeEdge" => &["pairingId", "edgeGen"],
        "revokeDevice" => &["deviceId"],
        "publish" | "update" | "stop" | "cancel" => &["id"],
        "openLocal" => &["exportId"],
        "list" | "fetch" if a.get("cursor").is_some() => {
            &["peer", "share", "ver", "entry", "cursor"]
        }
        "list" | "fetch" => &["peer", "share", "ver", "entry"],
        "preview_open" => &["deviceId", "shareId", "relPath", "kind"],
        "preview_open_image" => &["deviceId", "shareId", "relPath"],
        "preview_heartbeat" | "preview_close" => &["previewId"],
        "export" => &["id", "mode"],
        _ => return Err("BAD_INPUT"),
    };
    if a.as_object().is_none_or(|o| o.len() != fields.len() + 1) {
        return Err("BAD_INPUT");
    }
    for &field in fields {
        let v = &a[field];
        let ok = match field {
            "ver" | "edgeGen" => v.as_u64().is_some_and(|n| (1..=MAX).contains(&n)),
            "cursor" => v.as_u64().is_some_and(|n| n <= MAX),
            "kind" => v == "text",
            "match" => v.is_boolean(),
            "pairMode" => v == "register_device" || v == "add_edge",
            "mode" => matches!(
                v.as_str(),
                Some("ask" | "both" | "cancel" | "confirmUnmarked")
            ),
            "relPath" => v.as_str().is_some_and(|s| {
                !s.is_empty() && s.len() <= 32768 && !s.chars().any(char::is_control)
            }),
            "code" => v.as_str().is_some_and(|s| {
                let code = s.strip_prefix("dl1:").unwrap_or(s);
                (code.len() == 8 || code.len() == 9 && code.as_bytes()[4] == b'-')
                    && code.replace('-', "").len() == 8
                    && code
                        .bytes()
                        .filter(|c| *c != b'-')
                        .all(|c| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains(&c))
            }),
            _ => v.as_str().is_some_and(id),
        };
        if !ok {
            return Err("BAD_INPUT");
        }
    }
    Ok(json!({"request_id":call.request_id,"account_generation":generation,"action":a}))
}
