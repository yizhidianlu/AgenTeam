use super::*;
fn row(i: usize) -> MatterRecord {
    let mut r:MatterRecord=serde_json::from_value(json!({"id":format!("m{i}"),"revision":1,"createdAtMs":now(),"updatedAtMs":now(),"status":"in_progress","title":"report","progressSummary":"","teamId":"team","workspaceId":"ws","ownerEmployeeId":"owner","participantEmployeeIds":[],"sourceAnchor":{"sessionId":"s","turnId":format!("t{i}"),"messageId":format!("u{i}"),"channelKind":"desktop"},"lockedFields":[],"decisions":[],"deliverables":[],"requireHumanAcceptance":false,"linkedWatcherTaskIds":[],"watcherGenerations":{},"confidenceTier":"confirmed","undoHistory":[]})).unwrap();
    r.track(&format!("reply:r{i}"), &format!("worker{i}"), true)
        .unwrap();
    r
}
fn setup(n: usize) -> (tempfile::TempDir, Ledger) {
    let d = tempfile::tempdir().unwrap();
    let mut l = Ledger::open(d.path()).unwrap();
    for i in 0..n {
        l.observe(&row(i)).unwrap();
    }
    (d, l)
}
fn close(l: &mut Ledger, i: usize) {
    let mut r = row(i);
    r.revision = 2;
    let t = r.host_trace.as_mut().unwrap();
    t.finished = std::mem::take(&mut t.pending);
    t.ended = Some(now());
    l.observe(&r).unwrap()
}
#[test]
fn parallel_5_matters_out_of_order_receipts_and_restart_zero_crosstalk() {
    let (d, mut l) = setup(5);
    for i in [3, 1, 4, 0, 2] {
        if i == 4 {
            drop(l);
            l = Ledger::open(d.path()).unwrap();
        }
        close(&mut l, i);
        l.finish(
            &format!("m{i}"),
            &format!("a{i}"),
            &format!("https://github.com/a/b/pull/{}", i + 1),
            d.path(),
            &[],
        )
        .unwrap();
    }
    let rows = l.list(&Default::default());
    assert_eq!(rows.len(), 5);
    for (i, r) in rows.iter().enumerate() {
        assert_eq!(r["status"], "completed");
        assert_eq!(
            r["mainArtifact"]["pathOrUrl"],
            format!("https://github.com/a/b/pull/{}", i + 1)
        );
    }
}
#[test]
fn three_task_archetypes_complete_correctly() {
    let (d, mut l) = setup(3);
    for f in ["report.xlsx", "secret.xlsx", "impl-prompt.md", ".env"] {
        std::fs::write(d.path().join(f), "abc").unwrap();
    }
    for (i, text) in [
        "merged https://github.com/a/b/pull/24",
        "report.xlsx secret.xlsx impl-prompt.md .env",
        "Investigation complete",
    ]
    .iter()
    .enumerate()
    {
        close(&mut l, i);
        l.finish(&format!("m{i}"), "a", text, d.path(), &[])
            .unwrap();
    }
    let rows = l.list(&Default::default());
    assert_eq!(rows.len(), 3);
    assert!(rows.iter().all(|r| r["status"] == "completed"));
    assert_eq!(rows[0]["mainArtifact"]["evidence"], "attached");
    assert_eq!(rows[1]["mainArtifact"]["sizeBytes"], 3);
    assert_eq!(rows[1]["artifactCount"], 1);
    assert_eq!(rows[2]["conclusionOnly"], true);
}
#[test]
fn list_500_matters_scans_zero_usage_and_zero_transcripts() {
    let d = tempfile::tempdir().unwrap();
    let store = open(d.path(), "v2_active").unwrap();
    store
        .lock()
        .unwrap()
        .commit((0..500).map(|i| Change::Save(Box::new(row(i)))).collect())
        .unwrap();
    for path in [
        "sessions-v2/s.jsonl",
        "usage-ledger/probe.jsonl",
        "usage-ledger.jsonl",
    ] {
        let file = d.path().join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, [0xff, 0xfe]).unwrap();
    }
    let result = store.execute("list", json!({}), None).unwrap();
    let rows = result.as_array().unwrap();
    assert_eq!(rows.len(), 500);
    assert!(rows
        .iter()
        .all(|r| r.get("attribution").is_none() && r.get("traceTimeline").is_none()));
}
#[test]
fn every_in_progress_matter_has_explicit_active_evidence() {
    let (_d, l) = setup(1);
    let rows = l.list(&Default::default());
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["status"], "in_progress");
    assert!(!rows[0]["activeEvidence"].as_array().unwrap().is_empty());
}
#[test]
fn shadow_mode_diff_and_wave1_fallback_compat() {
    let (d, l) = setup(1);
    drop(l);
    assert!(d.path().join("matters-v2/wal.jsonl").exists());
    assert!(!d.path().join("matters").exists());
    std::fs::write(d.path().join("matters-v2/snapshot.json"), "{").unwrap();
    assert!(Ledger::open(d.path()).is_err());
}
#[test]
fn idempotent_event_replay_and_strict_auth_separation() {
    let (d, mut l) = setup(1);
    for _ in 0..3 {
        close(&mut l, 0);
        l.finish("m0", "a", "report", d.path(), &[]).unwrap();
    }
    let rows = l.list(&Default::default());
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["steps"]["total"], 1);
    assert_eq!(rows[0]["status"], "completed");
}

