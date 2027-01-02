use super::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

fn fixtures(name: &str) -> Vec<Value> {
    let root =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/device_link/contract_fixtures");
    let bytes = std::fs::read(root.join(name)).unwrap();
    assert!(include_str!("contract_fixtures/SHA256SUMS.txt")
        .lines()
        .any(|line| line == format!("{:x}  {}", Sha256::digest(&bytes), name)));
    serde_json::from_slice(&bytes).unwrap()
}
#[test]
fn stale_echo() {
    let mut s = commands::session(None);
    s.generation = 8;
    let rid = "00000000-0000-4000-8000-000000000001";
    for (g, op, code) in [(7, "state", "ACCOUNT_GEN_STALE"), (8, "bad", "BAD_INPUT")] {
        let frame = s
            .decode(json!({"call":{"requestId":rid,"accountGeneration":g,"action":{"op":op}}}))
            .unwrap_err();
        assert_eq!(frame["code"], code);
        assert_eq!(frame["request_id"], rid);
    }
}
#[test]
fn pairing_scene() {
    let mut s = commands::session(None);
    s.view["pairings"] = json!([{"state":"claimed"}]);
    assert_eq!(s.result(Value::Null, "OK")["scene"], "S1");
}
#[test]
fn frozen() {
    let mut total = 0;
    for line in include_str!("contract_fixtures/SHA256SUMS.txt").lines() {
        total += fixtures(line.split_once("  ").unwrap().1).len();
    }
    assert_eq!(total, 35);
}
#[test]
fn sas_vectors() {
    for f in fixtures("factor-sas.json")
        .iter()
        .filter(|f| f["layer"] == "ipc")
    {
        let result = sas_grid(f["input"]["sasHex"].as_str().unwrap());
        match result {
            Ok((rows, gray)) => {
                assert_eq!(json!({"rows":rows,"gray":gray}), f["expected"]["output"])
            }
            Err(e) => assert_eq!(e, f["expected"]["code"]),
        }
    }
}
#[test]
fn publication() {
    for f in fixtures("publish.json") {
        let p = &f["initial"];
        let r = &f["input"];
        let action = reconcile(
            p,
            r,
            Some(
                &json!({"ver":4,"last_publish_ver":4,"live":true,"cause":"publish","publish_op_id":"01900000-0000-7000-8000-000000000002","manifest_sha256":"b".repeat(64)}),
            ),
        );
        assert_eq!(
            json!({"action":action,"repost":(action=="retry").then_some(p)}),
            f["expected"]["output"]
        );
    }
}
#[test]
fn invalidate_once_and_budget_pages() {
    for f in fixtures("state-sse.json") {
        let mut r = Recovery::default();
        let i = &f["input"];
        let mut gets = 0;
        let mut seq = f["initial"]["seq"].as_u64().unwrap();
        let mut stream = stream::Events::default();
        for _ in 0..i["lease_updates"].as_u64().unwrap_or(0) {
            let update = format!("id: {}\nevent: transfer\ndata: {{}}\n\n", seq + 1);
            if stream.feed(update.as_bytes(), &mut seq).is_err() {
                r.invalidate(0)
            }
        }
        if let Some(first) = i["events"].as_array().and_then(|events| events.first()) {
            let gap = format!("id: {}\nevent: tick\n\n", first[1]);
            assert_eq!(stream.feed(gap.as_bytes(), &mut seq), Err("CURSOR_EXPIRED"));
        }
        assert!(!r.page(0));
        let pages = f["initial"]["pages"].as_u64().unwrap();
        if let Some(events) = i["events"].as_array() {
            for event in events {
                r.invalidate(event[0].as_u64().unwrap());
            }
            assert_eq!(r.due, Some(500));
            assert!(!r.page(499));
            for _ in 0..pages {
                gets += u64::from(r.page(500));
            }
        }
        if let Some(gaps) = i["gap_ms"].as_array() {
            for gap in gaps {
                let t = gap.as_u64().unwrap();
                r.invalidate(t);
                for _ in 0..pages {
                    gets += u64::from(r.page(t + 500));
                }
            }
            assert!(!r.page(60499));
            assert!(r.page(60500));
        }
        assert_eq!(gets, f["expected"]["output"]["state_gets"]);
    }
}
#[test]
fn active_deadline_and_late_packets() {
    let f = &fixtures("ticket-lease.json")[0];
    let mut lease = Lease::default();
    for (i, step) in f["input"].as_array().unwrap().iter().enumerate().skip(1) {
        let sent = step["ms"].as_u64().unwrap();
        let response = &f["expected"]["output"][i];
        let effective = response["effective_lease_until"].as_u64().unwrap();
        assert!(lease.renew(
            i as u64,
            sent,
            sent + 1,
            effective - sent,
            effective,
            response["transfer_deadline_ms"].as_u64().unwrap()
        ));
    }
    assert_eq!(lease.until, 78001);
    assert!(!lease.renew(1, 60000, 60002, 29000, 89000, 1850000));
    assert!(!lease.renew(4, 70000, 78002, 29000, 99000, 1850000));
}

