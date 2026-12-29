use super::*;
use base64::Engine;
use std::io::{Cursor, Read};

pub(super) const MAX_FILE_DECOMPRESSED_BYTES: usize = 16 * 1024 * 1024;
pub(super) const MAX_TOTAL_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;
pub(super) const MAX_ZIP_ENTRIES: usize = 2048;
pub(super) const MAX_LOCAL_FILE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ParsedMessage {
    pub id: String,
    pub role: String,
    pub text: String,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ParsedConversation {
    pub platform: String,
    pub external_id: String,
    pub title: String,
    pub started_at_ms: i64,
    pub updated_at_ms: i64,
    pub messages: Vec<ParsedMessage>,
}

/// Structured import diagnostic. MUST NEVER include any raw user text snippet.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportDiagnostic {
    pub code: String,
    pub file_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_index: Option<usize>,
    pub reason: String,
}

#[derive(Debug, Default)]
pub(super) struct ParseBatchResult {
    pub conversations: Vec<ParsedConversation>,
    pub diagnostics: Vec<ImportDiagnostic>,
}

fn diag(
    code: &str,
    file_name: &str,
    item_index: Option<usize>,
    reason: &str,
) -> ImportDiagnostic {
    ImportDiagnostic {
        code: code.to_owned(),
        file_name: file_name.to_owned(),
        item_index,
        reason: reason.to_owned(),
    }
}

fn parse_timestamp_ms(v: &Value) -> i64 {
    if let Some(n) = v.as_i64() {
        return if n > 10_000_000_000 { n } else { n.saturating_mul(1000) };
    }
    if let Some(f) = v.as_f64() {
        if f.is_finite() && f > 0.0 {
            return if f > 10_000_000_000.0 {
                f as i64
            } else {
                (f * 1000.0) as i64
            };
        }
    }
    if let Some(s) = v.as_str() {
        if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s.trim()) {
            return dt.timestamp_millis();
        }
        if let Ok(d) = chrono::NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d") {
            if let Some(dt) = d.and_hms_opt(0, 0, 0) {
                return dt.and_utc().timestamp_millis();
            }
        }
    }
    0
}

fn stable_conv_id(platform: &str, title: &str, messages: &[ParsedMessage]) -> String {
    let first = messages
        .first()
        .map(|m| m.text.trim())
        .unwrap_or_default();
    let raw = format!(
        "{}|{}|{}",
        platform.to_lowercase(),
        title.trim().to_lowercase(),
        first.chars().take(128).collect::<String>().to_lowercase()
    );
    format!("hash_{}", &team_files::sha(&raw)[..24])
}

fn stable_msg_id(index: usize, role: &str, text: &str) -> String {
    let norm = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    format!("m_{}_{}", index, &team_files::sha(&format!("{role}:{norm}"))[..16])
}

fn extract_chatgpt_content(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_owned();
    }
    if let Some(parts) = content.get("parts").and_then(Value::as_array) {
        let mut out = Vec::new();
        for part in parts {
            match part {
                Value::String(s) => {
                    if !s.trim().is_empty() {
                        out.push(s.clone());
                    }
                }
                Value::Object(map) => {
                    if let Some(text) = map.get("text").and_then(Value::as_str) {
                        if !text.trim().is_empty() {
                            out.push(text.to_owned());
                        }
                    } else if map.contains_key("asset_pointer")
                        || map.contains_key("image_url")
                        || map
                            .get("content_type")
                            .and_then(Value::as_str)
                            .is_some_and(|t| t.contains("image"))
                    {
                        let name = map
                            .get("name")
                            .or_else(|| map.get("filename"))
                            .and_then(Value::as_str)
                            .unwrap_or("image");
                        out.push(format!("[图片: {name}]"));
                    } else if let Some(name) = map
                        .get("name")
                        .or_else(|| map.get("filename"))
                        .and_then(Value::as_str)
                    {
                        out.push(format!("[附件: {name}]"));
                    }
                }
                _ => {}
            }
        }
        return out.join("\n");
    }
    if let Some(text) = content.get("text").and_then(Value::as_str) {
        return text.to_owned();
    }
    String::new()
}