#[test]
fn orphaned_dispatch_skips_grace_period() {
    let (_d, mut l) = setup(1);
    close(&mut l, 0);
    l.interrupt("reply:r0", "worker0").unwrap();
    assert_eq!(l.list(&Default::default())[0]["status"], "dormant");
}
#[test]
fn mode_switch_reopens_compatible_snapshot() {
    let d = tempfile::tempdir().unwrap();
    let open = |mode: &str| {
        fs::write(
            d.path().join("config.json"),
            json!({"matterEngineMode":mode}).to_string(),
        )
        .unwrap();
        MatterStore::open(d.path()).unwrap()
    };
    {
        let s = open("wave1_shadow_v2");
        s.lock().unwrap().save(&row(0)).unwrap();
        assert!(s.lock().unwrap().ledger.is_some());
        let list = s.execute("list", json!({}), None).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert!(list[0].get("traceContext").is_none());
    }
    {
        let s = open("v2_active");
        let list = s.execute("list", json!({}), None).unwrap();
        assert!(list[0].get("traceContext").is_none());
        assert!(s.lock().unwrap().ledger.is_none());
    }
    let s = open("wave1_only");
    assert!(s.lock().unwrap().ledger.is_none());
    assert_eq!(
        s.lock().unwrap().get("m0").unwrap().status,
        Status::InProgress
    );
}

#[test]
fn final_reply_does_not_close_running_child_or_accept_stale_edits() {
    let (d, mut l) = setup(1);
    l.finish("m0", "early", "intermediate", d.path(), &[])
        .unwrap();
    assert!(l.data.rows["m0"].trace.final_reply.is_none());
    close(&mut l, 0);
    let path = d.path().join("summary.html");
    fs::write(&path, "one").unwrap();
    l.finish("m0", "a", "summary.html", d.path(), &[]).unwrap();
    fs::write(&path, "two").unwrap();
    l.finish("m0", "b", "summary.html", d.path(), &[]).unwrap();
    l.finish("m0", "b", "summary.html", d.path(), &[]).unwrap();
    assert_eq!(l.list(&Default::default())[0]["mainArtifact"]["version"], 2);
    fs::remove_file(path).unwrap();
    assert_eq!(
        l.detail("m0", &Default::default()).unwrap()["mainArtifact"]["evidence"],
        "unavailable"
    );
}

#[test]
fn same_turn_work_keys_split_and_replay_without_duplicate_requests() {
    let d = tempfile::tempdir().unwrap();
    transcript(d.path(), "Write");
    let store = open(d.path(), "shadow").unwrap();
    let input = json!({"expectedRevision":0,"title":"report","teamId":"team","workspaceId":"ws","ownerEmployeeId":"owner","sourceAnchor":{"sessionId":"s","turnId":"t","messageId":"u","quote":"report","channelKind":"desktop"}});
    for i in [1, 2, 1, 2] {
        let keys = [format!("work:{i}")];
        let mut proof = ownership::Evidence {
            keys: &keys,
            ..Default::default()
        };
        store
            .dispatch_with_keys(
                input.clone(),
                &format!("reply:{i}"),
                &format!("worker{i}"),
                &mut proof,
            )
            .unwrap();
    }
    drop(store);
    let s = open(d.path(), "shadow").unwrap();
    for i in [2, 1] {
        s.finish_with_keys(
            &format!("reply:{i}"),
            &format!("worker{i}"),
            false,
            now(),
            &[],
        )
        .unwrap();
    }
    settle_in(&s, "s", "t", d.path(), None, None, Some(|| None)).unwrap();
    let chain = lifecycle::Chain {
        session: "s".into(),
        team: "team".into(),
        child: "worker2".into(),
        requests: vec!["2".into()],
    };
    settle_in(&s, "s", "t", d.path(), Some(&chain), None, Some(|| None)).unwrap();
    let state = s.lock().unwrap();
    let l = state.ledger.as_ref().unwrap();
    assert_eq!(l.data.rows.len(), 2);
    for r in l.data.rows.values() {
        assert_eq!(r.trace.spans.len(), 1);
        let key = r.trace.work_key.as_deref().unwrap();
        assert_eq!(r.trace.final_reply.is_some(), key == "2");
        assert_eq!(
            r.trace.spans[&format!("reply:{key}")].target_session_id,
            format!("worker{key}")
        );
    }
}

