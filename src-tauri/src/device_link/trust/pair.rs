use super::*;
use std::time::{SystemTime, UNIX_EPOCH};
fn now() -> Res<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "STALE")?
        .as_secs())
}
fn uuid(v: &str) -> bool {
    uuid::Uuid::parse_str(v).is_ok_and(|x| x.to_string() == v)
}
fn code() -> Res<String> {
    let mut buf = [0; 8];
    SystemRandom::new()
        .fill(&mut buf)
        .map_err(|_| "UNAVAILABLE")?;
    Ok(buf
        .iter()
        .map(|b| b"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[(b & 31) as usize] as char)
        .collect())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Offer {
    expires: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resolve {
    pairing_id: String,
    e: u64,
    old_id: String,
    old_login_id: String,
    old_spki: String,
    nonce_o: String,
    pair_mode: String,
    expires: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim {
    state: String,
    edge_gen: u64,
    pairing_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Status {
    state: String,
    #[serde(rename = "T")]
    transcript: Option<Value>,
    claim: Option<String>,
    old_sig: Option<String>,
    candidate_sig: Option<String>,
    edge_gen: Option<u64>,
}
#[derive(Clone)]
pub(in crate::device_link) struct Pair {
    id: String,
    mode: String,
    expires: u64,
    code: Option<Zeroizing<String>>,
    old: bool,
    subject: Bound,
    nonce_o: String,
    t: Option<Value>,
    claim: Option<String>,
    approved: bool,
    peer_old_sig: bool,
    peer_candidate_sig: bool,
    state: String,
}
impl Pair {
    fn observe(&mut self, status: &Status) -> Res<()> {
        let t = self.t.as_ref().ok_or("NOT_READY")?;
        for (sig, i, role) in [
            (&status.old_sig, 9, "old"),
            (&status.candidate_sig, 12, "candidate"),
        ] {
            if let Some(sig) = sig {
                verify(
                    t[i].as_str().ok_or("BAD_INPUT")?,
                    &json!(["approve", role, t]),
                    sig,
                )?;
            }
        }
        self.peer_old_sig |= status.old_sig.is_some();
        self.peer_candidate_sig |= status.candidate_sig.is_some();
        Ok(())
    }
    pub(in crate::device_link) fn view(&self) -> Value {
        let live = now().is_ok_and(|n| n < self.expires)
            && matches!(
                self.state.as_str(),
                "offered" | "claimed" | "compare" | "one_confirmed"
            );
        let hex = self
            .t
            .as_ref()
            .filter(|_| {
                self.state == "active"
                    || live && matches!(self.state.as_str(), "compare" | "one_confirmed")
            })
            .and_then(|t| sas(t).ok());
        json!({"pairingId":self.id,"pairMode":self.mode,"expiresAtMs":self.expires*1000,"code":self.code.as_ref().filter(|_|live&&self.state=="offered").map(|c|format!("{}-{}",&c[..4],&c[4..])),"state":if !live&&self.state!="active"&&self.state!="already_paired"&&self.state!="rejected"{"expired"}else{&self.state},"sasHex":hex,"sasConfirmed":self.approved,"oldConfirmed":(self.old&&self.approved)||self.peer_old_sig,"candidateConfirmed":(!self.old&&self.approved)||self.peer_candidate_sig})
    }
    fn check(&self, a: &Account<'_, SystemVault>, t: &Value) -> Res<()> {
        sas(t)?;
        let index = if self.old { 7 } else { 10 };
        if t[1] != a.origin
            || t[2] != a.user
            || t[3].as_str().is_none_or(|raw| {
                raw.starts_with('0')
                    || !raw.bytes().all(|b| b.is_ascii_digit())
                    || raw.parse::<u64>() != Ok(self.subject.epoch)
            })
            || t[4] != self.id
            || t[5] != self.mode
            || t[index] != self.subject.id
            || t[index + 1] != a.login
            || t[index + 2] != spki(&self.subject.key)?
            || t[13] != self.nonce_o
            || t[7] == t[10]
            || t[8] == t[11]
            || t[9] == t[12]
            || self.t.as_ref().is_some_and(|frozen| frozen != t)
            || [7, 8, 10, 11]
                .iter()
                .any(|i| !t[*i].as_str().is_some_and(uuid))
            || [13, 14]
                .iter()
                .any(|i| !t[*i].as_str().is_some_and(control::secret))
        {
            return Err("MISMATCH");
        }
        Ok(())
    }
    fn pin(&self, a: &Account<'_, SystemVault>, state: &str) -> Res<()> {
        let t = self.t.as_ref().ok_or("NOT_READY")?;
        let peer = if self.old { 10 } else { 7 };
        let record = json!([
            a.origin,
            a.user,
            self.subject.epoch,
            self.subject.id,
            t[peer],
            t[peer + 2],
            self.id,
            t[6],
            state,
            t
        ]);
        let dir = a.dir.join("pins");
        std::fs::create_dir_all(&dir).map_err(|_| "IO")?;
        persist(
            &dir,
            &self.id,
            &json!({"record":record,"endorsement":sign(&self.subject.key,&record)}),
        )
    }
    pub(in crate::device_link) async fn refresh(&mut self, id: &PersistedHubIdentity) -> Res<()> {
        if now()? >= self.expires {
            return Err("CODE_EXPIRED");
        }
        let a = local(id)?;
        let s: Status = request(
            id,
            &format!("pairs/{}", self.id),
            None,
            self.subject.signer(),
            None,
        )
        .await?;
        match s.state.as_str() {
            "offered" | "claimed" if self.t.is_none() => {
                self.state = s.state;
                return Ok(());
            }
            "rejected" | "expired" | "cancelled" => {
                self.code = None;
                self.state = s.state;
                return Err(if self.state == "expired" {
                    "CODE_EXPIRED"
                } else {
                    "CODE_USED"
                });
            }
            "compare" | "one_confirmed" | "active" => (),
            _ => return Err("STALE"),
        }
        let t = s.transcript.clone().ok_or("PROOF_INVALID")?;
        self.check(&a, &t)?;
        if s.edge_gen != t[6].as_u64() {
            return Err("STALE");
        }
        let claim = s.claim.clone().ok_or("PROOF_INVALID")?;
        if self.claim.as_ref().is_some_and(|c| c != &claim) {
            return Err("MISMATCH");
        }
        verify(
            t[12].as_str().ok_or("BAD_INPUT")?,
            &json!(["claim", t]),
            &claim,
        )?;
        self.code = None;
        self.t = Some(t.clone());
        self.claim = Some(claim.clone());
        self.observe(&s)?;
        if s.state == "active" {
            if !self.approved {
                return Err("PROOF_INVALID");
            }
            proofs(
                &t,
                &claim,
                s.old_sig.as_deref().ok_or("PROOF_INVALID")?,
                s.candidate_sig.as_deref().ok_or("PROOF_INVALID")?,
            )?;
            let pending = read_pin(&a, &self.subject, &self.id)?;
            if pending[9] != t || pending[8] != "pending" && pending[8] != "active" {
                return Err("PROOF_INVALID");
            }
            if !self.old && self.mode == "register_device" {
                let record = json!([
                    a.origin,
                    a.user,
                    self.subject.epoch,
                    a.login,
                    self.subject.id,
                    spki(&self.subject.key)?
                ]);
                persist(
                    &a.dir,
                    "self.json",
                    &json!({"record":record,"endorsement":sign(&self.subject.key,&record)}),
                )?;
            }
            self.pin(&a, "active")?;
        }
        self.state = s.state;
        Ok(())
    }
    pub(in crate::device_link) async fn decide(
        &mut self,
        id: &PersistedHubIdentity,
        action: &Value,
    ) -> Res<()> {
        if action["pair"] != self.id || self.approved {
            return Err("STALE");
        }
        let approve = action["match"].as_bool().ok_or("BAD_INPUT")?;
        let mut body = json!({"approve":approve});
        if approve {
            if self.t.is_none() {
                return Err("NOT_READY");
            }
            self.refresh(id).await?;
            let t = self.t.as_ref().ok_or("NOT_READY")?;
            self.pin(&local(id)?, "pending")?;
            body["approval"] = json!(sign(
                &self.subject.key,
                &json!(["approve", if self.old { "old" } else { "candidate" }, t])
            ));
        }
        let status: Status = request(
            id,
            &format!("pairs/{}/decision", self.id),
            Some(body),
            self.subject.signer(),
            None,
        )
        .await?;
        if !approve {
            self.state = "rejected".into();
            self.code = None;
            return Ok(());
        }
        if !matches!(status.state.as_str(), "active" | "one_confirmed")
            || status.edge_gen != self.t.as_ref().and_then(|t| t[6].as_u64())
        {
            return Err("STALE");
        }
        self.observe(&status)?;
        self.approved = true;
        self.refresh(id).await
    }
}
fn read_pin(a: &Account<'_, SystemVault>, b: &Bound, id: &str) -> Res<Value> {
    if !uuid(id) {
        return Err("BAD_INPUT");
    }
    let pin: Value = serde_json::from_slice(
        &std::fs::read(a.dir.join("pins").join(id)).map_err(|_| "KEY_LOST")?,
    )
    .map_err(|_| "PROOF_INVALID")?;
    let r = &pin["record"];
    if !r.is_array()
        || r[0] != a.origin
        || r[1] != a.user
        || r[2] != b.epoch
        || r[3] != b.id
        || r[6] != id
    {
        return Err("STALE");
    }
    verify(
        &spki(&b.key)?,
        r,
        pin["endorsement"].as_str().ok_or("PROOF_INVALID")?,
    )?;
    Ok(r.clone())
}
pub(in crate::device_link) fn peer_pin(
    identity: &PersistedHubIdentity,
    b: &Bound,
    pair: &str,
    peer: &str,
    generation: u64,
) -> Res<Vec<u8>> {
    let r = read_pin(&local(identity)?, b, pair)?;
    if r[4] != peer || r[7] != generation || r[8] != "active" {
        return Err("REVOKED");
    }
    B64.decode(r[5].as_str().ok_or("KEY_LOST")?)
        .map_err(|_| "KEY_LOST")
}
pub(in crate::device_link) async fn start(id: &PersistedHubIdentity, action: &Value) -> Res<Pair> {
    let a = local(id)?;
    let bound = current(id).await?;
    if action["op"] == "offer" {
        let b = bound.ok_or("KEY_LOST")?;
        let pair = uuid::Uuid::new_v4().to_string();
        let secret = Zeroizing::new(code()?);
        let n = nonce()?;
        let mode = action["pairMode"].as_str().ok_or("BAD_INPUT")?;
        let response: Offer = request(
            id,
            "pairs",
            Some(json!({"pairing_id":pair,"code":secret.as_str(),"nonce_o":n,"pair_mode":mode})),
            b.signer(),
            None,
        )
        .await?;
        if response.expires <= now()? || response.expires > now()? + 900 {
            return Err("CODE_EXPIRED");
        }
        return Ok(Pair {
            id: pair,
            mode: mode.into(),
            expires: response.expires,
            code: Some(secret),
            old: true,
            subject: b,
            nonce_o: n,
            t: None,
            claim: None,
            approved: false,
            peer_old_sig: false,
            peer_candidate_sig: false,
            state: "offered".into(),
        });
    }
    let code = Zeroizing::new(
        action["code"]
            .as_str()
            .ok_or("BAD_INPUT")?
            .trim_start_matches("dl1:")
            .replace('-', ""),
    );
    let r: Resolve = request(
        id,
        "pairs/resolve",
        Some(json!({"code":code.as_str()})),
        bound.as_ref().and_then(Bound::signer),
        None,
    )
    .await?;
    if !uuid(&r.pairing_id)
        || r.e == 0
        || r.e > MAX
        || r.expires <= now()?
        || r.expires > now()? + 900
    {
        return Err("CODE_INVALID");
    }
    let b = match (r.pair_mode.as_str(), bound) {
        ("add_edge", Some(b)) if b.epoch == r.e => b,
        ("register_device", None) => {
            let link = uuid::Uuid::new_v4().to_string();
            let key = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
            let name = a.key_ref(r.e, &link);
            a.vault.put(
                &name,
                key.to_pkcs8_der().map_err(|_| "KEY_LOST")?.as_bytes(),
            )?;
            let saved = SigningKey::from_pkcs8_der(&a.vault.get(&name)?).map_err(|_| "KEY_LOST")?;
            if spki(&saved)? != spki(&key)? {
                return Err("KEY_LOST");
            }
            Bound {
                id: link,
                epoch: r.e,
                key: saved,
            }
        }
        _ => return Err("MODE_CONFLICT"),
    };
    let public = spki(&b.key)?;
    let n = nonce()?;
    let c:Claim=request(id,"pairs/claim",Some(json!({"pairing_id":r.pairing_id,"code":code.as_str(),"pair_mode":r.pair_mode,"candidate":{"new_id":b.id,"new_login_id":a.login,"new_spki":public,"nonce_n":n}})),b.signer(),None).await?;
    if c.state == "already_paired" {
        peer_pin(id, &b, &c.pairing_id, &r.old_id, c.edge_gen)?;
        return Ok(Pair {
            id: c.pairing_id,
            mode: r.pair_mode,
            expires: r.expires,
            code: None,
            old: false,
            subject: b,
            nonce_o: r.nonce_o,
            t: None,
            claim: None,
            approved: false,
            peer_old_sig: false,
            peer_candidate_sig: false,
            state: "already_paired".into(),
        });
    }
    if c.pairing_id != r.pairing_id || c.state != "claimed" {
        return Err("STALE");
    }
    let t = json!([
        "DL1",
        a.origin,
        a.user,
        r.e.to_string(),
        r.pairing_id,
        r.pair_mode,
        c.edge_gen,
        r.old_id,
        r.old_login_id,
        r.old_spki,
        b.id,
        a.login,
        public,
        r.nonce_o,
        n
    ]);
    let claim = sign(&b.key, &json!(["claim", t]));
    let pair = Pair {
        id: r.pairing_id,
        mode: r.pair_mode,
        expires: r.expires,
        code: None,
        old: false,
        subject: b,
        nonce_o: r.nonce_o,
        t: Some(t.clone()),
        claim: Some(claim.clone()),
        approved: false,
        peer_old_sig: false,
        peer_candidate_sig: false,
        state: "compare".into(),
    };
    pair.check(&a, &t)?;
    let status: Status = request(
        id,
        &format!("pairs/{}/proof", pair.id),
        Some(json!({"claim":claim})),
        pair.subject.signer(),
        None,
    )
    .await?;
    if status.state != "compare" {
        return Err("STALE");
    }
    Ok(pair)
}

#[test]
fn signatures_drive_both_confirmations() {
    let mut pair = sample("one_confirmed");
    pair.peer_candidate_sig = false;
    let candidate = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
    let t = pair.t.as_mut().unwrap();
    t[9] = json!(spki(&pair.subject.key).unwrap());
    t[12] = json!(spki(&candidate).unwrap());
    let old = sign(&pair.subject.key, &json!(["approve", "old", t]));
    let other = sign(&candidate, &json!(["approve", "candidate", t]));
    let mut status = Status {
        state: "one_confirmed".into(),
        transcript: None,
        claim: None,
        old_sig: None,
        candidate_sig: Some(old.clone()),
        edge_gen: Some(1),
    };
    assert_eq!(pair.observe(&status), Err("PROOF_INVALID"));
    assert_eq!(pair.view()["candidateConfirmed"], false);
    status.candidate_sig = Some(other);
    pair.observe(&status).unwrap();
    assert_eq!(pair.view()["candidateConfirmed"], true);
    assert_eq!(pair.view()["sasConfirmed"], false);
    pair.old = false;
    pair.peer_candidate_sig = false;
    status.candidate_sig = None;
    status.old_sig = Some(old);
    pair.observe(&status).unwrap();
    assert_eq!(pair.view()["oldConfirmed"], true);
    assert_eq!(pair.view()["candidateConfirmed"], false);
}

#[cfg(test)]
pub(in crate::device_link) fn sample(state: &str) -> Pair {
    let id = "00000000-0000-4000-8000-000000000003";
    let subject = Bound {
        id: "00000000-0000-4000-8000-000000000001".into(),
        epoch: 1,
        key: SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng),
    };
    let t = matches!(state, "compare" | "one_confirmed" | "active" | "rejected").then(|| {
        json!([
            "DL1",
            "https://example.invalid",
            "u",
            "1",
            id,
            "add_edge",
            1,
            subject.id,
            "a",
            "pa",
            "b",
            "lb",
            "pb",
            "no",
            "nn"
        ])
    });
    Pair {
        id: id.into(),
        mode: "add_edge".into(),
        expires: 4102444800,
        code: Some(Zeroizing::new("ABCDEFGH".into())),
        old: true,
        subject,
        nonce_o: "no".into(),
        t,
        claim: None,
        approved: state == "active",
        peer_old_sig: state == "active",
        peer_candidate_sig: matches!(state, "one_confirmed" | "active"),
        state: state.into(),
    }
}