#[test]
fn image_claim() {
    for f in fixtures("ipc-preview-export.json") {
        let a = &f["initial"];
        let i = &f["input"];
        let e = &f["expected"];
        let token = a["token"]
            .as_str()
            .unwrap_or("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8");
        let generation = a["generation"].as_u64().unwrap_or(7);
        let mut img = Image::new(generation, "P", "T", 1, 100, vec![0, 0, 0, 255], token);
        if f["id"] == "open" {
            assert_eq!(e["output"]["payload"]["oneTimeClaimToken"], token);
            continue;
        }
        if a["used"] == true {
            img.claim(generation, "P", "main", token, 0).unwrap();
        }
        let result = img.claim(
            i["accountGeneration"].as_u64().unwrap(),
            i["previewId"].as_str().unwrap(),
            i["channel"].as_str().unwrap(),
            i["token"].as_str().unwrap(),
            1,
        );
        assert_eq!(result.err().unwrap_or("OK"), e["code"]);
        if result.is_ok() {
            assert_eq!(
                json!(img.next(7, "T", 1, 2).unwrap().unwrap()),
                e["output"]["chunks"][0]
            );
            assert_eq!(img.claim(7, "P", "main", token, 3), Err("NOT_FOUND"));
        }
    }
}
#[test]
fn image_stream_cutoff() {
    let mut img = Image::new(7, "P", "T", 1, 100, vec![0; 65540], "token");
    assert_eq!(img.claim(7, "P", "popout", "token", 0), Err("NOT_FOUND"));
    img.claim(7, "P", "main", "token", 1).unwrap();
    let chunk = img.next(7, "T", 1, 2).unwrap().unwrap();
    assert_eq!(chunk.rgba.len(), 65536);
    assert!(!chunk.last);
    assert_eq!(img.next(7, "T", 1, 100), Err("LEASE_EXPIRED"));
}
#[test]
fn file_frames() {
    for n in [0, 1, 262144, 262145, 524288] {
        let data = vec![42u8; n];
        let hash = format!("{:x}", Sha256::digest(&data));
        let mut wire = vec![];
        send_file(&data[..], &mut wire, n as u64, &hash).unwrap();
        let mut output = vec![];
        receive_file(&wire[..], &mut output, n as u64, &hash).unwrap();
        assert_eq!(output, data);
        for offset in [0, 4, 8, 10, wire.len() - 1] {
            wire[offset] ^= 1;
            assert!(receive_file(&wire[..], std::io::sink(), n as u64, &hash).is_err());
            wire[offset] ^= 1;
        }
    }
}
#[test]
fn safe_file() {
    let d = tempfile::tempdir_in(dirs::home_dir().unwrap()).unwrap();
    let path = d.path().join("one.txt");
    std::fs::write(&path, b"abc").unwrap();
    assert_eq!(
        source_digest(d.path(), "one.txt".as_ref()).unwrap(),
        format!("{:x}", Sha256::digest(b"abc"))
    );
    std::fs::hard_link(&path, d.path().join("second")).unwrap();
    assert!(source_digest(d.path(), "one.txt".as_ref()).is_err());
}
#[cfg(windows)]
#[test]
fn ntfs_mark() {
    let d = tempfile::tempdir_in(dirs::home_dir().unwrap()).unwrap();
    let path = d.path().join("tmp");
    std::fs::write(&path, b"x").unwrap();
    mark_download(&path).unwrap();
    assert_eq!(
        std::fs::read(d.path().join("tmp:Zone.Identifier")).unwrap(),
        b"[ZoneTransfer]\r\nZoneId=3\r\n"
    );
}