fn parse_chatgpt_conversation(
    item: &Value,
    file_name: &str,
    item_index: usize,
    diagnostics: &mut Vec<ImportDiagnostic>,
) -> Option<ParsedConversation> {
    let mapping = item.get("mapping")?.as_object()?;
    let title = item
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or("Untitled ChatGPT Conversation")
        .trim()
        .to_owned();
    let started_at_ms = parse_timestamp_ms(&item["create_time"]);
    let updated_at_ms = parse_timestamp_ms(&item["update_time"]).max(started_at_ms);

    // Rebuild tree purely from `parent` pointers (children & current_node may be missing).
    let mut children_map: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut roots: Vec<String> = Vec::new();
    for (node_id, node) in mapping {
        let parent_id = node
            .get("parent")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty() && mapping.contains_key(*p));
        if let Some(p) = parent_id {
            children_map.entry(p.to_owned()).or_default().push(node_id.clone());
        } else {
            roots.push(node_id.clone());
        }
    }
    // Sort roots and child lists deterministically by create_time then node_id
    let node_order_key = |nid: &str| -> (i64, String) {
        let ts = mapping
            .get(nid)
            .and_then(|n| n.get("message"))
            .map(|m| parse_timestamp_ms(&m["create_time"]))
            .unwrap_or(0);
        (ts, nid.to_owned())
    };
    roots.sort_by_key(|id| node_order_key(id));
    for kids in children_map.values_mut() {
        kids.sort_by_key(|id| node_order_key(id));
    }

    // If every node is in a cycle (no roots), still deterministically traverse with visited guard.
    if roots.is_empty() && !mapping.is_empty() {
        diagnostics.push(diag(
            "cycle_detected",
            file_name,
            Some(item_index),
            "conversation mapping had no root node; fell back to deterministic traversal",
        ));
        let mut all_ids: Vec<String> = mapping.keys().cloned().collect();
        all_ids.sort_by_key(|id| node_order_key(id));
        roots = all_ids;
    }

    let mut visited: BTreeSet<String> = BTreeSet::new();
    let mut ordered_nodes: Vec<String> = Vec::new();
    let mut stack: Vec<String> = roots.into_iter().rev().collect();
    while let Some(nid) = stack.pop() {
        if !visited.insert(nid.clone()) {
            continue;
        }
        ordered_nodes.push(nid.clone());
        if let Some(kids) = children_map.get(&nid) {
            for kid in kids.iter().rev() {
                if !visited.contains(kid) {
                    stack.push(kid.clone());
                }
            }
        }
    }
    // Also pick up any disconnected cycle components not reached from roots
    if visited.len() < mapping.len() {
        let mut remaining: Vec<String> = mapping
            .keys()
            .filter(|k| !visited.contains(*k))
            .cloned()
            .collect();
        remaining.sort_by_key(|id| node_order_key(id));
        if !remaining.is_empty() {
            diagnostics.push(diag(
                "cycle_detected",
                file_name,
                Some(item_index),
                "disconnected cycle nodes detected in mapping; truncated safely",
            ));
            for nid in remaining {
                if visited.insert(nid.clone()) {
                    ordered_nodes.push(nid);
                }
            }
        }
    }

    let mut messages = Vec::new();
    for nid in ordered_nodes {
        let Some(node) = mapping.get(&nid) else {
            continue;
        };
        let Some(msg) = node.get("message").filter(|m| m.is_object()) else {
            continue;
        };
        let role = msg
            .get("author")
            .and_then(|a| a.get("role"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_lowercase();
        let text = extract_chatgpt_content(&msg["content"]);
        let hidden = msg
            .get("metadata")
            .and_then(|m| m.get("is_visually_hidden_from_conversation"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if hidden || (role == "system" && text.trim().is_empty()) || text.trim().is_empty() {
            continue;
        }
        let created_at_ms = parse_timestamp_ms(&msg["create_time"]);
        let msg_id = msg
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| stable_msg_id(messages.len(), &role, &text));
        messages.push(ParsedMessage {
            id: msg_id,
            role,
            text,
            created_at_ms,
        });
    }

    if messages.is_empty() {
        return None;
    }
    let external_id = item
        .get("id")
        .or_else(|| item.get("conversation_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| stable_conv_id("chatgpt", &title, &messages));
    let min_ts = messages
        .iter()
        .map(|m| m.created_at_ms)
        .filter(|&t| t > 0)
        .min()
        .unwrap_or(0);
    let max_ts = messages
        .iter()
        .map(|m| m.created_at_ms)
        .max()
        .unwrap_or(0);
    Some(ParsedConversation {
        platform: "chatgpt".into(),
        external_id,
        title: if title.is_empty() {
            "ChatGPT Conversation".into()
        } else {
            title
        },
        started_at_ms: if started_at_ms > 0 { started_at_ms } else { min_ts },
        updated_at_ms: updated_at_ms.max(max_ts),
        messages,
    })
}

fn extract_claude_message_text(msg: &Value) -> String {
    if let Some(s) = msg.get("text").and_then(Value::as_str) {
        if !s.trim().is_empty() {
            return s.to_owned();
        }
    }
    if let Some(arr) = msg.get("content").and_then(Value::as_array) {
        let mut out = Vec::new();
        for part in arr {
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                if !text.trim().is_empty() {
                    out.push(text.to_owned());
                }
            } else if let Some(s) = part.as_str() {
                if !s.trim().is_empty() {
                    out.push(s.to_owned());
                }
            }
        }
        return out.join("\n");
    }
    String::new()
}

fn parse_claude_conversation(
    item: &Value,
    file_name: &str,
    item_index: usize,
    diagnostics: &mut Vec<ImportDiagnostic>,
) -> Option<ParsedConversation> {
    let raw_msgs = item.get("chat_messages")?.as_array()?;
    let title = item
        .get("name")
        .or_else(|| item.get("title"))
        .and_then(Value::as_str)
        .unwrap_or("Untitled Claude Conversation")
        .trim()
        .to_owned();
    let started_at_ms = parse_timestamp_ms(&item["created_at"]);
    let updated_at_ms = parse_timestamp_ms(&item["updated_at"]).max(started_at_ms);

    // Order by parent_message_uuid if present, with visited cycle guard
    let mut id_to_idx: BTreeMap<String, usize> = BTreeMap::new();
    for (idx, m) in raw_msgs.iter().enumerate() {
        if let Some(u) = m.get("uuid").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            id_to_idx.insert(u.to_owned(), idx);
        }
    }
    let has_parent_links = raw_msgs.iter().any(|m| {
        m.get("parent_message_uuid")
            .and_then(Value::as_str)
            .is_some_and(|p| id_to_idx.contains_key(p))
    });

    let ordered_indices: Vec<usize> = if has_parent_links {
        let mut children: BTreeMap<usize, Vec<usize>> = BTreeMap::new();
        let mut roots: Vec<usize> = Vec::new();
        for (idx, m) in raw_msgs.iter().enumerate() {
            if let Some(parent_idx) = m
                .get("parent_message_uuid")
                .and_then(Value::as_str)
                .and_then(|p| id_to_idx.get(p).copied())
            {
                children.entry(parent_idx).or_default().push(idx);
            } else {
                roots.push(idx);
            }
        }
        let mut visited = BTreeSet::new();
        let mut out = Vec::new();
        let mut stack: Vec<usize> = roots.into_iter().rev().collect();
        while let Some(idx) = stack.pop() {
            if !visited.insert(idx) {
                continue;
            }
            out.push(idx);
            if let Some(kids) = children.get(&idx) {
                for &k in kids.iter().rev() {
                    if !visited.contains(&k) {
                        stack.push(k);
                    }
                }
            }
        }
        if visited.len() < raw_msgs.len() {
            diagnostics.push(diag(
                "cycle_detected",
                file_name,
                Some(item_index),
                "claude parent_message_uuid cycle detected; appended remaining messages safely",
            ));
            for idx in 0..raw_msgs.len() {
                if visited.insert(idx) {
                    out.push(idx);
                }
            }
        }
        out
    } else {
        (0..raw_msgs.len()).collect()
    };

    let mut messages = Vec::new();
    for idx in ordered_indices {
        let m = &raw_msgs[idx];
        let sender = m
            .get("sender")
            .or_else(|| m.get("role"))
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_lowercase();
        let role = match sender.as_str() {
            "human" | "user" => "user".to_owned(),
            "assistant" | "ai" => "assistant".to_owned(),
            other => other.to_owned(),
        };
        let text = extract_claude_message_text(m);
        if text.trim().is_empty() {
            continue;
        }
        let created_at_ms = parse_timestamp_ms(&m["created_at"]);
        let id = m
            .get("uuid")
            .or_else(|| m.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| stable_msg_id(messages.len(), &role, &text));
        messages.push(ParsedMessage {
            id,
            role,
            text,
            created_at_ms,
        });
    }
    if messages.is_empty() {
        return None;
    }
    let external_id = item
        .get("uuid")
        .or_else(|| item.get("id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| stable_conv_id("claude", &title, &messages));
    Some(ParsedConversation {
        platform: "claude".into(),
        external_id,
        title: if title.is_empty() {
            "Claude Conversation".into()
        } else {
            title
        },
        started_at_ms,
        updated_at_ms,
        messages,
    })
}

fn parse_markdown_role_header(line: &str) -> Option<(String, Option<String>)> {
    let trimmed = line.trim();
    if trimmed.starts_with('#') {
        let heading = trimmed.trim_start_matches('#').trim();
        let lower = heading.to_lowercase();
        if matches!(
            lower.as_str(),
            "user" | "human" | "me" | "prompt" | "用户" | "我"
        ) || lower.starts_with("user ")
            || lower.starts_with("human ")
        {
            return Some(("user".into(), None));
        }
        if matches!(
            lower.as_str(),
            "assistant" | "ai" | "chatgpt" | "claude" | "deepseek" | "gemini" | "助手"
        ) || lower.starts_with("assistant ")
            || lower.starts_with("ai ")
        {
            return Some(("assistant".into(), None));
        }
    }
    for (prefix, role) in [
        ("**User**:", "user"),
        ("**User**：", "user"),
        ("**Human**:", "user"),
        ("**Human**：", "user"),
        ("**Assistant**:", "assistant"),
        ("**Assistant**：", "assistant"),
        ("**AI**:", "assistant"),
        ("**AI**：", "assistant"),
        ("User:", "user"),
        ("Assistant:", "assistant"),
    ] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let inline = rest.trim();
            return Some((
                role.into(),
                (!inline.is_empty()).then(|| inline.to_owned()),
            ));
        }
    }
    None
}

fn parse_chat_memo_markdown(
    file_name: &str,
    raw: &str,
    default_platform: Option<&str>,
) -> Option<ParsedConversation> {
    let text = raw.trim_start_matches('\u{feff}');
    let mut title = String::new();
    let mut platform = default_platform.unwrap_or("chat_memo").to_lowercase();
    let mut external_id = String::new();
    let mut started_at_ms: i64 = 0;
    let mut body = text;

    if let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) {
        if let Some(end_idx) = rest.find("\n---").or_else(|| rest.find("\r\n---")) {
            let fm_str = &rest[..end_idx];
            if let Ok(fm) = serde_yaml::from_str::<serde_json::Value>(fm_str) {
                if let Some(t) = fm.get("title").and_then(Value::as_str) {
                    title = t.trim().to_owned();
                }
                if let Some(p) = fm
                    .get("platform")
                    .or_else(|| fm.get("source"))
                    .and_then(Value::as_str)
                {
                    if !p.trim().is_empty() {
                        platform = p.trim().to_lowercase();
                    }
                }
                if let Some(id) = fm
                    .get("id")
                    .or_else(|| fm.get("conversation_id"))
                    .and_then(Value::as_str)
                {
                    external_id = id.trim().to_owned();
                }
                let ts = parse_timestamp_ms(&fm["created_at"])
                    .max(parse_timestamp_ms(&fm["date"]));
                if ts > 0 {
                    started_at_ms = ts;
                }
            }
            let after_marker = &rest[end_idx..];
            if let Some(nl) = after_marker.find('\n') {
                let after_sep = &after_marker[nl + 1..];
                if let Some(nl2) = after_sep.find('\n') {
                    body = &after_sep[nl2 + 1..];
                } else {
                    body = "";
                }
            }
        }
    }

    let mut in_fence = false;
    let mut fence_char = '`';
    let mut current_role: Option<String> = None;
    let mut current_lines: Vec<String> = Vec::new();
    let mut messages: Vec<ParsedMessage> = Vec::new();

    let flush = |role_opt: &mut Option<String>,
                 lines: &mut Vec<String>,
                 out: &mut Vec<ParsedMessage>| {
        if let Some(role) = role_opt.take() {
            let joined = lines.join("\n").trim().to_owned();
            lines.clear();
            if !joined.is_empty() {
                let id = stable_msg_id(out.len(), &role, &joined);
                out.push(ParsedMessage {
                    id,
                    role,
                    text: joined,
                    created_at_ms: started_at_ms,
                });
            }
        } else {
            lines.clear();
        }
    };

    for line in body.lines() {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            let ch = trimmed.chars().next().unwrap_or('`');
            if !in_fence {
                in_fence = true;
                fence_char = ch;
            } else if ch == fence_char {
                in_fence = false;
            }
            if current_role.is_some() {
                current_lines.push(line.to_owned());
            }
            continue;
        }
        if !in_fence {
            if title.is_empty() && trimmed.starts_with("# ") {
                title = trimmed.trim_start_matches("# ").trim().to_owned();
                continue;
            }
            if let Some((role, inline)) = parse_markdown_role_header(line) {
                flush(&mut current_role, &mut current_lines, &mut messages);
                current_role = Some(role);
                if let Some(first) = inline {
                    current_lines.push(first);
                }
                continue;
            }
        }
        if current_role.is_some() {
            current_lines.push(line.to_owned());
        }
    }
    flush(&mut current_role, &mut current_lines, &mut messages);

    // Fallback: Claude Memory markdown or plain markdown without role headers
    if messages.is_empty() {
        let trimmed = body.trim();
        if !trimmed.is_empty() {
            let id = stable_msg_id(0, "user", trimmed);
            messages.push(ParsedMessage {
                id,
                role: "user".into(),
                text: trimmed.to_owned(),
                created_at_ms: started_at_ms,
            });
        }
    }
    if messages.is_empty() {
        return None;
    }
    if title.is_empty() {
        title = Path::new(file_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Imported Markdown")
            .to_owned();
    }
    if external_id.is_empty() {
        external_id = stable_conv_id(&platform, &title, &messages);
    }
    Some(ParsedConversation {
        platform,
        external_id,
        title,
        started_at_ms,
        updated_at_ms: started_at_ms,
        messages,
    })
}

fn parse_json_bytes(
    file_name: &str,
    data: &[u8],
    default_platform: Option<&str>,
    out: &mut ParseBatchResult,
) {
    let Ok(text) = std::str::from_utf8(data) else {
        out.diagnostics.push(diag(
            "invalid_utf8",
            file_name,
            None,
            "json file is not valid UTF-8",
        ));
        return;
    };
    let text = text.trim_start_matches('\u{feff}');
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        out.diagnostics.push(diag(
            "corrupt_json",
            file_name,
            None,
            "failed to parse json shard",
        ));
        return;
    };

    // Ignore export_manifest.json metadata file gracefully
    if file_name.ends_with("export_manifest.json") || value.get("export_manifest").is_some() {
        return;
    }

    let items: Vec<&Value> = match &value {
        Value::Array(arr) => arr.iter().collect(),
        Value::Object(map) => {
            if let Some(arr) = map.get("conversations").and_then(Value::as_array) {
                arr.iter().collect()
            } else if map.contains_key("mapping") || map.contains_key("chat_messages") {
                vec![&value]
            } else {
                out.diagnostics.push(diag(
                    "unsupported_json_shape",
                    file_name,
                    None,
                    "json object did not match ChatGPT or Claude conversation schema",
                ));
                return;
            }
        }
        _ => {
            out.diagnostics.push(diag(
                "unsupported_json_shape",
                file_name,
                None,
                "json root must be array or object",
            ));
            return;
        }
    };

    for (idx, item) in items.into_iter().enumerate() {
        if !item.is_object() {
            out.diagnostics.push(diag(
                "invalid_conversation_item",
                file_name,
                Some(idx),
                "conversation entry is not a json object",
            ));
            continue;
        }
        let parsed = if item.get("mapping").is_some() {
            parse_chatgpt_conversation(item, file_name, idx, &mut out.diagnostics)
        } else if item.get("chat_messages").is_some() {
            parse_claude_conversation(item, file_name, idx, &mut out.diagnostics)
        } else {
            out.diagnostics.push(diag(
                "unknown_conversation_schema",
                file_name,
                Some(idx),
                "conversation entry missing mapping and chat_messages",
            ));
            None
        };
        if let Some(mut conv) = parsed {
            if let Some(p) = default_platform.filter(|s| !s.trim().is_empty()) {
                if conv.platform.is_empty() {
                    conv.platform = p.to_lowercase();
                }
            }
            out.conversations.push(conv);
        }
    }
}

