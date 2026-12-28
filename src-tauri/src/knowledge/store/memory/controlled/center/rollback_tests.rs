use super::*;
use crate::plaud_connector::{
    error::PlaudResult,
    http::{PlaudHttp, Request, Response},
    region::PlaudRegion,
    state::StateFile,
    vault::{MemoryPlaudVault, PlaudCredential, PlaudVault},
    PlaudConnector,
};
use std::sync::Arc;

struct Offline;
impl PlaudHttp for Offline {
    fn send(&self, _: Request) -> PlaudResult<Response> {
        panic!("disabled Plaud contacted the network")
    }
}

fn existing_files(dir: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            existing_files(&path, files);
        } else if path.extension().is_some_and(|s| s == "md")
            || path.file_name().is_some_and(|s| s == "kb.json")
        {
            files.insert(path.clone(), fs::read(path).unwrap());
        }
    }
}

fn assert_no_mail(dir: &Path) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            assert_no_mail(&path);
        } else {
            assert!(!path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .to_lowercase()
                .contains("mail"));
            assert!(!String::from_utf8_lossy(&fs::read(path).unwrap())
                .contains("UNADMITTED_MAIL_SENTINEL"));
        }
    }
}

#[tokio::test]
async fn legacy_user_directory_upgrade_and_rollback_preserves_existing_files_byte_for_byte() {
    let tmp = tempfile::tempdir().unwrap();
    let app = tmp.path().join(".agenteam");
    let home = app.join("projects/alpha");
    for (path, text) in [
        ("profile/USER.md", "用户偏好\r\n先给结论\r\n"),
        ("projects/alpha/.claude/rules/01-IDENTITY.md", "身份\n"),
        ("projects/alpha/.claude/rules/03-USER.md", "团队观察\r\n"),
        (
            "projects/alpha/.claude/rules/04-MEMORY.md",
            "# 长期记忆\r\n保留这段原文\r\n",
        ),
        ("projects/alpha/memory/topics/arch.md", "架构主题\n"),
        ("projects/alpha/memory/2026-12-27.md", "日记\n"),
        ("mail/inbox.eml", "UNADMITTED_MAIL_SENTINEL"),
    ] {
        let file = app.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    let store = KnowledgeStore::new(app.clone());
    let kb = store
        .create(KnowledgeBasePatch {
            name: Some("已有知识库".into()),
            ..Default::default()
        })
        .unwrap();
    let wiki = store
        .write_wiki_page(
            &kb.id,
            "topics/Design.md",
            "# 设计\n\n旧版资料\n",
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(wiki.facts.status, SourceStatus::Ready);
    let (_, chunks) = store.search_document(&kb.id, &wiki.id).unwrap().unwrap();
    let reference = format!("kb://{}/{}#{}", kb.id, wiki.id, chunks[0].chunk_id);
    store.resolve_ref(&reference).unwrap();
    for (path, v) in [
        (
            "projects.json",
            json!([{"id":"alpha","agentId":"worker","path":home}]),
        ),
        (
            "config.json",
            json!({"agents":[{"id":"worker","name":"一组","knowledgeBaseIds":[kb.id]}],"disabledOfficialPlugins":["plaud"]}),
        ),
        (
            "plaud_connector.json",
            json!({"region":PlaudRegion::Ai,"connectedAtMs":1,"items":{}}),
        ),
    ] {
        fs::write(app.join(path), v.to_string()).unwrap();
    }
    store.ensure_pool().unwrap();
    let actor = Principal {
        agent: "worker".into(),
        session: "test".into(),
        project: Some("alpha".into()),
        audience: Audience::Desktop,
        generation: 1,
    };
    let note = |text: &str| {
        store
            .controlled(&actor, "note", json!({"text":text}))
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let user = note("既有个人记忆");
    let team = note("未确认的团队记忆");
    store
        .locked(|f, _| {
            let mut c = f.snapshot()?;
            c.entries.get_mut(&user).unwrap().scopes = BTreeSet::from(["user".into()]);
            c.entries.get_mut(&team).unwrap().scopes = BTreeSet::from(["team:alpha".into()]);
            c.publish(f)
        })
        .unwrap();
    drop(store);
    let memory = app.join("knowledge/memory");
    let audit = memory.join("team-scope-audit-v1.json");
    if audit.exists() {
        fs::remove_file(&audit).unwrap();
    }
    let mut before = BTreeMap::new();
    existing_files(&app, &mut before);
    assert!(before.contains_key(&app.join("knowledge").join(&kb.id).join("kb.json")));
    let verify = |store: &KnowledgeStore| {
        for (path, bytes) in &before {
            assert_eq!(&fs::read(path).unwrap(), bytes, "{}", path.display());
        }
        assert_no_mail(&memory);
        assert!(store.controlled(&actor, "read", json!({"id":user})).is_ok());
        assert_eq!(
            store.controlled(&actor, "read", json!({"id":team})),
            Err(KbNotFound)
        );
        store.resolve_ref(&reference).unwrap();
    };
    let store = KnowledgeStore::new(app.clone());
    let page = store.center(json!({"action":"views","limit":1})).unwrap();
    assert!(page["nextCursor"].is_string());
    store
        .center(json!({"action":"views","limit":1,"cursor":page["nextCursor"]}))
        .unwrap();
    let ai = store
        .center(json!({"action":"ai_view","workspaceId":"alpha"}))
        .unwrap();
    assert_eq!(ai["searchable"]["boundKnowledgeBases"][0]["id"], kb.id);
    store.review_profiles(Default::default()).unwrap();
    let view = store
        .center(json!({"action":"views","category":"long_term"}))
        .unwrap();
    let block = &view["items"][0];
    store
        .center(
            json!({"action":"lock","id":block["id"],"revision":block["revision"],"locked":true}),
        )
        .unwrap();
    for action in ["external_preview", "external_stage"] {
        let r = store
            .center(json!({"action":action,"text":"- 需要人工确认的偏好"}))
            .unwrap();
        assert_eq!(r["items"].as_array().unwrap().len(), 1);
    }
    let vault = Arc::new(MemoryPlaudVault::default());
    vault
        .save(&PlaudCredential {
            account_id: None,
            region: PlaudRegion::Ai,
            client_id: "mock".into(),
            token_endpoint: "mock".into(),
            access_token: "mock".into(),
            refresh_token: None,
            expires_at_ms: u64::MAX,
        })
        .unwrap();
    let connector = PlaudConnector::new(
        Arc::new(Offline),
        vault,
        StateFile::new(app.join("plaud_connector.json")),
    );
    let status = connector.status().await.unwrap();
    assert!(!status.plugin_enabled && status.stopped_by_disabled_plugin);
    verify(&store);
    drop(store);
    for name in [
        "file-locks",
        "external-candidates.json",
        "team-scope-audit-v1.json",
    ] {
        fs::rename(memory.join(name), tmp.path().join(name)).unwrap();
    }
    let reopened = KnowledgeStore::new(app);
    reopened.locked(|f, _| f.snapshot()).unwrap();
    reopened.review_profiles(Default::default()).unwrap();
    verify(&reopened);
}