fn pump(
    server: &mut rustls::ServerConnection,
    client: &mut rustls::ClientConnection,
) -> Result<(), String> {
    for _ in 0..128 {
        let mut data = Vec::new();
        while client.wants_write() {
            client.write_tls(&mut data).unwrap();
        }
        let mut slice = data.as_slice();
        while !slice.is_empty() {
            server.read_tls(&mut slice).unwrap();
            server.process_new_packets().map_err(|e| e.to_string())?;
        }
        data.clear();
        while server.wants_write() {
            server.write_tls(&mut data).unwrap();
        }
        let mut slice = data.as_slice();
        while !slice.is_empty() {
            client.read_tls(&mut slice).unwrap();
            client.process_new_packets().map_err(|e| e.to_string())?;
        }
        if !client.wants_write()
            && !server.wants_write()
            && !client.is_handshaking()
            && !server.is_handshaking()
        {
            return Ok(());
        }
    }
    Err("timeout".into())
}
#[test]
fn inner_handshake() {
    use rcgen::PublicKeyData;
    use std::io::{Read, Write};
    let a = rcgen::KeyPair::generate().unwrap();
    let b = rcgen::KeyPair::generate().unwrap();
    let (mut s, mut c) = tls_pair(
        &a,
        &b,
        &a.subject_public_key_info(),
        &b.subject_public_key_info(),
    )
    .unwrap();
    pump(&mut s, &mut c).unwrap();
    assert_eq!(s.alpn_protocol(), Some(&b"agenteam-device-link/1"[..]));
    assert_eq!(c.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3));
    let ctx = json!({"u":"u","e":2,"transfer_id":"t","lease_epoch":1,"edge_gen":2,"source":"s","reader":"r","share_id":"i","share_version":4,"op":"fetch","max_bytes":2000000});
    let bytes = serde_json::to_vec(&ctx).unwrap();
    c.writer().write_all(&bytes).unwrap();
    pump(&mut s, &mut c).unwrap();
    let mut buf = vec![0; bytes.len()];
    s.reader().read_exact(&mut buf).unwrap();
    validate_context(&ctx, &buf).unwrap();
    let mut wrong = ctx.clone();
    wrong["edge_gen"] = json!(1);
    assert!(validate_context(&wrong, &buf).is_err());
    for data in [vec![], vec![7; 300000]] {
        let mut wire = vec![];
        let hash = format!("{:x}", Sha256::digest(&data));
        send_file(&data[..], &mut wire, data.len() as u64, &hash).unwrap();
        let mut received = vec![];
        for part in wire.chunks(8192) {
            s.writer().write_all(part).unwrap();
            pump(&mut s, &mut c).unwrap();
            let mut b = vec![0; part.len()];
            c.reader().read_exact(&mut b).unwrap();
            received.extend(b);
        }
        let mut out = vec![];
        receive_file(&received[..], &mut out, data.len() as u64, &hash).unwrap();
        assert_eq!(data, out);
    }
    for (ap, bp) in [(&a, &a), (&b, &b)] {
        let (mut s, mut c) = tls_pair(
            &a,
            &b,
            &ap.subject_public_key_info(),
            &bp.subject_public_key_info(),
        )
        .unwrap();
        assert!(pump(&mut s, &mut c).is_err());
    }
}