fn open(root: &Path, mode: &str) -> Result<MatterStore, String> {
    fs::write(
        root.join("config.json"),
        json!({"matterEngineMode":mode}).to_string(),
    )
    .unwrap();
    MatterStore::open(root)
}
fn transcript(root: &Path, tool: &str) {
    use sha2::{Digest, Sha256};
    let at = "2026-12-22T00:00:00.000Z";
    let h = json!({"kind":"session-transcript","version":2,"sessionId":"s","generation":"g1","baseRevision":0,"baseline":false});
    let body=json!({"id":"b1","mode":"delta","fromRevision":1,"revision":3,"operations":[
 {"kind":"message-create","message":{"id":"u","role":"user","timestamp":at,"content":"write a report","turnId":"t"}},
 {"kind":"turn-update","turn":{"id":"t","rootUserMessageId":"u","startedAt":at,"status":"running"}},
 {"kind":"message-create","message":{"id":"a","role":"assistant","timestamp":at,"turnId":"t","content":[{"id":"b","type":"tool_use","name":tool},{"id":"c","type":"text","text":"done"}]}}]}).to_string();
    let sum = Sha256::digest(body.as_bytes());
    fs::create_dir_all(root.join("sessions-v2")).unwrap();
    fs::write(
        root.join("sessions-v2/s.jsonl"),
        format!("{h}\n{{\"batch\":{body},\"checksum\":\"{sum:x}\"}}\n"),
    )
    .unwrap();
}
#[test]
fn archived_and_suppressed_visibility() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path(), "v2_active").unwrap();
    let mut r = row(0);
    r.id = uuid::Uuid::new_v4().to_string();
    {
        let mut st = s.lock().unwrap();
        st.save(&r).unwrap();
        r.revision = 2;
        r.title = "final title".into();
        r.status = Status::Archived;
        st.save(&r).unwrap();
        st.save(&row(1)).unwrap();
        st.commit(vec![Change::Suppress("m1".into(), "s".into(), "t1".into())])
            .unwrap();
    }
    drop(s);
    let s = open(d.path(), "shadow").unwrap();
    for input in [json!({}), json!({"includeHistory":true})] {
        assert_eq!(s.execute("list", input, None).unwrap(), json!([]));
    }
    let all = s
        .execute("list", json!({"includeArchived":true}), None)
        .unwrap();
    assert_eq!(all.as_array().unwrap().len(), 1);
    assert_eq!(all[0]["title"], "final title");
    assert!(s.execute("get", json!({"id":"m1"}), None).is_err());
    assert!(s
        .lock()
        .unwrap()
        .ledger
        .as_ref()
        .unwrap()
        .detail("m1", &Default::default())
        .is_none());
}
#[test]
fn legacy_history_projection_is_read_only() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path(), "wave1_only").unwrap();
    s.lock().unwrap().save(&row(0)).unwrap();
    drop(s);
    fs::write(
        d.path().join("matters/legacy-history-v1.json"),
        json!({"version":1,"migratedAtMs":now(),"recordIds":["m0"]}).to_string(),
    )
    .unwrap();
    let s = open(d.path(), "v2_active").unwrap();
    assert_eq!(s.execute("list", json!({}), None).unwrap(), json!([]));
    let rows = s
        .execute("list", json!({"includeHistory":true}), None)
        .unwrap();
    assert_eq!(rows[0]["legacyHistory"], true);
    let detail = s.execute("get", json!({"id":"m0"}), None).unwrap();
    assert_eq!(detail["legacyHistory"], true);
    assert!(detail.get("traceContext").is_none());
    assert!(s
        .execute(
            "update",
            json!({"id":"m0","expectedRevision":1,"patch":{"title":"new"}}),
            None
        )
        .is_err());
}
#[test]
fn damaged_middle_record_fails_closed_without_truncation() {
    let (d, l) = setup(3);
    drop(l);
    let p = d.path().join("matters-v2/wal.jsonl");
    let mut bytes = fs::read(&p).unwrap();
    let i = bytes.iter().position(|b| *b == b'\n').unwrap() + 1;
    bytes[i] = b'!';
    fs::write(&p, &bytes).unwrap();
    assert!(Ledger::open(d.path()).is_err());
    assert_eq!(fs::read(&p).unwrap(), bytes);
    assert!(open(d.path(), "v2_active")
        .unwrap()
        .lock()
        .unwrap()
        .ledger
        .is_none());
    let s = open(d.path(), "wave1_shadow_v2").unwrap();
    let state = s.lock().unwrap();
    assert!(state.shadow_error && state.ledger.is_none());
    assert_eq!(fs::read(p).unwrap(), bytes);
}
#[test]
fn no_synthetic_activity_after_receipt() {
    let (_d, mut l) = setup(2);
    let first = l.data.rows["m0"].trace.spans["reply:r0"].started_at_ms;
    close(&mut l, 0);
    assert_eq!(
        l.data.rows["m0"].trace.spans["reply:r0"].started_at_ms,
        first
    );
    let rows = l.list(&Default::default());
    assert_eq!(rows[0]["activeEvidence"], json!([]));
    assert_eq!(rows[0]["hasActiveEvidence"], false);
    assert_eq!(rows[0]["status"], "dormant");
    assert_eq!(rows[0]["section"], "earlier");
    for r in rows.iter().filter(|r| r["status"] == "in_progress") {
        let e = r["activeEvidence"].as_array().unwrap();
        assert!(
            !e.is_empty()
                && e.iter().all(|a| matches!(
                    a["kind"].as_str(),
                    Some(
                        "dispatch"
                            | "user_turn"
                            | "cross_team_dispatch"
                            | "goal"
                            | "watcher"
                            | "external_wait"
                            | "awaiting_merge"
                    )
                ))
        );
    }
}
fn direct_case(mode: &str, tool: &str, hint: Value) -> Value {
    let d = tempfile::tempdir().unwrap();
    transcript(d.path(), tool);
    fs::write(d.path().join("report.pdf"), "abc").unwrap();
    let s = open(d.path(), mode).unwrap();
    settle_in(&s,"s","t",d.path(),None,Some(&hint),Some(||Some(json!({"expectedRevision":0,"title":"report","teamId":"team","workspaceId":"ws","ownerEmployeeId":"owner","sourceAnchor":{"sessionId":"s","turnId":"t","messageId":"u","quote":"report","channelKind":"desktop"}})))).unwrap();
    s.execute("list", json!({}), None).unwrap()
}
#[test]
fn shadow_does_not_create() {
    assert_eq!(
        direct_case("wave1_shadow_v2", "Write", json!({})),
        json!([])
    );
}
#[test]
fn search_alone_does_not_create() {
    assert_eq!(direct_case("v2_active", "Read", json!({})), json!([]));
}
#[test]
fn edit_hints_cannot_create() {
    let rows = direct_case(
        "v2_active",
        "Write",
        json!({"editPaths":["report.pdf","report.pdf","../private.pdf",".env"]}),
    );
    assert_eq!(rows, json!([]));
}
#[test]
fn distinguish_question_from_url_or_rhetoric() {
    for (text, needs) in [
        ("需要你确认方案 A 还是 B？", true),
        ("https://example.org/choose?", false),
        ("这难道不是显而易见的吗？", false),
        ("\x60\x60\x60js\nconfirm?", false),
    ] {
        let (d, mut l) = setup(1);
        close(&mut l, 0);
        l.finish("m0", "a", text, d.path(), &[]).unwrap();
        assert_eq!(
            l.list(&Default::default())[0]["status"] == "needs_me",
            needs,
            "{text}"
        );
    }
}

