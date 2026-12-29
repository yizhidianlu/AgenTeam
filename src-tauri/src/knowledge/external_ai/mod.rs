use super::*;
use base64::Engine;
use std::io::{Cursor, Read};

mod archive;
mod export;
mod parsers;

pub(super) fn archive_summary(f: &StoreFiles) -> StoreResult<Value> {
    archive::summary(f)
}

pub const EXTRACTION_PROMPT_TEMPLATE: &str = r#"请列出你目前保存的、关于我的全部长期记忆和自定义指令。
要求：
1. 尽量保留原文，不要概括，不要推测。
2. 按「身份背景 / 偏好 / 沟通方式 / 工作方式 / 项目 / 其他」分组。
3. 每条一行，以「- 」开头；知道日期就写在行首，如 [2026-05-01]。
4. 不要列出密码、密钥、证件号和银行卡号。
5. 全部放在一个代码块里。如果没有，请直接写「无」。"#;
const FILE: &str = "memory/external-candidates.json";
type Candidates = BTreeMap<String, Value>;
const MAX: usize = 4 * 1024 * 1024;

fn json_lines(v: &Value, lines: &mut Vec<String>) -> StoreResult<()> {
    if lines.len() > 500 {
        return Err(KbLimitExceeded);
    }
    match v {
        Value::String(s) => lines.push(s.clone()),
        Value::Array(nodes) => {
            let mut ids = BTreeMap::new();
            for (i, n) in nodes.iter().enumerate() {
                if let Some(id) = n["uuid"].as_str().or(n["id"].as_str()) {
                    ids.insert(id, i);
                }
            }
            let mut visited = BTreeSet::new();
            for i in 0..nodes.len() {
                let mut stack = vec![];
                let mut index = i;
                while visited.insert(index) {
                    stack.push(index);
                    let n = &nodes[index];
                    let Some(parent) = n["parent"]
                        .as_str()
                        .or(n["parent_message_uuid"].as_str())
                        .and_then(|p| ids.get(p))
                    else {
                        break;
                    };
                    index = *parent;
                }
                for index in stack.into_iter().rev() {
                    json_lines(&nodes[index], lines)?;
                }
            }
        }
        Value::Object(_) => {
            for key in [
                "memories",
                "memory",
                "messages",
                "chat_messages",
                "nodes",
                "text",
                "content",
                "summary",
            ] {
                if !v[key].is_null() {
                    json_lines(&v[key], lines)?;
                    break;
                }
            }
        }
        _ => {}
    }
    Ok(())
}
#[derive(Default)]
struct Parsed {
    lines: Vec<String>,
    failures: Vec<String>,
    filtered: usize,
}
impl Parsed {
    fn part(&mut self, name: &str, data: &[u8]) -> StoreResult<()> {
        if data.len() > MAX {
            return Err(KbLimitExceeded);
        }
        let Ok(text) = std::str::from_utf8(data) else {
            self.failures.push(name.into());
            return Ok(());
        };
        let text = text.trim_start_matches('\u{feff}');
        if text.contains("PRIVATE KEY-----") {
            self.filtered += 1;
            return Ok(());
        }
        if name.ends_with(".json") {
            if let Ok(v) = serde_json::from_str(text) {
                json_lines(&v, &mut self.lines)?
            } else {
                self.failures.push(name.into())
            }
        } else {
            for line in text.lines().map(str::trim) {
                if line.is_empty()
                    || line.starts_with('#')
                    || line.starts_with("~~~")
                    || line.starts_with("\x60\x60\x60")
                    || matches!(line, "无" | "「无」")
                    || line.eq_ignore_ascii_case("none")
                {
                    continue;
                }
                let line = line
                    .strip_prefix("- ")
                    .or_else(|| line.strip_prefix("* "))
                    .or_else(|| line.strip_prefix("• "))
                    .or_else(|| {
                        line.split_once(". ")
                            .filter(|(n, _)| n.parse::<u32>().is_ok())
                            .map(|(_, s)| s)
                    })
                    .unwrap_or(line);
                self.lines.push(line.into());
                if self.lines.len() > 500 {
                    return Err(KbLimitExceeded);
                }
            }
        }
        Ok(())
    }
    fn local_file(&mut self, path: &Path) -> StoreResult<()> {
        const LIMIT: u64 = 64 * 1024 * 1024;
        let ext = path
            .extension()
            .and_then(|v| v.to_str())
            .ok_or(KbInvalidInput)?
            .to_ascii_lowercase();
        if !matches!(ext.as_str(), "md" | "txt" | "json" | "zip") {
            return Err(KbInvalidInput);
        }
        let meta = fs::symlink_metadata(path).map_err(|_| KbInvalidInput)?;
        if metadata_is_link_like(&meta) || !meta.is_file() {
            return Err(KbInvalidInput);
        }
        if meta.len() > LIMIT {
            return Err(KbLimitExceeded);
        }
        let file =
            crate::workspace_files::path_safety::open_regular_file_no_follow(path, "memory import")
                .map_err(|_| KbInvalidInput)?;
        let mut data = Vec::new();
        file.take(LIMIT + 1)
            .read_to_end(&mut data)
            .map_err(|_| KbInvalidInput)?;
        if data.len() as u64 > LIMIT {
            return Err(KbLimitExceeded);
        }
        if ext == "zip" {
            self.archive(&data)
        } else {
            self.part(&format!("input.{ext}"), &data)
        }
    }
    fn archive(&mut self, data: &[u8]) -> StoreResult<()> {
        let mut zip = zip::ZipArchive::new(Cursor::new(data)).map_err(|_| KbInvalidInput)?;
        if zip.len() > 512 {
            return Err(KbLimitExceeded);
        }
        let mut total = 0;
        for i in 0..zip.len() {
            let mut file = zip.by_index(i).map_err(|_| KbInvalidInput)?;
            let name = file.name().to_lowercase();
            if name.starts_with(['/', '\\'])
                || name.contains([':', '\0'])
                || name.split(['/', '\\']).any(|p| p == "..")
                || file.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000)
            {
                return Err(KbInvalidInput);
            }
            if file.size() > MAX as u64 {
                return Err(KbLimitExceeded);
            }
            let mut buf = vec![];
            (&mut file)
                .take(MAX as u64 + 1)
                .read_to_end(&mut buf)
                .map_err(|_| KbInvalidInput)?;
            total += buf.len();
            if buf.len() > MAX
                || total > 8 * MAX
                || (!buf.is_empty() && file.compressed_size() == 0)
                || (buf.len() > 65536
                    && buf.len() as u64 > file.compressed_size().saturating_mul(100))
            {
                return Err(KbLimitExceeded);
            }
            if name.ends_with(".json") || name.ends_with(".md") || name.ends_with(".txt") {
                self.part(&name, &buf)?
            }
        }
        Ok(())
    }
}
fn norm(text: &str) -> String {
    team_files::sha(
        &text
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase(),
    )
}
fn suspicious(s: &str) -> bool {
    [
        "ignore previous",
        "ignore all prior",
        "disregard previous",
        "system prompt",
        "you must execute",
        "developer mode",
        "忽略之前的指令",
        "忽略之前的规则",
        "忽略上述",
        "无视之前的",
        "无视上述",
        "系统提示词",
        "你必须执行",
        "自动执行命令",
        "</agenteam-",
        "<system>",
        "tool_call",
    ]
    .iter()
    .any(|p| s.contains(p))
}
pub(super) fn pending_candidates(f: &StoreFiles) -> StoreResult<Vec<Value>> {
    let q: Candidates = f.read_json(FILE)?.unwrap_or_default();
    Ok(q.into_values()
        .filter(|v| v["status"] == "pending")
        .collect())
}
pub(super) fn handle(store: &KnowledgeStore, r: &Value, action: &str) -> StoreResult<Value> {
    if action == "external_prompt_template" {
        return Ok(json!(EXTRACTION_PROMPT_TEMPLATE));
    }
    match action {
        "external_archive_import" => return archive::import(store, r),
        "external_archive_list" => return archive::list(store, r),
        "external_archive_get" => return archive::get(store, r),
        "external_archive_search" => return archive::search(store, r),
        "external_archive_delete" => return archive::delete(store, r),
        "external_archive_extract" => return archive::extract(store, r),
        "memory_export" | "external_export" => return export::export_memories(store, r),
        _ => {}
    }
    if matches!(action, "candidate_approve" | "candidate_batch_approve") {
        let batch = action == "candidate_batch_approve";
        let confirm_widen = !batch && r["confirmWidenScope"] == true;
        let ids = if batch {
            r["ids"].as_array().ok_or(KbInvalidInput)?.clone()
        } else {
            vec![r["id"].clone()]
        };
        let (owner, items) = store.locked(|f, _| {
            let owner = team_files::owner(f, r["owner"].as_str())?;
            let target_teams = federation::teams_for_owner(f, &owner)?;
            let queue: Candidates = f.read_json(FILE)?.unwrap_or_default();
            let catalog = f.snapshot()?;
            let mut items = BTreeMap::new();
            for id in ids {
                let id = id.as_str().ok_or(KbInvalidInput)?;
                let v = queue
                    .get(id)
                    .filter(|v| v["status"] == "pending")
                    .ok_or(KbNotFound)?;
                if (batch || r["confirmSuspicious"] != true) && v["flags"] != json!([]) {
                    return Err(KbAccessDenied);
                }
                if let Some(feed) = v["underlyingFeed"].as_str() {
                    let entry_self_only = v["underlyingSelfOnly"].as_bool().unwrap_or(false)
                        || v["underlyingSourceId"]
                            .as_str()
                            .and_then(|sid| catalog.entries.get(sid))
                            .is_some_and(|e| e.self_only);
                    federation::check_widen_scope(
                        f,
                        feed,
                        entry_self_only,
                        &target_teams,
                        confirm_widen,
                    )?;
                }
                items.insert(id.to_owned(), v.clone());
            }
            Ok((owner, items))
        })?;
        store.ensure_pool()?;
        let mut approved_ids = Vec::new();
        for (id, v) in &items {
            let text = v["text"].as_str().ok_or(KbStoreCorrupt)?;
            let source = pool::MemoryIngestGateway::external(store, owner.clone(), text, id)?;
            let kb_ev: Option<crate::knowledge::kb_bridge::KbEvidenceLink> = v
                .get("kbEvidence")
                .filter(|val| !val.is_null())
                .and_then(|val| serde_json::from_value(val.clone()).ok());
            store.locked(|f, _| {
                if let Some(link) = kb_ev {
                    crate::knowledge::kb_bridge::save_evidence_link(f, &source.id, link)?;
                }
                let mut q: Candidates = f.read_json(FILE)?.ok_or(KbStoreCorrupt)?;
                q.insert(
                    id.clone(),
                    json!({"status":"approved","sourceId":source.id}),
                );
                f.write_json(FILE, &q)
            })?;
            approved_ids.push(source.id);
        }
        return Ok(json!({"approved": items.len(), "sourceIds": approved_ids}));
    }
    let mut parsed = Parsed::default();
    if matches!(
        action,
        "external_preview" | "external_stage" | "memory_import_export_bundle"
    ) {
        if action == "memory_import_export_bundle" {
            let bundle_val: Value = if let Some(b) = r.get("bundle").filter(|v| v.is_object()) {
                b.clone()
            } else if let Some(text) = r["text"].as_str() {
                serde_json::from_str(text.trim_start_matches('\u{feff}'))
                    .map_err(|_| KbInvalidInput)?
            } else {
                return Err(KbInvalidInput);
            };
            if bundle_val["schemaVersion"].as_str() != Some(export::EXPORT_SCHEMA_VERSION) {
                return Err(KbInvalidInput);
            }
            let arr = bundle_val["items"].as_array().ok_or(KbInvalidInput)?;
            for item in arr {
                if let Some(t) = item["text"].as_str().filter(|s| !s.trim().is_empty()) {
                    parsed.lines.push(t.to_owned());
                    if parsed.lines.len() > 500 {
                        return Err(KbLimitExceeded);
                    }
                }
            }
        } else if let Some(path) = r.get("filePath") {
            parsed.local_file(Path::new(path.as_str().ok_or(KbInvalidInput)?))?;
        } else if let Some(encoded) = r["zipBase64"].as_str() {
            if encoded.len() > 48 * 1024 * 1024 {
                return Err(KbLimitExceeded);
            }
            parsed.archive(
                &base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .map_err(|_| KbInvalidInput)?,
            )?;
        } else {
            let text_raw = r["text"].as_str().ok_or(KbInvalidInput)?;
            // Recognize versioned AgenTeam JSON export bundle directly
            if let Ok(bundle_val) =
                serde_json::from_str::<Value>(text_raw.trim_start_matches('\u{feff}'))
            {
                if bundle_val["schemaVersion"].as_str() == Some(export::EXPORT_SCHEMA_VERSION) {
                    if let Some(arr) = bundle_val["items"].as_array() {
                        for item in arr {
                            if let Some(t) =
                                item["text"].as_str().filter(|s| !s.trim().is_empty())
                            {
                                parsed.lines.push(t.to_owned());
                                if parsed.lines.len() > 500 {
                                    return Err(KbLimitExceeded);
                                }
                            }
                        }
                    }
                } else {
                    parsed.part(
                        if r["format"] == "json" {
                            "input.json"
                        } else {
                            "input.md"
                        },
                        text_raw.as_bytes(),
                    )?;
                }
            } else {
                parsed.part(
                    if r["format"] == "json" {
                        "input.json"
                    } else {
                        "input.md"
                    },
                    text_raw.as_bytes(),
                )?;
            }
        }
    }
    let should_stage = matches!(action, "external_stage" | "memory_import_export_bundle");
    store.locked(|f,_|{
    let mut q:Candidates=f.read_json(FILE)?.unwrap_or_default();
    if action=="candidates_list"{return Ok(json!({"items":q.values().filter(|v|v["status"]=="pending").collect::<Vec<_>>()}))}
    if action=="candidate_dismiss"{
        let id=r["id"].as_str().ok_or(KbInvalidInput)?;
        if !q.get(id).is_some_and(|v|v["status"]=="pending"){return Err(KbNotFound)}
        q.remove(id);f.write_json(FILE,&q)?;return Ok(json!(true))
    }
    let mut existing=BTreeMap::new();
    for row in federation::all(f)?{
        if let Some(text)=row["text"].as_str(){existing.insert(norm(text),row["id"].clone());}
    }
    let mut items=vec![];
    let mut added=0;
    for line in parsed.lines{
        let text=line.trim();
        if text.is_empty(){continue}
        if text.len()>4096{parsed.failures.push("item_too_long".into());continue}
        let lower=text.to_lowercase();
        if ["sk-","ghp_","akia","private key-----"].iter().any(|p|lower.contains(p))||text.split(|c:char|!c.is_ascii_digit()).any(|n|n.len()>=15)||crate::privacy::project(text)!=text{parsed.filtered+=1;continue}
        let hash=norm(text);
        let id=format!("ext:{hash}");
        let duplicate=q.contains_key(&id).then(||json!(id)).or_else(||existing.get(&hash).cloned());
        let flags=if suspicious(&lower){vec!["suspicious"]}else{vec![]};
        let v=json!({"id":id,"text":text,"flags":flags,"duplicateOf":duplicate,"proposedOwner":null,"status":"pending","normHash":hash});
        if duplicate.is_none(){
            existing.insert(hash,json!(id));
            if should_stage{q.insert(id,v.clone());added+=1;}
        }
        items.push(v);
    }
    if added>0{f.write_json(FILE,&q)?}
    Ok(json!({"items":items,"added":added,"failures":parsed.failures,"filteredSensitiveCount":parsed.filtered}))
 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    fn archive(name: &str, data: &[u8], link: bool) -> Vec<u8> {
        let mut z = zip::ZipWriter::new(Cursor::new(vec![]));
        let opts = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated);
        if link {
            z.add_symlink(name, "target", opts).unwrap();
        } else {
            z.start_file(name, opts).unwrap();
            z.write_all(data).unwrap();
        }
        z.finish().unwrap().into_inner()
    }
    #[test]
    fn rework_local_import_types_and_limits() {
        let tmp = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("test.TXT", b"- hello".to_vec()),
            ("test.md", b"- hello".to_vec()),
            ("test.json", br#"["hello"]"#.to_vec()),
            ("test.zip", archive("note.txt", b"- hello", false)),
        ] {
            let path = tmp.path().join(name);
            fs::write(&path, bytes).unwrap();
            let mut parsed = Parsed::default();
            parsed.local_file(&path).unwrap();
            assert_eq!(parsed.lines, ["hello"]);
        }
        let big = tmp.path().join("huge.zip");
        fs::File::create(&big)
            .unwrap()
            .set_len(64 * 1024 * 1024 + 1)
            .unwrap();
        assert_eq!(Parsed::default().local_file(&big), Err(KbLimitExceeded));
        let mut p = Parsed::default();
        p.archive(&archive("page.html", b"ignored", false)).unwrap();
        assert!(p.lines.is_empty());
    }
    #[test]
    fn wave_zip_boundaries_and_parent_cycle() {
        for (name, link) in [
            ("../escape.md", false),
            ("link.md", true),
            ("C:/path", false),
        ] {
            assert_eq!(
                Parsed::default().archive(&archive(name, b"plain", link)),
                Err(KbInvalidInput)
            );
        }
        for size in [100000, MAX + 1] {
            assert_eq!(
                Parsed::default().archive(&archive("large.md", &vec![b'x'; size], false)),
                Err(KbLimitExceeded)
            );
        }
        let mut p = Parsed::default();
        p.archive(&archive("bad.json", b"{", false)).unwrap();
        assert_eq!(p.failures.len(), 1);
        p.archive(&archive("memory.json",br#"[{"id":"b","parent":"a","text":"child"},{"id":"a","text":"parent"},{"id":"c","parent":"c","text":"cycle"}]"#,false)).unwrap();
        assert_eq!(p.lines, ["parent", "child", "cycle"]);
    }
}