#[test]
fn closed_call() {
    let rid = "00000000-0000-4000-8000-000000000001";
    for f in fixtures("ipc-view.json").iter().take(2) {
        let mut raw = f["input"].clone();
        raw["request_id"] = json!(rid);
        let result = parse_call(raw, f["initial"]["generation"].as_u64().unwrap());
        assert_eq!(result.err().unwrap_or("OK"), f["expected"]["code"]);
    }
    let good = json!({"requestId":rid,"accountGeneration":3,"action":{"op":"revokeEdge","pairingId":rid,"edgeGen":2}});
    assert!(parse_call(json!({"call":good}), 3).is_ok());
    for bad in [
        json!({"call":good,"x":1}),
        json!({"request_id":rid,"action":{"op":"state"}}),
        json!({"request_id":rid,"account_generation":null,"action":{"op":"reset"}}),
        json!({"request_id":rid,"account_generation":3,"action":{"op":"state","x":0}}),
        json!({"request_id":rid,"account_generation":3,"action":{"op":"revoke","id":rid}}),
    ] {
        assert_eq!(parse_call(bad, 3), Err("BAD_INPUT"));
    }
}
#[test]
fn transcript_digest() {
    let mut t = json!([
        "DL1",
        "https://api.agenteamhub.com",
        "u",
        "1",
        "pair",
        "add_edge",
        2,
        "a",
        "la",
        "pa",
        "b",
        "lb",
        "pb",
        "no",
        "nn"
    ]);
    let first = sas(&t).unwrap();
    assert_eq!(
        first,
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!(["sas", t])).unwrap())
        )[..32]
    );
    t[9] = json!("changed");
    assert_ne!(first, sas(&t).unwrap());
}

