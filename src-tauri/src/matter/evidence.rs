use super::*;
use std::path::Path;

fn message(data_dir: &Path, session: &str, id: &str) -> Result<Value, String> {
    #[cfg(test)]
    io_probe(3);
    if !crate::session_transcript::is_valid_session_id(session) || id.trim().is_empty() {
        return Err("Invalid message identity".into());
    }
    let filename = format!("{session}.jsonl");
    let path = data_dir.join("sessions-v2").join(&filename);
    if path.try_exists().map_err(err)? {
        let transcript = crate::session_transcript::read_file(&path, session).map_err(err)?;
        return transcript
            .projection
            .messages
            .get(id)
            .map(|m| (**m).clone())
            .ok_or_else(|| "Source message missing".into());
    }
    let text = std::fs::read_to_string(data_dir.join("sessions").join(filename)).map_err(err)?;
    text.lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .find(|row| row["id"] == id)
        .ok_or_else(|| "Source message missing".into())
}

// Fill identity from the host only. An explicit but conflicting identity is
// never corrected silently. Missing quotes are derived from the verified turn.
pub(super) fn bind_input(
    root: &Path,
    action: &str,
    input: &mut Value,
    caller: &Caller,
) -> Result<(), String> {
    let (key, identity) = match action {
        "create" => (
            "sourceAnchor",
            json!({
                "sessionId": caller.session_id,
                "turnId": caller.turn_id,
                "channelKind": caller.channel_kind,
            }),
        ),
        "ask-decision" => (
            "decision",
            json!({
                "sourceSessionId": caller.actor_session_id,
                "sourceTurnId": caller.actor_turn_id,
                "sourceGeneration": caller.generation,
            }),
        ),
        _ => return Ok(()),
    };
    if action == "create" {
        input
            .as_object_mut()
            .ok_or("Invalid input")?
            .entry("sourceAnchor")
            .or_insert(json!({}));
    }
    let fields = input
        .get_mut(key)
        .and_then(Value::as_object_mut)
        .ok_or("Missing source identity")?;
    for (name, value) in identity.as_object().unwrap() {
        if fields.entry(name.clone()).or_insert_with(|| value.clone()) != value {
            return Err(format!("Conflicting host identity: {name}"));
        }
    }
    if key == "sourceAnchor" && !fields.contains_key("messageId") {
        if !crate::session_transcript::is_valid_session_id(&caller.session_id) {
            return Err("Invalid session identity".into());
        }
        let path = root
            .join("sessions-v2")
            .join(format!("{}.jsonl", caller.session_id));
        let transcript =
            crate::session_transcript::read_file(&path, &caller.session_id).map_err(err)?;
        let turn = transcript
            .projection
            .turns
            .get(&caller.turn_id)
            .ok_or("Source turn missing")?;
        fields.insert(
            "messageId".into(),
            json!(required(turn, "rootUserMessageId")?),
        );
    }
    if key == "sourceAnchor" && !fields.contains_key("quote") {
        let row = message(
            root,
            &caller.session_id,
            fields
                .get("messageId")
                .and_then(Value::as_str)
                .ok_or("Missing message")?,
        )?;
        let quote = safe_excerpt(&content(&row)).ok_or("No safe quote")?;
        fields.insert("quote".into(), json!(quote));
    }
    Ok(())
}

pub(super) fn safe_excerpt(text: &str) -> Option<String> {
    let clean = crate::privacy::sanitize_matter_text(text);
    clean
        .lines()
        .map(|s| {
            s.trim()
                .trim_start_matches(['#', '-', '*'])
                .trim()
                .split(['。', '！', '？'])
                .next()
                .unwrap_or_default()
        })
        .filter(|s| !s.starts_with('<') && !s.starts_with('`') && !has_wrapper_noise(s))
        .flat_map(|s| {
            s.split_whitespace()
                .scan(0, move |offset, word| {
                    let i = s[*offset..].find(word)? + *offset;
                    *offset = i + word.len();
                    Some((word, &s[..*offset]))
                })
                .take_while(|(word, _)| {
                    !word.contains(['/', '\\', '?', '=', '@', '<', '>', '[', ']'])
                        && !["token", "password", "secret", "api_key", "bearer", "sk-"]
                            .iter()
                            .any(|k| word.to_ascii_lowercase().contains(k))
                })
                .last()
                .map(|(_, prefix)| prefix)
        })
        .map(|s| {
            s.trim_start_matches("请帮我")
                .trim_start_matches("帮我")
                .trim()
                .chars()
                .take(26)
                .collect::<String>()
        })
        .find(|s| s.chars().any(char::is_alphanumeric))
}

