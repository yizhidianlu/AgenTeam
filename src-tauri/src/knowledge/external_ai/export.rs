use super::archive::{ensure_vault_unlocked, load_manifest, read_decrypted_conversation};
use super::*;

pub(super) const EXPORT_SCHEMA_VERSION: &str = "agenteam.memory.export.v1";

pub(super) fn export_memories(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    let format = req["format"].as_str().unwrap_or("markdown");
    if !matches!(format, "markdown" | "prompt" | "json") {
        return Err(KbInvalidInput);
    }
    let owner_filter = req["owner"].as_str().unwrap_or("all");
    let explicit_ids: Option<BTreeSet<String>> = req.get("ids").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    });
    let include_raw_chats = req["includeRawChats"] == true;
    let include_raw_mail = req["includeRawMail"] == true;
    let requested_archive_ids: Vec<String> = req
        .get("archiveIds")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();

    if include_raw_chats {
        ensure_vault_unlocked()?;
    }

    store.locked(|f, _| {
        let mut rows = federation::all(f)?;
        let catalog = f.snapshot()?;

        if owner_filter != "all" {
            let valid = team_files::owner(f, Some(owner_filter))?;
            rows.retain(|r| r["owner"].as_str() == Some(valid.as_str()));
        }
        if let Some(ids) = &explicit_ids {
            rows.retain(|r| r["id"].as_str().is_some_and(|id| ids.contains(id)));
        }
        if !include_raw_mail {
            rows.retain(|r| r["feed"].as_str() != Some("mail"));
        }

        let mut excluded_sensitive = 0usize;
        let mut redacted_count = 0usize;
        let mut export_items: Vec<Value> = Vec::new();
        for row in rows {
            let id = row["id"].as_str().unwrap_or_default();
            let is_sensitive = catalog
                .entries
                .get(id)
                .is_some_and(|e| e.sensitivity == Sensitivity::Sensitive);
            if format == "prompt" && is_sensitive {
                excluded_sensitive += 1;
                continue;
            }
            let raw_text = row["text"].as_str().unwrap_or_default();
            let text = if format == "prompt" {
                let projected = crate::privacy::project(raw_text);
                if projected != raw_text {
                    redacted_count += 1;
                }
                projected
            } else {
                raw_text.to_owned()
            };
            export_items.push(json!({
                "id": id,
                "origin": row["origin"],
                "owner": row["owner"],
                "teamName": row["teamName"],
                "category": row["category"],
                "title": row["title"],
                "text": text,
                "feed": row["feed"],
                "locked": row["locked"],
                "evidenceRefs": row["evidenceRefs"],
            }));
        }

        let mut raw_chats: Vec<Value> = Vec::new();
        if include_raw_chats {
            ensure_vault_unlocked()?;
            let manifest = load_manifest(f)?;
            let ids_to_export: Vec<String> = if requested_archive_ids.is_empty() {
                manifest.conversations.keys().cloned().collect()
            } else {
                requested_archive_ids
            };
            for aid in ids_to_export {
                if let Some(entry) = manifest.conversations.get(&aid) {
                    let (raw_title, msgs) = read_decrypted_conversation(f, entry)?;
                    raw_chats.push(json!({
                        "archiveId": entry.archive_id,
                        "platform": entry.platform,
                        "title": raw_title,
                        "startedAtMs": entry.started_at_ms,
                        "messages": msgs,
                    }));
                }
            }
        }

        let exported_at_ms = Utc::now().timestamp_millis();
        match format {
            "json" => {
                let mut bundle = json!({
                    "schemaVersion": EXPORT_SCHEMA_VERSION,
                    "exportedAtMs": exported_at_ms,
                    "owner": owner_filter,
                    "includeRawChats": include_raw_chats,
                    "includeRawMail": include_raw_mail,
                    "items": export_items,
                });
                if include_raw_chats {
                    bundle["rawChats"] = json!(raw_chats);
                }
                let content = serde_json::to_string_pretty(&bundle).map_err(|_| KbStoreCorrupt)?;
                Ok(json!({
                    "format": "json",
                    "schemaVersion": EXPORT_SCHEMA_VERSION,
                    "exportedAtMs": exported_at_ms,
                    "itemCount": export_items.len(),
                    "rawChatCount": raw_chats.len(),
                    "bundle": bundle,
                    "content": content,
                }))
            }
            "prompt" => {
                let mut lines = vec![
                    "以下是关于我的长期记忆与工作偏好（已自动去除敏感信息），请你在后续协作中作为参考背景：".to_owned(),
                    String::new(),
                ];
                let mut by_owner: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
                for item in &export_items {
                    let label = item["teamName"]
                        .as_str()
                        .map(|n| format!("团队：{n}"))
                        .or_else(|| {
                            item["owner"].as_str().map(|o| {
                                if o == "user" {
                                    "我".to_owned()
                                } else {
                                    o.to_owned()
                                }
                            })
                        })
                        .unwrap_or_else(|| "其他".to_owned());
                    by_owner.entry(label).or_default().push(item);
                }
                for (group, items) in by_owner {
                    lines.push(format!("### {group}"));
                    for item in items {
                        let text = item["text"].as_str().unwrap_or_default().trim();
                        if !text.is_empty() {
                            lines.push(format!("- {text}"));
                        }
                    }
                    lines.push(String::new());
                }
                if include_raw_chats && !raw_chats.is_empty() {
                    lines.push("### 原始外部对话".to_owned());
                    for chat in &raw_chats {
                        lines.push(format!(
                            "#### [{}] {}",
                            chat["platform"].as_str().unwrap_or("ai"),
                            chat["title"].as_str().unwrap_or("Untitled")
                        ));
                        if let Some(msgs) = chat["messages"].as_array() {
                            for m in msgs {
                                lines.push(format!(
                                    "- **{}**: {}",
                                    m["role"].as_str().unwrap_or("user"),
                                    crate::privacy::project(m["text"].as_str().unwrap_or_default())
                                ));
                            }
                        }
                    }
                }
                let content = lines.join("\n").trim().to_owned();
                Ok(json!({
                    "format": "prompt",
                    "exportedAtMs": exported_at_ms,
                    "itemCount": export_items.len(),
                    "excludedSensitiveCount": excluded_sensitive,
                    "redactedCount": redacted_count,
                    "rawChatCount": raw_chats.len(),
                    "content": content,
                }))
            }
            _ => {
                let mut lines = vec![
                    "# AgenTeam 记忆导出".to_owned(),
                    format!("> 导出时间：{}", Utc::now().to_rfc3339()),
                    String::new(),
                ];
                let mut by_owner: BTreeMap<String, Vec<&Value>> = BTreeMap::new();
                for item in &export_items {
                    let label = item["teamName"]
                        .as_str()
                        .map(|n| format!("团队：{n}"))
                        .or_else(|| {
                            item["owner"].as_str().map(|o| {
                                if o == "user" {
                                    "我".to_owned()
                                } else {
                                    o.to_owned()
                                }
                            })
                        })
                        .unwrap_or_else(|| "其他".to_owned());
                    by_owner.entry(label).or_default().push(item);
                }
                for (group, items) in by_owner {
                    lines.push(format!("## {group}"));
                    lines.push(String::new());
                    for item in items {
                        let cat = item["category"].as_str().unwrap_or("memory");
                        let title = item["title"].as_str().unwrap_or_default();
                        let text = item["text"].as_str().unwrap_or_default().trim();
                        if !title.is_empty() {
                            lines.push(format!("### [{cat}] {title}"));
                        } else {
                            lines.push(format!("### [{cat}]"));
                        }
                        lines.push(text.to_owned());
                        lines.push(String::new());
                    }
                }
                if include_raw_chats && !raw_chats.is_empty() {
                    lines.push("## 原始外部对话".to_owned());
                    lines.push(String::new());
                    for chat in &raw_chats {
                        lines.push(format!(
                            "### [{}] {}",
                            chat["platform"].as_str().unwrap_or("ai"),
                            chat["title"].as_str().unwrap_or("Untitled")
                        ));
                        if let Some(msgs) = chat["messages"].as_array() {
                            for m in msgs {
                                lines.push(format!(
                                    "**{}**: {}",
                                    m["role"].as_str().unwrap_or("user"),
                                    m["text"].as_str().unwrap_or_default()
                                ));
                                lines.push(String::new());
                            }
                        }
                    }
                }
                let content = lines.join("\n").trim().to_owned();
                Ok(json!({
                    "format": "markdown",
                    "exportedAtMs": exported_at_ms,
                    "itemCount": export_items.len(),
                    "rawChatCount": raw_chats.len(),
                    "content": content,
                }))
            }
        }
    })
}