// Server-only projections exercise the expected peer model, not a live Hub.
// The real client consumes the corresponding terminal codes in control.rs.
#[tokio::test]
async fn http_fixture_errors() {
    for name in [
        "settle-quota.json",
        "identity-pair.json",
        "factor-sas.json",
        "ticket-lease.json",
    ] {
        for f in fixtures(name) {
            let expected = &f["expected"];
            if let Some(status) = expected["status"].as_u64().filter(|s| *s >= 400) {
                let reply = axum::http::Response::builder()
                    .status(status as u16)
                    .body(json!({"code":expected["code"]}).to_string())
                    .unwrap();
                assert_eq!(
                    control::response_error(reply.into()).await,
                    expected["code"]
                );
            }
        }
    }
    for (status, code) in [(404, "NOT_FOUND"), (500, "UNAVAILABLE")] {
        let reply = axum::http::Response::builder()
            .status(status as u16)
            .body(json!({"code":"NOT_FOUND"}).to_string())
            .unwrap();
        assert_eq!(control::response_error(reply.into()).await, code);
    }
}
#[test]
fn settlement_replies() {
    for f in fixtures("settle-quota.json") {
        let a = &f["initial"];
        let i = &f["input"];
        let (status, code) = match a["settlement_source"].as_str() {
            Some("client_abort") => (410, "CLOSED"),
            Some("reaper_timeout") => (410, "ALREADY_REAPED"),
            Some("relay_report") if !a["relay_stopped_at"].is_null() => {
                if a["transfer_id"] == i["transfer_id"]
                    && a["reported_bytes"] == i["bytes"]
                    && a["stop_reason"] == i["outcome"]
                {
                    (200, "idempotent_replay")
                } else {
                    (409, "SETTLEMENT_MISMATCH")
                }
            }
            None if a["activated_at"].is_null() && i["bytes"] != 0 => {
                (409, "INVALID_SETTLEMENT_BYTES")
            }
            _ => panic!("uncovered settlement projection"),
        };
        assert_eq!(
            json!({"status":status,"code":code,"output":{"releases":0},"final":a}),
            f["expected"]
        );
    }
}
#[test]
fn peer_edge_cas() {
    for f in fixtures("identity-pair.json") {
        let a = &f["initial"];
        let i = &f["input"];
        let mut generation = a["BC_gen"].as_u64().unwrap();
        let mut dead = a["BC_dead"].as_bool().unwrap();
        assert_eq!(i["pair_mode"], "add_edge");
        assert_eq!(i["peers"], "BC");
        let (status, code, writes) = if i["signatures"] != 3 {
            (403, "PROOF_INVALID", 0)
        } else if dead && i["edge_gen"] == generation + 1 {
            generation += 1;
            dead = false;
            (200, "OK", 1)
        } else if !dead && i["edge_gen"] == generation && i["pairing_id"] == a["stored_pair"] {
            (200, "OK", 0)
        } else {
            (409, "STALE", 0)
        };
        assert_eq!(
            json!({"status":status,"code":code,"output":{"writes":writes},"final":{"devices":a["devices"],"BC_gen":generation,"BC_dead":dead}}),
            f["expected"]
        );
    }
}
#[test]
fn peer_factor_projection() {
    for f in fixtures("factor-sas.json")
        .iter()
        .filter(|f| f["layer"] == "http")
    {
        let a = &f["initial"];
        let i = &f["input"];
        let same = ["session_id", "action_scope", "challenge_id", "nonce"]
            .iter()
            .all(|&k| a[k] == i[k]);
        let (status, code, output, end) = if !same {
            (403, "AUTH", json!({}), json!({"issued":false}))
        } else if let Some(secret) = i["reauth_assertion"].as_str() {
            if a["state"] == "verified"
                && a["assertion_sha256"] == format!("{:x}", Sha256::digest(secret))
            {
                (
                    200,
                    "OK",
                    json!({"step_up_token":"test"}),
                    json!({"state":"spent"}),
                )
            } else {
                (
                    409,
                    "STALE",
                    json!({"step_up_token":null}),
                    json!({"state":a["state"]}),
                )
            }
        } else if a["state"] == "pending"
            && i["success"] == true
            && i["assertion_sha256"]
                .as_str()
                .is_some_and(|digest| digest.len() == 64)
        {
            (200, "OK", json!({}), json!({"state":"verified"}))
        } else {
            (409, "STALE", json!({}), json!({"state":a["state"]}))
        };
        assert_eq!(
            json!({"status":status,"code":code,"output":output,"final":end}),
            f["expected"]
        );
    }
}
#[test]
fn revocation_scope() {
    for f in fixtures("ipc-view.json").iter().skip(2) {
        let i = &f["input"];
        let a = &f["initial"];
        let (route, body) = trust::revoke_payload(i, 3).unwrap();
        match i["op"].as_str() {
            Some("revokeEdge") => assert_eq!(
                (route, body),
                ("edges/AB/revoke".into(), json!({"edge_gen":1}))
            ),
            Some("revokeDevice") => {
                assert_eq!((route, body), ("devices/A/revoke".into(), json!({"e":3})))
            }
            _ => panic!(),
        }
        let remaining = a["edges"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|id| match i["op"].as_str() {
                Some("revokeEdge") => **id != i["pairingId"],
                Some("revokeDevice") => !id
                    .as_str()
                    .unwrap()
                    .contains(i["deviceId"].as_str().unwrap()),
                _ => panic!("unexpected operation"),
            })
            .collect::<Vec<_>>();
        assert_eq!(json!({"circleEdges":remaining}), f["expected"]["final"]);
    }
}
#[test]
fn reject_single_ticket() {
    assert!(relay::ready_message(r#"{"ready":true,"ticket":"x"}"#).is_err());
    let cases = fixtures("ticket-lease.json");
    for f in &cases {
        let frame = json!({"ready": f["initial"]["tickets_used"] == 2});
        let ready = relay::ready_message(&frame.to_string()).is_ok();
        assert_eq!(f["expected"]["final"]["streaming"], ready);
        if !ready {
            assert_eq!(f["expected"]["code"], "NOT_READY");
            assert_eq!(f["expected"]["status"], 409);
        }
    }
}

#[tokio::test]
async fn ipc_samples() {
    let mut s = commands::session(None);
    s.generation = 8;
    let rid = json!("00000000-0000-4000-8000-000000000001");
    let mut out = json!({});
    out["boot_s0"] = s.result(rid.clone(), "OK");
    let call =
        |g: Value| json!({"call":{"accountGeneration":g,"requestId":rid,"action":{"op":"state"}}});
    out["stale_echo_request_id"] = s.decode(call(json!(7))).unwrap_err();
    let parsed = s.decode(call(Value::Null)).unwrap();
    assert_eq!(parsed["account_generation"], 8);
    let mut snap = stream::sample_projection();
    assert!(snap.get("_incoming").is_some());
    let incoming = s.install_projection(snap.take()).unwrap();
    assert_eq!(incoming, json!([]));
    out["bound_rehandshake_null_ok"] = s.result(parsed["request_id"].clone(), "OK");
    let frame = &out["bound_rehandshake_null_ok"];
    assert_eq!(frame["code"], "OK");
    assert_eq!(frame["account_generation"], 8);
    assert_eq!(frame["scene"], "S3");
    for (key, state) in [
        ("s1_offered", "offered"),
        ("s1_claimed", "claimed"),
        ("s1_compare", "compare"),
        ("s1_one_confirmed_peer", "one_confirmed"),
        ("s1_rejected", "rejected"),
        ("s3_paired_active_with_quota7", "active"),
    ] {
        let p = trust::pair::sample(state);
        let row = p.view();
        s.view["pairings"] = json!([row]);
        s.pair = Some(p);
        let frame = s.result(rid.clone(), "OK");
        let pair = &frame["data"]["pairings"][0];
        assert_eq!(pair["state"], state);
        assert_eq!(frame["scene"], if state == "active" { "S3" } else { "S1" });
        assert_eq!(
            pair["sasHex"].as_str().map(str::len),
            matches!(state, "compare" | "one_confirmed" | "active").then_some(32)
        );
        if state == "one_confirmed" {
            assert_eq!(pair["candidateConfirmed"], true);
            assert_eq!(pair["oldConfirmed"], false);
        }
        out[key] = frame;
    }
    assert!(s.pair.is_none());
    let p = trust::pair::sample("offered");
    s.view["pairings"] = json!([p.view()]);
    s.discard(&p);
    let expired = s.reply(rid.clone(), "CODE_EXPIRED", "state", Value::Null, true);
    assert_eq!(expired["scene"], "S1");
    assert_eq!(expired["data"]["pairings"], json!([]));
    out["s1_expired_cleaned_pairings"] = expired;
    let mut meta = relay::sample_preview(&mut s);
    meta["payload"] = json!("Hello");
    let opened = s.reply(
        rid.clone(),
        "OK",
        "preview_open",
        json!({"kind":"opened","value":meta}),
        false,
    );
    let background = s.result(Value::Null, "OK");
    assert_eq!(opened["scene"], "S5");
    assert_eq!(background["scene"], "S3");
    assert_eq!(opened["data"]["previews"], background["data"]["previews"]);
    assert!(background["data"]["previews"][0].get("payload").is_none());
    out["s5_preview_open_and_background_state_s3"] = json!([opened, background]);
    for v in out.as_object().unwrap().values() {
        for frame in v
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(v))
        {
            let data = &frame["data"];
            assert_eq!(frame.as_object().unwrap().len(), 8);
            assert_eq!(frame["neg"], "");
            assert_eq!(data.as_object().unwrap().len(), 8);
            for k in [
                "devices",
                "edges",
                "transfers",
                "items",
                "pairings",
                "previews",
                "quota",
                "stateEpoch",
            ] {
                assert!(data.get(k).is_some());
            }
            if !data["quota"].is_null() {
                assert_eq!(data["quota"].as_object().unwrap().len(), 7);
                assert!(data["quota"].get("activeHeldBytes").is_none());
            }
        }
    }
    s.pair = Some(trust::pair::sample("compare"));
    for code in ["AUTH", "ACCOUNT_CHANGED"] {
        assert_eq!(s.result(Value::Null, code)["scene"], "S0");
    }
    assert_eq!(s.result(Value::Null, "REVOKED")["scene"], "S1");
    if let Some(path) = std::env::var_os("DL_SAMPLE_OUTPUT") {
        std::fs::write(path, serde_json::to_vec_pretty(&out).unwrap()).unwrap();
    }
}