pub(super) fn has_wrapper_noise(text: &str) -> bool {
    let decoded = crate::privacy::unescape_wrapper_entities(text);
    let lower = decoded.to_ascii_lowercase();
    lower.contains("<channel_context")
        || lower.contains("<system-reminder")
        || lower.contains("<network_resume")
        || lower.contains("<agenteam-session-event")
        || decoded.contains("当前处于自动回复模式")
        || decoded.contains("你输出的文本会自动推送到用户")
        || decoded.trim_start().starts_with("[系统提醒]")
}

pub(super) fn content(row: &Value) -> String {
    let value = &row["content"];
    if let Some(text) = value.as_str() {
        return text.into();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter(|b| b["type"] == "text")
        .filter_map(|b| b["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn authenticated(
    root: &Path,
    anchor: &SourceAnchor,
    agent: bool,
) -> Result<String, String> {
    let row = message(root, &anchor.session_id, &anchor.message_id)?;
    let source = row["metadata"]["source"].as_str().unwrap_or_default();
    if source == "desktop"
        && [
            "sourceId",
            "senderName",
            "senderId",
            "channelId",
            "imGroup",
            "platform",
        ]
        .iter()
        .any(|key| !row["metadata"][*key].is_null())
    {
        return Err("Unverified message channel".into());
    }
    if source.is_empty() {
        let meta = &row["metadata"];
        if [
            "sourceId",
            "senderName",
            "senderId",
            "channelId",
            "imGroup",
            "platform",
            "source",
        ]
        .iter()
        .any(|k| !meta[*k].is_null())
            || anchor.channel_kind != "desktop"
        {
            return Err("Unverified message channel".into());
        }
        // Legacy desktop transcripts predate metadata.source. Never infer desktop for an IM session.
        match std::fs::read_to_string(root.join("sessions.json")) {
            Ok(raw) => {
                let sessions: Vec<Value> = serde_json::from_str(crate::utils::bom::strip_bom(&raw))
                    .map_err(|_| "Unverified message channel")?;
                if sessions.iter().any(|r| {
                    r["id"] == anchor.session_id
                        && (r["origin"]["kind"] == "agent-channel"
                            || r["source"].as_str().is_some_and(|s| s != "desktop"))
                }) {
                    return Err("Unverified message channel".into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err("Unverified message channel".into()),
        }
    } else if source != "desktop" && !source.ends_with("_private") && !source.ends_with("_group") {
        return Err("Unverified message channel".into());
    }
    let channel = if source.ends_with("_group") {
        "im_group"
    } else if source.ends_with("_private") {
        "im_private"
    } else {
        "desktop"
    };
    let turn = row["turnId"].as_str().unwrap_or(&anchor.message_id);
    if matches!(
        source,
        "cron" | "heartbeat" | "automation" | "task_run" | "session-inbox" | "internal_watcher"
    ) || !row["metadata"]["cronTaskId"].is_null()
        || !row["metadata"]["maintenance"].is_null()
        || turn != anchor.turn_id
        || row["metadata"]["imGroup"] == true
        || anchor.channel_kind != channel
        || (agent && (row["role"] != "user" || channel == "im_group"))
        || !matches!(row["role"].as_str(), Some("user" | "assistant"))
    {
        return Err("Message anchor does not match the original turn".into());
    }
    Ok(content(&row))
}

pub(super) fn check_anchor(root: &Path, a: &SourceAnchor, agent: bool) -> Result<String, String> {
    let raw = authenticated(root, a, agent)?;
    if a.quote.trim().is_empty()
        || !(raw.contains(&a.quote) || safe_excerpt(&raw).as_ref() == Some(&a.quote))
    {
        return Err("Message anchor does not match the original turn".into());
    }
    Ok(raw)
}

// UUID version 8 distinguishes fingerprinted records even if their private file disappears.
fn fingerprint(row: &MatterRecord, raw: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let binding = serde_json::to_vec(&(
        &row.team_id,
        &row.workspace_id,
        &row.source_anchor.session_id,
        &row.source_anchor.message_id,
        &row.source_anchor.turn_id,
        &row.source_anchor.channel_kind,
        0,
        raw.len(),
        raw,
    ))
    .map_err(err)?;
    Ok(format!("{:x}", Sha256::digest(binding)))
}
fn anchor_path(root: &Path, id: &str) -> PathBuf {
    root.join("matters/evidence-anchors.v1")
        .join(format!("{id}.sha256"))
}
pub(super) fn discard(root: &Path, row: &MatterRecord) {
    let _ = std::fs::remove_file(anchor_path(root, &row.id));
}
pub(super) fn bind(root: &Path, row: &mut MatterRecord, raw: &str) -> Result<(), String> {
    let mut bytes = *uuid::Uuid::new_v4().as_bytes();
    bytes[6] = (bytes[6] & 15) | 128;
    row.id = uuid::Uuid::from_bytes(bytes).to_string();
    #[cfg(test)]
    io_probe(4);
    let path = anchor_path(root, &row.id);
    std::fs::create_dir_all(path.parent().unwrap()).map_err(err)?;
    crate::task::write_atomic_text(&path, &fingerprint(row, raw)?)?;
    row.source_anchor.quote = crate::privacy::sanitize_matter_text(&row.source_anchor.quote)
        .chars()
        .take(160)
        .collect();
    Ok(())
}
#[derive(PartialEq)]
struct AnchorIdentity {
    modified: std::time::SystemTime,
    len: u64,
    #[cfg(unix)]
    inode: (u64, u64),
    #[cfg(windows)]
    file_id: (u32, u32, u32),
}

#[derive(PartialEq)]
pub(super) struct AuthCheckToken {
    pub(super) epoch: u64,
    actor: Option<Value>,
    admission: Value,
    digest: String,
    anchor: Option<AnchorIdentity>,
}

pub(super) fn recheck(root: &Path, row: &MatterRecord) -> Result<(), String> {
    capture(root, row, None).map(|_| ())
}

pub(super) fn capture(
    root: &Path,
    row: &MatterRecord,
    caller: Option<&Caller>,
) -> Result<AuthCheckToken, String> {
    let mut token = AuthCheckToken {
        epoch: auth_epoch(),
        actor: caller.map(|c| {
            json!([
                c.actor_session_id,
                c.actor_turn_id,
                c.session_id,
                c.turn_id,
                c.team_id,
                c.channel_kind,
                c.generation,
                c.delegated,
                c.bound_only,
                c.employee_ids,
                c.watcher.as_ref().map(|w| json!([
                    w.task_id,
                    w.workspace,
                    w.generation,
                    w.parents
                ]))
            ])
        }),
        admission: Value::Null,
        digest: String::new(),
        anchor: None,
    };
    let a = &row.source_anchor;
    if a.source_kind != SourceKind::Chat {
        return Ok(token);
    }
    if !cfg!(test) || root.join("projects.json").exists() {
        let current = crate::management_api::matter::evaluate_sessions(
            root,
            std::slice::from_ref(&a.session_id),
        )
        .pop()
        .ok_or("Unverified session")?;
        if current["admitted"] != true
            || current["teamId"] != row.team_id
            || current["channelKind"] != a.channel_kind
        {
            return Err("Unverified session".into());
        }
        token.admission = current;
    }
    if uuid::Uuid::parse_str(&row.id).is_ok_and(|id| id.get_version_num() == 8) {
        let raw = authenticated(root, a, true)?;
        token.digest = fingerprint(row, &raw)?;
        // The workspace opener canonicalizes root. Keep the validated UUID
        // relative so a Windows short-name alias cannot mismatch that prefix.
        use std::io::Read;
        let file = crate::workspace_files::path_safety::open_workspace_file_strict(
            root,
            &format!("matters/evidence-anchors.v1/{}.sha256", row.id),
            "matter",
        )
        .map_err(|_| "Missing evidence")?;
        let meta = file.metadata().map_err(err)?;
        let mut saved = String::new();
        (&file).take(65).read_to_string(&mut saved).map_err(err)?;
        if !meta.is_file() || saved != token.digest {
            return Err("Message anchor changed".into());
        }
        token.anchor = Some(AnchorIdentity {
            len: meta.len(),
            modified: meta.modified().map_err(err)?,
            #[cfg(unix)]
            inode: {
                use std::os::unix::fs::MetadataExt;
                (meta.dev(), meta.ino())
            },
            #[cfg(windows)]
            file_id: crate::workspace_files::path_safety::windows_handle_identity(&file)
                .map_err(err)?,
        });
    } else {
        token.digest = fingerprint(row, &check_anchor(root, a, true)?)?;
    }
    Ok(token)
}

impl MatterDeliverable {
    pub(super) fn verify(&mut self, root: &Path, session: &str) -> Result<(), String> {
        #[cfg(test)]
        crate::matter::io_probe(1);
        let value = self.input.path_or_url.as_str();
        if self.input.version == 0
            || self.input.id.trim().is_empty()
            || self.input.label.trim().is_empty()
            || value.trim().is_empty()
        {
            return Err("Invalid deliverable".into());
        }
        let size = match self.input.kind {
            Kind::LocalFile | Kind::Image => {
                let path = Path::new(value);
                if !path.is_absolute() || value.starts_with(r"\\") || value.starts_with("//") {
                    return Err("Expected a local absolute path".into());
                }
                let forbidden = |p: &Path| {
                    let name = p.file_name().and_then(|s| s.to_str()).unwrap_or_default();
                    let name = name.trim_end_matches([' ', '.']).to_ascii_lowercase();
                    name.contains(':')
                        || [".exe", ".cmd", ".msi", ".vbs", ".ps1", ".bat"]
                            .iter()
                            .any(|ext| name.ends_with(*ext))
                };
                if forbidden(path) || forbidden(&path.canonicalize().map_err(err)?) {
                    return Err("Executable artifacts are not allowed".into());
                }
                let meta = std::fs::metadata(path).map_err(err)?;
                if !meta.is_file() || meta.len() == 0 {
                    return Err("Empty or missing file".into());
                }
                Some(meta.len())
            }
            Kind::Url | Kind::Pr => {
                let url = url::Url::parse(value).map_err(err)?;
                if !(value.to_ascii_lowercase().starts_with("http://")
                    || value.to_ascii_lowercase().starts_with("https://"))
                    || !matches!(url.scheme(), "http" | "https")
                    || url.host().is_none()
                    || !url.username().is_empty()
                    || url.password().is_some()
                {
                    return Err("Expected an HTTP(S) address".into());
                }
                // Syntax is not evidence of availability or a merged PR.
                self.verification_status = Verification::Attached;
                return Ok(());
            }
            Kind::SummaryAnchor => {
                let row = message(root, session, value)?;
                let text = content(&row);
                if row["role"] != "assistant"
                    || text.trim().is_empty()
                    || row["transcriptState"]
                        .as_str()
                        .is_some_and(|s| s != "complete")
                {
                    return Err("No completed summary at this message".into());
                }
                Some(text.len() as u64)
            }
        };
        self.verified_at_ms = Some(now());
        self.verified_size_bytes = size;
        self.verification_status = Verification::Verified;
        Ok(())
    }
}

impl MatterRecord {
    pub(super) fn attach(
        &mut self,
        root: &Path,
        input: DeliverableInput,
        producer: &str,
    ) -> Result<(), String> {
        if self.deliverables.iter().any(|d| {
            d.input.id == input.id
                && (d.input.version >= input.version || (d.input.required && !input.required))
        }) {
            return Err("Expected a newer version preserving required evidence".into());
        }
        let mut item = MatterDeliverable {
            input,
            verification_status: Verification::Attached,
            verified_at_ms: None,
            verified_size_bytes: None,
            sha256: None,
            stale: false,
            versions: vec![],
            comments: vec![],
            reviews: vec![],
            pending_review: None,
        };
        item.verify(root, &self.source_anchor.session_id)?;
        if let Some(old) = self
            .deliverables
            .iter()
            .find(|d| d.input.id == item.input.id)
        {
            if old.sha256.is_some() && !matches!(item.input.kind, Kind::LocalFile | Kind::Image) {
                return Err("Cannot downgrade file evidence".into());
            }
            item.versions = old.versions.clone();
            item.comments = old.comments.clone();
            item.reviews = old.reviews.clone();
            item.input.version = old
                .input
                .version
                .checked_add(1)
                .ok_or("Version exhausted")?;
        } else {
            item.input.version = 1;
        }
        if matches!(item.input.kind, Kind::LocalFile | Kind::Image) {
            item.capture(root, producer)?;
        }
        // Only the latest version of each logical artifact participates.
        self.deliverables.retain(|d| d.input.id != item.input.id);
        self.deliverables.push(item);
        self.accepted_at_ms = None;
        Ok(())
    }

    pub(super) fn verify_delivery(&mut self, root: &Path) -> Result<(), String> {
        if self.confidence_tier != Confidence::Confirmed
            || self.blocked()
            || (self.require_human_acceptance && self.accepted_at_ms.is_none())
        {
            return Err("Matter has outstanding decisions or acceptance".into());
        }
        self.preflight(root)?;
        if self.review_gate.enabled && self.deliverables.iter().any(|d| !d.passed()) {
            return Err("Review required".into());
        }
        self.status = Status::Delivered;
        Ok(())
    }
    pub(super) fn preflight(&mut self, root: &Path) -> Result<(), String> {
        let mut any = false;
        for item in &mut self.deliverables {
            if !item.current() {
                return Err("Refresh file evidence".into());
            }
            let prior = item.verified_size_bytes;
            if item.verify(root, &self.source_anchor.session_id).is_err() {
                item.verification_status = Verification::Unavailable;
            }
            if self.require_human_acceptance && prior != item.verified_size_bytes {
                return Err("Artifact changed after acceptance".into());
            }
            if item.verification_status == Verification::Verified {
                any = true;
            } else if item.input.required {
                return Err("Required evidence is unverified".into());
            }
        }
        if !any {
            return Err("No verified deliverable".into());
        }
        Ok(())
    }
}