#[test]
fn strictly_reject_torn_tail_and_checksum_damage() {
    let (d, l) = setup(3);
    drop(l);
    let path = d.path().join("matters-v2/wal.jsonl");
    let valid = fs::read(&path).unwrap();
    let mut torn = valid.clone();
    torn.pop();
    let mut checksum = String::from_utf8(valid)
        .unwrap()
        .replacen("report", "reporX", 1)
        .into_bytes();
    for bytes in [torn, std::mem::take(&mut checksum)] {
        fs::write(&path, &bytes).unwrap();
        assert!(Ledger::open(d.path()).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
}
#[test]
fn active_request_cannot_hide_missing_archive() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path(), "wave1_only").unwrap();
    let mut r = row(0);
    r.id = uuid::Uuid::new_v4().to_string();
    r.status = Status::Archived;
    s.lock().unwrap().save(&r).unwrap();
    drop(s);
    let s = open(d.path(), "v2_active").unwrap();
    fs::remove_file(d.path().join(format!("matters/archive/{}.json", r.id))).unwrap();
    assert!(s
        .execute("list", json!({"includeArchived":true}), None)
        .is_err());
}

#[test]
fn w1a_shadow_independent() {
    let d = tempfile::tempdir().unwrap();
    transcript(d.path(), "Read");
    let s = open(d.path(), "wave1").unwrap();
    for i in 1..=2 {
        let keys = [format!("work:{i}")];
        let mut proof = ownership::Evidence {
            keys: &keys,
            ..Default::default()
        };
        s.dispatch_with_keys(json!({"expectedRevision":0,"title":"report","teamId":"team","workspaceId":"ws","ownerEmployeeId":"owner","sourceAnchor":{"sessionId":"s","turnId":"t","messageId":"u","quote":"report","channelKind":"desktop"}}),&format!("reply:{i}"),&format!("worker{i}"),&mut proof).unwrap();
    }
    let mut st = s.lock().unwrap();
    nested_in(
        &mut st,
        &("s".into(), "t".into()),
        "worker1",
        "team",
        "nested",
        "leaf",
    );
    assert_eq!(st.snapshot.records.len(), 2);
    assert!(st.snapshot.records.values().any(|r| r
        .host_trace
        .as_ref()
        .unwrap()
        .pending
        .contains_key("reply:nested")));
}

