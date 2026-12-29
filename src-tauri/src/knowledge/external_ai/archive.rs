use super::parsers::{parse_import_request, ImportDiagnostic, ParsedMessage};
use super::*;

const ARCHIVE_DIR: &str = "memory/external-archive";
const MANIFEST_FILE: &str = "memory/external-archive/manifest.json";
const SEARCH_INDEX_FILE: &str = "memory/external-archive/search-index.json";
const CHUNK_MAX_MESSAGES: usize = 32;
const CHUNK_MAX_BYTES: usize = 64 * 1024;
const MAX_EXTRACT_CONVERSATIONS: usize = 20;
const MAX_EXTRACT_CANDIDATES: usize = 100;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArchiveEntry {
    pub archive_id: String,
    pub platform: String,
    pub external_id_hash: String,
    pub redacted_title: String,
    pub started_at_ms: i64,
    pub updated_at_ms: i64,
    pub message_count: usize,
    pub chunk_count: usize,
    pub content_hash: String,
    pub import_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extracted_at_ms: Option<i64>,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArchiveManifest {
    #[serde(default = "default_version")]
    pub version: u8,
    #[serde(default)]
    pub conversations: BTreeMap<String, ArchiveEntry>,
}

fn default_version() -> u8 {
    1
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveChunkPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    raw_title: Option<String>,
    messages: Vec<ParsedMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexedMessage {
    message_index: usize,
    role: String,
    redacted_text: String,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArchiveSearchIndex {
    #[serde(default = "default_version")]
    version: u8,
    #[serde(default)]
    docs: BTreeMap<String, Vec<IndexedMessage>>,
}

pub(super) fn ensure_vault_unlocked() -> StoreResult<()> {
    let (protected, locked, _) = crate::privacy::vault_status();
    if protected && locked {
        return Err(KbAccessDenied);
    }
    Ok(())
}

fn archive_id_for(platform: &str, external_id: &str) -> (String, String) {
    let ext_hash = team_files::sha(&format!(
        "{}:{}",
        platform.trim().to_lowercase(),
        external_id.trim()
    ));
    (format!("arch_{}", &ext_hash[..16]), ext_hash)
}

fn chunk_rel_path(archive_id: &str, idx: usize) -> String {
    format!("{ARCHIVE_DIR}/chunks/{archive_id}/{idx}.enc")
}

fn write_encrypted_chunks(
    f: &StoreFiles,
    archive_id: &str,
    content_hash: &str,
    raw_title: &str,
    messages: &[ParsedMessage],
    prev_chunk_count: usize,
) -> StoreResult<usize> {
    let chunk_dir = f.root.join(ARCHIVE_DIR).join("chunks").join(archive_id);
    fs::create_dir_all(&chunk_dir).map_err(|_| KbStoreUnavailable)?;

    let mut chunks: Vec<Vec<ParsedMessage>> = Vec::new();
    let mut cur: Vec<ParsedMessage> = Vec::new();
    let mut cur_bytes = 0usize;
    for msg in messages {
        let msg_bytes = msg.text.len() + msg.id.len() + 32;
        if !cur.is_empty()
            && (cur.len() >= CHUNK_MAX_MESSAGES || cur_bytes + msg_bytes > CHUNK_MAX_BYTES)
        {
            chunks.push(std::mem::take(&mut cur));
            cur_bytes = 0;
        }
        cur_bytes += msg_bytes;
        cur.push(msg.clone());
    }
    if !cur.is_empty() {
        chunks.push(cur);
    }

    let domain = format!("ext_archive/{archive_id}");
    for (idx, chunk_msgs) in chunks.iter().enumerate() {
        let payload = ArchiveChunkPayload {
            raw_title: (idx == 0).then(|| raw_title.to_owned()),
            messages: chunk_msgs.clone(),
        };
        let bytes = serde_json::to_vec(&payload).map_err(|_| KbStoreCorrupt)?;
        let rev = format!("{content_hash}:{idx}");
        let sealed = crate::privacy::vault_seal(&domain, &rev, &bytes)
            .map_err(|_| KbAccessDenied)?;
        let path = f.root.join(chunk_rel_path(archive_id, idx));
        fs::write(&path, sealed).map_err(|_| KbStoreUnavailable)?;
    }

    // Remove stale trailing chunks if chunk count shrunk
    if prev_chunk_count > chunks.len() {
        for idx in chunks.len()..prev_chunk_count {
            let stale = f.root.join(chunk_rel_path(archive_id, idx));
            let _ = fs::remove_file(stale);
        }
    }

    Ok(chunks.len())
}

pub(super) fn read_decrypted_conversation(
    f: &StoreFiles,
    entry: &ArchiveEntry,
) -> StoreResult<(String, Vec<ParsedMessage>)> {
    ensure_vault_unlocked()?;
    let domain = format!("ext_archive/{}", entry.archive_id);
    let mut raw_title = entry.redacted_title.clone();
    let mut messages = Vec::with_capacity(entry.message_count);
    for idx in 0..entry.chunk_count {
        let path = f.root.join(chunk_rel_path(&entry.archive_id, idx));
        let ciphertext = fs::read(&path).map_err(|_| KbStoreCorrupt)?;
        let rev = format!("{}:{idx}", entry.content_hash);
        let plain = crate::privacy::vault_open(&domain, &rev, &ciphertext)
            .map_err(|_| KbAccessDenied)?;
        let payload: ArchiveChunkPayload =
            serde_json::from_slice(&plain).map_err(|_| KbStoreCorrupt)?;
        if idx == 0 {
            if let Some(t) = payload.raw_title {
                raw_title = t;
            }
        }
        messages.extend(payload.messages);
    }
    Ok((raw_title, messages))
}

fn messages_content_hash(title: &str, messages: &[ParsedMessage]) -> String {
    let mut buf = String::with_capacity(title.len() + messages.len() * 48);
    buf.push_str(title);
    for m in messages {
        buf.push('\n');
        buf.push_str(&m.id);
        buf.push(':');
        buf.push_str(&m.role);
        buf.push(':');
        buf.push_str(&m.text);
    }
    team_files::sha(&buf)
}

fn build_indexed_messages(messages: &[ParsedMessage]) -> Vec<IndexedMessage> {
    messages
        .iter()
        .enumerate()
        .map(|(idx, m)| IndexedMessage {
            message_index: idx,
            role: m.role.clone(),
            redacted_text: crate::privacy::project(&m.text),
        })
        .collect()
}

fn msg_dedup_key(m: &ParsedMessage) -> String {
    if !m.id.trim().is_empty() {
        format!("id:{}", m.id.trim())
    } else {
        format!("h:{}:{}", m.role, norm(&m.text))
    }
}

pub(super) fn summary(f: &StoreFiles) -> StoreResult<Value> {
    let manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for e in manifest.conversations.values() {
        *counts.entry(e.platform.clone()).or_insert(0) += 1;
    }
    Ok(json!({
        "totalConversations": manifest.conversations.len(),
        "platformCounts": counts,
    }))
}

pub(super) fn load_manifest(f: &StoreFiles) -> StoreResult<ArchiveManifest> {
    Ok(f.read_json(MANIFEST_FILE)?.unwrap_or_default())
}

pub(super) fn import(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    let preview_only = req["previewOnly"] == true;
    if !preview_only {
        ensure_vault_unlocked()?;
    }
    let batch = parse_import_request(req)?;
    if preview_only {
        let preview_convs: Vec<Value> = batch
            .conversations
            .iter()
            .map(|c| {
                let (archive_id, _) = archive_id_for(&c.platform, &c.external_id);
                json!({
                    "archiveId": archive_id,
                    "platform": c.platform,
                    "title": crate::privacy::project(&c.title),
                    "startedAtMs": c.started_at_ms,
                    "updatedAtMs": c.updated_at_ms,
                    "messageCount": c.messages.len(),
                })
            })
            .collect();
        return Ok(json!({
            "previewOnly": true,
            "conversations": preview_convs,
            "diagnostics": batch.diagnostics,
        }));
    }

    let import_id = Uuid::new_v4().to_string();
    store.locked(|f, _| {
        ensure_vault_unlocked()?;
        let mut manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
        let mut index: ArchiveSearchIndex = f.read_json(SEARCH_INDEX_FILE)?.unwrap_or_default();
        let mut added = 0usize;
        let mut updated = 0usize;
        let mut unchanged = 0usize;
        let mut imported_ids = Vec::new();

        for conv in &batch.conversations {
            let (archive_id, external_id_hash) = archive_id_for(&conv.platform, &conv.external_id);
            imported_ids.push(archive_id.clone());

            if let Some(existing) = manifest.conversations.get(&archive_id).cloned() {
                let (existing_title, mut merged_msgs) = read_decrypted_conversation(f, &existing)?;
                let mut seen: BTreeSet<String> = merged_msgs.iter().map(msg_dedup_key).collect();
                let mut new_msgs = 0usize;
                for m in &conv.messages {
                    let k = msg_dedup_key(m);
                    if seen.insert(k) {
                        merged_msgs.push(m.clone());
                        new_msgs += 1;
                    }
                }
                if new_msgs == 0 {
                    unchanged += 1;
                    continue;
                }
                let final_title = if !conv.title.trim().is_empty() {
                    conv.title.as_str()
                } else {
                    existing_title.as_str()
                };
                let content_hash = messages_content_hash(final_title, &merged_msgs);
                let chunk_count = write_encrypted_chunks(
                    f,
                    &archive_id,
                    &content_hash,
                    final_title,
                    &merged_msgs,
                    existing.chunk_count,
                )?;
                index
                    .docs
                    .insert(archive_id.clone(), build_indexed_messages(&merged_msgs));
                manifest.conversations.insert(
                    archive_id.clone(),
                    ArchiveEntry {
                        archive_id,
                        platform: existing.platform,
                        external_id_hash,
                        redacted_title: crate::privacy::project(final_title),
                        started_at_ms: existing.started_at_ms.min(conv.started_at_ms),
                        updated_at_ms: existing.updated_at_ms.max(conv.updated_at_ms),
                        message_count: merged_msgs.len(),
                        chunk_count,
                        content_hash,
                        import_id: import_id.clone(),
                        extracted_at_ms: existing.extracted_at_ms,
                    },
                );
                updated += 1;
            } else {
                let mut deduped = Vec::with_capacity(conv.messages.len());
                let mut seen = BTreeSet::new();
                for m in &conv.messages {
                    if seen.insert(msg_dedup_key(m)) {
                        deduped.push(m.clone());
                    }
                }
                let content_hash = messages_content_hash(&conv.title, &deduped);
                let chunk_count = write_encrypted_chunks(
                    f,
                    &archive_id,
                    &content_hash,
                    &conv.title,
                    &deduped,
                    0,
                )?;
                index
                    .docs
                    .insert(archive_id.clone(), build_indexed_messages(&deduped));
                manifest.conversations.insert(
                    archive_id.clone(),
                    ArchiveEntry {
                        archive_id,
                        platform: conv.platform.clone(),
                        external_id_hash,
                        redacted_title: crate::privacy::project(&conv.title),
                        started_at_ms: conv.started_at_ms,
                        updated_at_ms: conv.updated_at_ms,
                        message_count: deduped.len(),
                        chunk_count,
                        content_hash,
                        import_id: import_id.clone(),
                        extracted_at_ms: None,
                    },
                );
                added += 1;
            }
        }

        if added > 0 || updated > 0 {
            f.write_json(MANIFEST_FILE, &manifest)?;
            f.write_json(SEARCH_INDEX_FILE, &index)?;
        }

        let diagnostics: Vec<ImportDiagnostic> = batch.diagnostics;
        Ok(json!({
            "importId": import_id,
            "addedConversations": added,
            "updatedConversations": updated,
            "unchangedConversations": unchanged,
            "totalConversations": manifest.conversations.len(),
            "archiveIds": imported_ids,
            "diagnostics": diagnostics,
        }))
    })
}

pub(super) fn list(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    let limit = match req.get("limit") {
        None | Some(Value::Null) => 20usize,
        Some(v) => v.as_u64().ok_or(KbInvalidInput)? as usize,
    };
    if !(1..=50).contains(&limit) {
        return Err(KbInvalidInput);
    }
    let platform = req["platform"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "all")
        .map(str::to_lowercase);
    let from_ms = req["fromMs"].as_i64();
    let to_ms = req["toMs"].as_i64();
    let extracted_filter = req["extracted"].as_bool();

    store.locked(|f, _| {
        let manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
        let mut platform_counts: BTreeMap<String, usize> = BTreeMap::new();
        for e in manifest.conversations.values() {
            *platform_counts.entry(e.platform.clone()).or_insert(0) += 1;
        }
        let mut items: Vec<&ArchiveEntry> = manifest
            .conversations
            .values()
            .filter(|e| {
                platform.as_ref().is_none_or(|p| &e.platform == p)
                    && from_ms.is_none_or(|t| e.started_at_ms >= t)
                    && to_ms.is_none_or(|t| e.started_at_ms <= t)
                    && extracted_filter.is_none_or(|want| e.extracted_at_ms.is_some() == want)
            })
            .collect();
        items.sort_by(|a, b| {
            b.updated_at_ms
                .cmp(&a.updated_at_ms)
                .then_with(|| a.archive_id.cmp(&b.archive_id))
        });

        let total = items.len();
        let mut ctx_req = req.clone();
        ctx_req["cursor"] = Value::Null;
        let ids_sig: Vec<&str> = items.iter().map(|e| e.archive_id.as_str()).collect();
        let ctx = ("external_archive_list", ctx_req, hash(&ids_sig)?);
        let start = req["cursor"]
            .as_str()
            .map(|c| open(c, &ctx)?.parse::<usize>().map_err(|_| KbInvalidInput))
            .transpose()?
            .unwrap_or(0);
        let end = (start + limit).min(total);
        let next_cursor = (end < total)
            .then(|| seal(&end.to_string(), &ctx))
            .transpose()?;
        let page: Vec<Value> = items
            .get(start..end)
            .ok_or(KbInvalidInput)?
            .iter()
            .map(|e| {
                json!({
                    "archiveId": e.archive_id,
                    "platform": e.platform,
                    "title": e.redacted_title,
                    "startedAtMs": e.started_at_ms,
                    "updatedAtMs": e.updated_at_ms,
                    "messageCount": e.message_count,
                    "extractedAtMs": e.extracted_at_ms,
                })
            })
            .collect();
        Ok(json!({
            "items": page,
            "nextCursor": next_cursor,
            "total": total,
            "platformCounts": platform_counts,
        }))
    })
}

pub(super) fn get(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    ensure_vault_unlocked()?;
    let archive_id = req["archiveId"]
        .as_str()
        .or_else(|| req["id"].as_str())
        .filter(|s| !s.is_empty())
        .ok_or(KbInvalidInput)?;
    store.locked(|f, _| {
        let manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
        let entry = manifest
            .conversations
            .get(archive_id)
            .ok_or(KbNotFound)?;
        let (raw_title, messages) = read_decrypted_conversation(f, entry)?;
        let mut combined = String::new();
        for m in &messages {
            combined.push_str(&format!("[{}] {}\n\n", m.role, m.text));
        }
        let untrusted_wrapper = format!(
            "<untrusted-external-archive>\n{}\n</untrusted-external-archive>",
            combined.trim_end().replace('<', "&lt;")
        );
        Ok(json!({
            "archiveId": entry.archive_id,
            "platform": entry.platform,
            "title": raw_title,
            "redactedTitle": entry.redacted_title,
            "startedAtMs": entry.started_at_ms,
            "updatedAtMs": entry.updated_at_ms,
            "messageCount": messages.len(),
            "extractedAtMs": entry.extracted_at_ms,
            "messages": messages,
            "untrustedWrapper": untrusted_wrapper,
        }))
    })
}

pub(super) fn search(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    ensure_vault_unlocked()?;
    let query = req["query"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 4096)
        .ok_or(KbInvalidInput)?;
    let query_lower = query.to_lowercase();
    let platform = req["platform"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "all")
        .map(str::to_lowercase);
    let limit = match req.get("limit") {
        None | Some(Value::Null) => 20usize,
        Some(v) => v.as_u64().ok_or(KbInvalidInput)? as usize,
    };
    if !(1..=50).contains(&limit) {
        return Err(KbInvalidInput);
    }

    store.locked(|f, _| {
        ensure_vault_unlocked()?;
        let manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
        let index: ArchiveSearchIndex = f.read_json(SEARCH_INDEX_FILE)?.unwrap_or_default();
        let mut hits: Vec<Value> = Vec::new();

        for (archive_id, entry) in &manifest.conversations {
            if platform.as_ref().is_some_and(|p| &entry.platform != p) {
                continue;
            }
            if let Some(docs) = index.docs.get(archive_id) {
                for m in docs {
                    let text_lower = m.redacted_text.to_lowercase();
                    if let Some(pos) = text_lower.find(&query_lower) {
                        // Build bounded snippet around match on char boundaries
                        let start_byte = m
                            .redacted_text
                            .char_indices()
                            .map(|(i, _)| i)
                            .rfind(|&i| i <= pos.saturating_sub(60))
                            .unwrap_or(0);
                        let end_byte = m
                            .redacted_text
                            .char_indices()
                            .map(|(i, _)| i)
                            .find(|&i| i >= (pos + query.len() + 120).min(m.redacted_text.len()))
                            .unwrap_or(m.redacted_text.len());
                        let snippet = m.redacted_text[start_byte..end_byte].to_owned();
                        hits.push(json!({
                            "archiveId": archive_id,
                            "platform": entry.platform,
                            "title": entry.redacted_title,
                            "startedAtMs": entry.started_at_ms,
                            "messageIndex": m.message_index,
                            "role": m.role,
                            "snippet": snippet,
                        }));
                    }
                }
            }
        }
        hits.sort_by(|a, b| {
            b["startedAtMs"]
                .as_i64()
                .unwrap_or(0)
                .cmp(&a["startedAtMs"].as_i64().unwrap_or(0))
                .then_with(|| a["archiveId"].as_str().cmp(&b["archiveId"].as_str()))
                .then_with(|| a["messageIndex"].as_u64().cmp(&b["messageIndex"].as_u64()))
        });
        let total = hits.len();
        hits.truncate(limit);
        Ok(json!({
            "items": hits,
            "total": total,
        }))
    })
}

fn is_valid_archive_id(id: &str) -> bool {
    id.len() == 21
        && id.starts_with("arch_")
        && id[5..]
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn delete(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    let mut explicit_ids: Vec<String> = Vec::new();
    if let Some(arr_val) = req.get("archiveIds").filter(|v| !v.is_null()) {
        let arr = arr_val.as_array().ok_or(KbInvalidInput)?;
        for item in arr {
            let id = item.as_str().ok_or(KbInvalidInput)?;
            if !is_valid_archive_id(id) {
                return Err(KbInvalidInput);
            }
            explicit_ids.push(id.to_owned());
        }
    }
    let single_id = match req
        .get("archiveId")
        .filter(|v| !v.is_null())
        .or_else(|| req.get("id").filter(|v| !v.is_null()))
    {
        Some(v) => {
            let id = v.as_str().ok_or(KbInvalidInput)?;
            if !is_valid_archive_id(id) {
                return Err(KbInvalidInput);
            }
            Some(id.to_owned())
        }
        None => None,
    };
    let platform = req["platform"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "all")
        .map(str::to_lowercase);

    if explicit_ids.is_empty() && single_id.is_none() && platform.is_none() {
        return Err(KbInvalidInput);
    }

    store.locked(|f, _| {
        let mut manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
        let mut index: ArchiveSearchIndex = f.read_json(SEARCH_INDEX_FILE)?.unwrap_or_default();
        let mut to_remove: BTreeSet<String> = explicit_ids.into_iter().collect();
        if let Some(id) = single_id {
            to_remove.insert(id);
        }
        if let Some(p) = &platform {
            for (id, e) in &manifest.conversations {
                if &e.platform == p && is_valid_archive_id(id) {
                    to_remove.insert(id.clone());
                }
            }
        }
        let chunks_root = f.root.join(ARCHIVE_DIR).join("chunks");
        let mut deleted = 0usize;
        for id in &to_remove {
            if !is_valid_archive_id(id) {
                return Err(KbInvalidInput);
            }
            let existed = manifest.conversations.remove(id).is_some();
            index.docs.remove(id);
            if existed {
                deleted += 1;
                let dir = chunks_root.join(id);
                if dir.parent() == Some(chunks_root.as_path()) {
                    if let Ok(meta) = fs::symlink_metadata(&dir) {
                        if meta.is_dir() && !metadata_is_link_like(&meta) {
                            let _ = fs::remove_dir_all(&dir);
                        }
                    }
                }
            }
        }
        f.write_json(MANIFEST_FILE, &manifest)?;
        f.write_json(SEARCH_INDEX_FILE, &index)?;
        Ok(json!({
            "deletedCount": deleted,
            "remainingConversations": manifest.conversations.len(),
        }))
    })
}

fn token_set(text: &str) -> BTreeSet<String> {
    let lower = text.to_lowercase();
    let mut set = BTreeSet::new();
    for word in lower.split(|c: char| !c.is_alphanumeric()) {
        if word.chars().count() >= 2 {
            set.insert(word.to_owned());
        }
    }
    // Also add CJK bigrams for Chinese overlap detection
    let chars: Vec<char> = lower.chars().filter(|c| !c.is_whitespace()).collect();
    for w in chars.windows(2) {
        if w.iter().all(|c| !c.is_ascii()) {
            set.insert(w.iter().collect());
        }
    }
    set
}

fn find_conflict_id(text: &str, existing: &[(String, String)]) -> Option<String> {
    let a = token_set(text);
    if a.len() < 3 {
        return None;
    }
    for (id, other_text) in existing {
        let b = token_set(other_text);
        if b.len() < 3 {
            continue;
        }
        let inter = a.intersection(&b).count();
        let union = a.union(&b).count();
        if union > 0 && (inter as f64 / union as f64) >= 0.45 {
            return Some(id.clone());
        }
    }
    None
}

fn extract_candidate_lines(messages: &[ParsedMessage]) -> Vec<String> {
    let mut out = Vec::new();
    for m in messages {
        if m.role == "system" || m.role == "tool" {
            continue;
        }
        for raw_line in m.text.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty()
                || trimmed.starts_with("```")
                || trimmed.starts_with("~~~")
                || trimmed.starts_with('#')
            {
                continue;
            }
            let cleaned = trimmed
                .strip_prefix("- ")
                .or_else(|| trimmed.strip_prefix("* "))
                .or_else(|| trimmed.strip_prefix("• "))
                .unwrap_or(trimmed)
                .trim();
            if cleaned.chars().count() < 4 {
                continue;
            }
            out.push(cleaned.to_owned());
        }
    }
    out
}

pub(super) fn extract(store: &KnowledgeStore, req: &Value) -> StoreResult<Value> {
    ensure_vault_unlocked()?;
    let conv_ids: Vec<String> = req["conversationIds"]
        .as_array()
        .ok_or(KbInvalidInput)?
        .iter()
        .map(|v| v.as_str().map(str::to_owned).ok_or(KbInvalidInput))
        .collect::<StoreResult<Vec<_>>>()?;
    if conv_ids.is_empty() {
        return Err(KbInvalidInput);
    }
    if conv_ids.len() > MAX_EXTRACT_CONVERSATIONS {
        return Err(KbLimitExceeded);
    }
    let dry_run = req["dryRun"] == true;

    store.locked(|f, _| {
        ensure_vault_unlocked()?;
        let mut manifest: ArchiveManifest = f.read_json(MANIFEST_FILE)?.unwrap_or_default();
        let mut loaded: Vec<(ArchiveEntry, String, Vec<ParsedMessage>)> = Vec::new();
        let mut total_messages = 0usize;
        let mut total_chars = 0usize;

        for id in &conv_ids {
            let entry = manifest.conversations.get(id).ok_or(KbNotFound)?.clone();
            let (raw_title, msgs) = read_decrypted_conversation(f, &entry)?;
            total_messages += msgs.len();
            total_chars += msgs.iter().map(|m| m.text.chars().count()).sum::<usize>();
            loaded.push((entry, raw_title, msgs));
        }

        let estimated_tokens = (total_chars / 2).max(1);
        if dry_run {
            return Ok(json!({
                "dryRun": true,
                "conversationCount": loaded.len(),
                "messageCount": total_messages,
                "estimatedTokens": estimated_tokens,
                "maxCandidates": MAX_EXTRACT_CANDIDATES,
                "modelInfo": "local-rule-extractor",
            }));
        }

        let mut queue: Candidates = f.read_json(FILE)?.unwrap_or_default();
        let mut existing_exact: BTreeMap<String, Value> = BTreeMap::new();
        let mut existing_texts: Vec<(String, String)> = Vec::new();
        for row in federation::all(f)? {
            if let (Some(id), Some(text)) = (row["id"].as_str(), row["text"].as_str()) {
                existing_exact.insert(norm(text), json!(id));
                existing_texts.push((id.to_owned(), text.to_owned()));
            }
        }

        let mut created = Vec::new();
        let mut filtered_sensitive = 0usize;
        let mut suspicious_count = 0usize;
        let now = Utc::now().timestamp_millis();

        'outer: for (entry, raw_title, msgs) in &loaded {
            let lines = extract_candidate_lines(msgs);
            for line in lines {
                if created.len() >= MAX_EXTRACT_CANDIDATES {
                    break 'outer;
                }
                let text = line.trim();
                if text.is_empty() || text.len() > 4096 {
                    continue;
                }
                let lower = text.to_lowercase();
                if crate::privacy::hard(text) != text
                    || ["sk-", "ghp_", "akia", "private key-----"]
                        .iter()
                        .any(|p| lower.contains(p))
                {
                    filtered_sensitive += 1;
                    continue;
                }
                let projected = crate::privacy::project(text);
                let hash = norm(&projected);
                let cand_id = format!("ext:{hash}");
                let duplicate = queue
                    .contains_key(&cand_id)
                    .then(|| json!(cand_id))
                    .or_else(|| existing_exact.get(&hash).cloned());
                let conflict = if duplicate.is_none() {
                    find_conflict_id(&projected, &existing_texts)
                } else {
                    None
                };
                let flags = if suspicious(&lower) {
                    suspicious_count += 1;
                    vec!["suspicious"]
                } else {
                    vec![]
                };
                let cand = json!({
                    "id": cand_id,
                    "text": projected,
                    "flags": flags,
                    "duplicateOf": duplicate,
                    "conflictWith": conflict,
                    "proposedOwner": null,
                    "status": "pending",
                    "normHash": hash,
                    "sourcePlatform": entry.platform,
                    "conversationId": entry.archive_id,
                    "conversationTitle": crate::privacy::project(raw_title),
                    "startedAtMs": entry.started_at_ms,
                });
                if duplicate.is_none() {
                    existing_exact.insert(hash, json!(cand_id));
                    queue.insert(cand_id, cand.clone());
                    created.push(cand);
                }
            }
            if let Some(m) = manifest.conversations.get_mut(&entry.archive_id) {
                m.extracted_at_ms = Some(now);
            }
        }

        f.write_json(FILE, &queue)?;
        f.write_json(MANIFEST_FILE, &manifest)?;

        Ok(json!({
            "dryRun": false,
            "extractedCount": created.len(),
            "filteredSensitiveCount": filtered_sensitive,
            "suspiciousCount": suspicious_count,
            "items": created,
        }))
    })
}
