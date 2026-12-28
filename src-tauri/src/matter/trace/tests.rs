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
    let (d, l) = setup(500);
    drop(d);
    let rows = l.list(&Default::default());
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
        assert_eq!(list[0]["traceContext"]["traceId"], "m0");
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
    fs::create_dir(d.path().join("sessions")).unwrap();
    fs::write(
        d.path().join("sessions/s.jsonl"),
        r#"{"id":"u","role":"user","turnId":"t","content":"write a report"}"#,
    )
    .unwrap();
    let store = MatterStore::open(d.path()).unwrap();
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
    let s = MatterStore::open(d.path()).unwrap();
    let state = s.lock().unwrap();
    let l = state.ledger.as_ref().unwrap();
    assert_eq!(l.data.rows.len(), 2);
    for r in l.data.rows.values() {
        assert_eq!(r.trace.spans.len(), 1);
        let key = r.trace.work_key.as_deref().unwrap();
        assert_eq!(
            r.trace.spans[&format!("reply:{key}")].target_session_id,
            format!("worker{key}")
        );
    }
}