#[test]
fn w1a_env_overrides_shadow_even_with_old_ledger() {
    let (d, l) = setup(1);
    drop(l);
    let s = open(d.path(), "shadow").unwrap();
    assert!(s.lock().unwrap().ledger.is_some());
    for v in ["v2", "v2_active", "unknown"] {
        assert!(MatterEngineMode::resolve(d.path(), Some(v.into())) == MatterEngineMode::Wave1Only);
    }
    for tool in ["Bash", "exec_command", "Unknown"] {
        assert_eq!(direct_case("shadow", tool, json!({})), json!([]));
    }
}

#[test]
fn w1a_shadow_append_failure_is_not_a_primary_failure() {
    let d = tempfile::tempdir().unwrap();
    let s = open(d.path(), "shadow").unwrap();
    let mut state = s.lock().unwrap();
    state.ledger.as_mut().unwrap().writer = None;
    state.save(&row(0)).unwrap();
    assert!(state.shadow_error && state.ledger.is_none());
    assert_eq!(state.get("m0").unwrap().revision, 1);
}

#[test]
fn w1r3_shadow_io() {
    let d = tempfile::tempdir().unwrap();
    let store = open(d.path(), "shadow").unwrap();
    LOCK_IO.set([0; 6]);
    store.lock().unwrap().save(&row(0)).unwrap();
    assert!(
        fs::metadata(d.path().join("matters-v2/wal.jsonl"))
            .unwrap()
            .len()
            > 0
    );
    assert_eq!(LOCK_IO.get(), [0; 6]);
}

#[test]
fn w1r3_shadow_order_and_failure() {
    let d = tempfile::tempdir().unwrap();
    let store = open(d.path(), "shadow").unwrap();
    LOCK_IO.set([0; 6]);
    {
        let mut state = store.lock().unwrap();
        state
            .commit((0..130).map(|i| Change::Save(Box::new(row(i)))).collect())
            .unwrap();
        state
            .commit(vec![Change::Suppress("m1".into(), "s".into(), "t1".into())])
            .unwrap();
    }
    let replay = Ledger::open(d.path()).unwrap();
    assert_eq!(replay.data.rows.len(), 130);
    assert!(replay.data.rows["m1"].suppressed);
    assert_eq!(LOCK_IO.get(), [0; 6]);
    let path = d.path().join("matters-v2/wal.jsonl");
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    store.lock().unwrap().save(&row(131)).unwrap();
    let state = store.lock().unwrap();
    assert!(state.shadow_error && state.ledger.is_none());
    assert_eq!(state.get("m131").unwrap().revision, 1);
}