fn validate_zip_entry_name(name: &str) -> StoreResult<()> {
    if name.is_empty()
        || name.starts_with(['/', '\\'])
        || name.contains([':', '\0'])
        || name.split(['/', '\\']).any(|p| p == "..")
    {
        return Err(KbInvalidInput);
    }
    Ok(())
}

fn parse_zip_bytes(
    data: &[u8],
    depth: u8,
    total_bytes: &mut usize,
    total_entries: &mut usize,
    default_platform: Option<&str>,
    out: &mut ParseBatchResult,
) -> StoreResult<()> {
    let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(|_| KbInvalidInput)?;
    if zip.len() > MAX_ZIP_ENTRIES || total_entries.saturating_add(zip.len()) > MAX_ZIP_ENTRIES {
        return Err(KbLimitExceeded);
    }
    *total_entries = total_entries.saturating_add(zip.len());

    // First pass: collect safe entries in memory (bounded) so manifest ordering can be respected.
    let mut extracted_files: Vec<(String, Vec<u8>)> = Vec::new();
    for i in 0..zip.len() {
        let mut file = zip.by_index(i).map_err(|_| KbInvalidInput)?;
        let raw_name = file.name().to_owned();
        validate_zip_entry_name(&raw_name)?;
        if file
            .unix_mode()
            .is_some_and(|m| m & 0o170000 == 0o120000)
        {
            return Err(KbInvalidInput);
        }
        if file.is_dir() {
            continue;
        }
        if file.size() > MAX_FILE_DECOMPRESSED_BYTES as u64 {
            return Err(KbLimitExceeded);
        }
        let lower = raw_name.to_lowercase();
        // Ignore chat.html / html files completely (never render or execute)
        if lower.ends_with(".html") || lower.ends_with(".htm") {
            continue;
        }
        if !(lower.ends_with(".json")
            || lower.ends_with(".md")
            || lower.ends_with(".txt")
            || lower.ends_with(".zip"))
        {
            continue;
        }
        let mut buf = Vec::new();
        (&mut file)
            .take(MAX_FILE_DECOMPRESSED_BYTES as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(|_| KbInvalidInput)?;
        if buf.len() > MAX_FILE_DECOMPRESSED_BYTES {
            return Err(KbLimitExceeded);
        }
        *total_bytes = total_bytes.saturating_add(buf.len());
        if *total_bytes > MAX_TOTAL_DECOMPRESSED_BYTES {
            return Err(KbLimitExceeded);
        }
        let compressed = file.compressed_size();
        if (!buf.is_empty() && compressed == 0)
            || (buf.len() > 65_536 && (buf.len() as u64) > compressed.saturating_mul(100))
        {
            return Err(KbLimitExceeded);
        }
        extracted_files.push((raw_name, buf));
    }

    // Check export_manifest.json if present for shard ordering hints
    let mut manifest_shards: Vec<String> = Vec::new();
    for (name, buf) in &extracted_files {
        if name.to_lowercase().ends_with("export_manifest.json") {
            if let Ok(v) = serde_json::from_slice::<Value>(buf) {
                if let Some(arr) = v
                    .get("conversation_files")
                    .or_else(|| v.get("shards"))
                    .and_then(Value::as_array)
                {
                    for s in arr.iter().filter_map(Value::as_str) {
                        manifest_shards.push(s.to_lowercase());
                    }
                }
            }
        }
    }
    if !manifest_shards.is_empty() {
        extracted_files.sort_by_key(|(name, _)| {
            let lower = name.to_lowercase();
            manifest_shards
                .iter()
                .position(|m| lower.ends_with(m))
                .unwrap_or(usize::MAX)
        });
    } else {
        extracted_files.sort_by(|a, b| a.0.cmp(&b.0));
    }

    for (name, buf) in extracted_files {
        let lower = name.to_lowercase();
        if lower.ends_with(".zip") {
            if depth < 1 {
                parse_zip_bytes(
                    &buf,
                    depth + 1,
                    total_bytes,
                    total_entries,
                    default_platform,
                    out,
                )?;
            } else {
                out.diagnostics.push(diag(
                    "nested_zip_depth_exceeded",
                    &name,
                    None,
                    "ignored zip nested deeper than one level",
                ));
            }
        } else if lower.ends_with(".json") {
            parse_json_bytes(&name, &buf, default_platform, out);
        } else if lower.ends_with(".md") || lower.ends_with(".txt") {
            match std::str::from_utf8(&buf) {
                Ok(text) => {
                    let hint = if lower.contains("claude") {
                        Some("claude")
                    } else {
                        default_platform
                    };
                    if let Some(conv) = parse_chat_memo_markdown(&name, text, hint) {
                        out.conversations.push(conv);
                    }
                }
                Err(_) => {
                    out.diagnostics.push(diag(
                        "invalid_utf8",
                        &name,
                        None,
                        "markdown file is not valid UTF-8",
                    ));
                }
            }
        }
    }
    Ok(())
}

pub(super) fn parse_import_request(req: &Value) -> StoreResult<ParseBatchResult> {
    let default_platform = req["platform"].as_str();
    let mut out = ParseBatchResult::default();
    let mut total_bytes = 0usize;
    let mut total_entries = 0usize;

    if let Some(path_val) = req.get("filePath").filter(|v| !v.is_null()) {
        let path_str = path_val.as_str().ok_or(KbInvalidInput)?;
        let path = Path::new(path_str);
        let ext = path
            .extension()
            .and_then(|v| v.to_str())
            .ok_or(KbInvalidInput)?
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "json" | "zip" | "md" | "txt") {
            return Err(KbInvalidInput);
        }
        let meta = fs::symlink_metadata(path).map_err(|_| KbInvalidInput)?;
        if metadata_is_link_like(&meta) || !meta.is_file() {
            return Err(KbInvalidInput);
        }
        if meta.len() > MAX_LOCAL_FILE_BYTES {
            return Err(KbLimitExceeded);
        }
        let file = crate::workspace_files::path_safety::open_regular_file_no_follow(
            path,
            "external archive import",
        )
        .map_err(|_| KbInvalidInput)?;
        let mut data = Vec::new();
        file.take(MAX_LOCAL_FILE_BYTES + 1)
            .read_to_end(&mut data)
            .map_err(|_| KbInvalidInput)?;
        if data.len() as u64 > MAX_LOCAL_FILE_BYTES {
            return Err(KbLimitExceeded);
        }
        let fname = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("import");
        match ext.as_str() {
            "zip" => parse_zip_bytes(
                &data,
                0,
                &mut total_bytes,
                &mut total_entries,
                default_platform,
                &mut out,
            )?,
            "json" => parse_json_bytes(fname, &data, default_platform, &mut out),
            _ => match std::str::from_utf8(&data) {
                Ok(text) => {
                    if let Some(conv) = parse_chat_memo_markdown(fname, text, default_platform) {
                        out.conversations.push(conv);
                    }
                }
                Err(_) => out.diagnostics.push(diag(
                    "invalid_utf8",
                    fname,
                    None,
                    "text file is not valid UTF-8",
                )),
            },
        }
        return Ok(out);
    }

    if let Some(encoded) = req["zipBase64"].as_str() {
        if encoded.len() > 64 * 1024 * 1024 {
            return Err(KbLimitExceeded);
        }
        let data = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .map_err(|_| KbInvalidInput)?;
        parse_zip_bytes(
            &data,
            0,
            &mut total_bytes,
            &mut total_entries,
            default_platform,
            &mut out,
        )?;
        return Ok(out);
    }

    if let Some(text) = req["text"].as_str() {
        if text.len() > MAX_FILE_DECOMPRESSED_BYTES {
            return Err(KbLimitExceeded);
        }
        if req["format"] == "json" {
            parse_json_bytes("input.json", text.as_bytes(), default_platform, &mut out);
        } else if let Some(conv) = parse_chat_memo_markdown("input.md", text, default_platform) {
            out.conversations.push(conv);
        }
        return Ok(out);
    }

    Err(KbInvalidInput)
}
