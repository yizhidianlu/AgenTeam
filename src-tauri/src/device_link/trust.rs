use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use p256::{
    ecdsa::{
        signature::{Signer, Verifier},
        Signature, SigningKey, VerifyingKey,
    },
    pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePrivateKey, EncodePublicKey},
};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
#[cfg(not(test))]
const SERVICE: &str = "AgenTeam.DeviceLink.v1";
pub(super) fn nonce() -> Res<String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| "UNAVAILABLE")?;
    Ok(B64.encode(bytes))
}
trait Vault {
    fn put(&self, name: &str, bytes: &[u8]) -> Res<()>;
    fn get(&self, name: &str) -> Res<Zeroizing<Vec<u8>>>;
}
struct SystemVault;
#[cfg(test)]
impl Vault for SystemVault {
    fn put(&self, _: &str, _: &[u8]) -> Res<()> {
        Err("UNAVAILABLE")
    }
    fn get(&self, _: &str) -> Res<Zeroizing<Vec<u8>>> {
        Err("UNAVAILABLE")
    }
}
#[cfg(not(test))]
impl Vault for SystemVault {
    fn put(&self, name: &str, bytes: &[u8]) -> Res<()> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_set_bytes(SERVICE, name, bytes)
                .map_err(|_| "KEY_LOST");
        }
        keyring::Entry::new(SERVICE, name)
            .and_then(|e| e.set_secret(bytes))
            .map_err(|_| "KEY_LOST")
    }
    fn get(&self, name: &str) -> Res<Zeroizing<Vec<u8>>> {
        if crate::qa_sandbox::is_qa_sandbox() {
            return crate::qa_sandbox::vault_get_bytes(SERVICE, name)
                .ok()
                .flatten()
                .map(Zeroizing::new)
                .ok_or("KEY_LOST");
        }
        keyring::Entry::new(SERVICE, name)
            .and_then(|e| e.get_secret())
            .map(Zeroizing::new)
            .map_err(|_| "KEY_LOST")
    }
}
pub(super) fn sign(key: &SigningKey, v: &Value) -> String {
    let signature: Signature = key.sign(v.to_string().as_bytes());
    B64.encode(signature.to_bytes())
}
fn verify(spki: &str, v: &Value, sig: &str) -> Res<()> {
    let error = "PROOF_INVALID";
    let bytes = B64.decode(spki).map_err(|_| error)?;
    let public = VerifyingKey::from_public_key_der(&bytes).map_err(|_| error)?;
    if public.to_public_key_der().map_err(|_| error)?.as_bytes() != bytes {
        return Err(error);
    }
    let signature =
        Signature::from_slice(&B64.decode(sig).map_err(|_| error)?).map_err(|_| error)?;
    public
        .verify(v.to_string().as_bytes(), &signature)
        .map_err(|_| error)
}
fn spki(key: &SigningKey) -> Res<String> {
    Ok(B64.encode(
        key.verifying_key()
            .to_public_key_der()
            .map_err(|_| "KEY_LOST")?
            .as_bytes(),
    ))
}
pub(super) fn persist(dir: &Path, name: &str, value: &Value) -> Res<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| "IO")?;
    tmp.write_all(value.to_string().as_bytes())
        .and_then(|_| tmp.as_file().sync_all())
        .map_err(|_| "IO")?;
    tmp.persist(dir.join(name)).map_err(|_| "IO")?;
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|f| f.sync_all())
        .map_err(|_| "IO")?;
    Ok(())
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Pending {
    #[serde(default = "legacy_sent")]
    sent: bool,
    action: String,
    expected_epoch: u64,
    login_id: String,
    link_id: String,
    spki: String,
    key_ref: String,
}
// R1 records may already have reached the Hub.
fn legacy_sent() -> bool {
    true
}
struct Account<'a, V> {
    dir: PathBuf,
    origin: &'a str,
    user: &'a str,
    login: &'a str,
    vault: V,
}
impl<V: Vault> Account<'_, V> {
    fn key_ref(&self, epoch: u64, id: &str) -> String {
        format!("{}/{}/{epoch}/{id}", self.origin, self.user)
    }
    fn recover(&self, p: &Pending) -> Res<SigningKey> {
        if p.login_id != self.login
            || p.expected_epoch >= MAX
            || self.key_ref(p.expected_epoch + 1, &p.link_id) != p.key_ref
        {
            return Err("STALE");
        }
        let bytes = self.vault.get(&p.key_ref)?;
        let key = SigningKey::from_pkcs8_der(&bytes).map_err(|_| "KEY_LOST")?;
        if spki(&key)? != p.spki {
            return Err("KEY_LOST");
        }
        Ok(key)
    }
    fn prepare(&self, action: &str, epoch: u64) -> Res<(Pending, SigningKey)> {
        if !matches!((action, epoch), ("init", 0) | ("reset", 1..)) || epoch >= MAX {
            return Err("BAD_INPUT");
        }
        if self
            .dir
            .join("pending.json")
            .try_exists()
            .map_err(|_| "IO")?
        {
            return Err("STALE");
        }
        let link_id = uuid::Uuid::new_v4().to_string();
        let key = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
        let p = Pending {
            sent: false,
            action: action.into(),
            expected_epoch: epoch,
            login_id: self.login.into(),
            key_ref: self.key_ref(epoch + 1, &link_id),
            link_id,
            spki: spki(&key)?,
        };
        let der = key.to_pkcs8_der().map_err(|_| "KEY_LOST")?;
        self.vault.put(&p.key_ref, der.as_bytes())?;
        let read = self.recover(&p)?;
        persist(&self.dir, "pending.json", &json!(p))?;
        Ok((p, read))
    }
}
fn proofs(t: &Value, claim: &str, old: &str, candidate: &str) -> Res<()> {
    sas(t)?;
    let old_key = t[9].as_str().ok_or("BAD_INPUT")?;
    let new_key = t[12].as_str().ok_or("BAD_INPUT")?;
    verify(new_key, &json!(["claim", t]), claim)?;
    verify(old_key, &json!(["approve", "old", t]), old)?;
    verify(new_key, &json!(["approve", "candidate", t]), candidate)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Default)]
    struct MemoryKeyring(std::cell::RefCell<std::collections::HashMap<String, Zeroizing<Vec<u8>>>>);
    impl Vault for MemoryKeyring {
        fn put(&self, name: &str, bytes: &[u8]) -> Res<()> {
            self.0
                .borrow_mut()
                .insert(name.to_string(), Zeroizing::new(bytes.to_vec()));
            Ok(())
        }
        fn get(&self, name: &str) -> Res<Zeroizing<Vec<u8>>> {
            self.0.borrow().get(name).cloned().ok_or("KEY_LOST")
        }
    }
    #[test]
    fn failed_put_leaves_no_pending() {
        let d = tempfile::tempdir().unwrap();
        let a = Account {
            dir: d.path().into(),
            origin: "o",
            user: "u",
            login: "l",
            vault: SystemVault,
        };
        assert!(a.prepare("init", 0).is_err());
        assert!(a.pending().unwrap().is_none());
    }
    #[test]
    fn recovery_matrix() {
        for (sent, committed, missing, expected) in [
            (false, false, true, "retry"),
            (true, false, true, "retry"),
            (true, false, false, "reuse"),
            (true, true, false, "seal"),
            (true, true, true, "KEY_LOST"),
            (false, true, false, "STALE"),
        ] {
            let d = tempfile::tempdir().unwrap();
            let a = Account {
                dir: d.path().into(),
                origin: "o",
                user: "u",
                login: "l",
                vault: MemoryKeyring::default(),
            };
            let (mut p, _) = a.prepare("init", 0).unwrap();
            assert!(!a.pending().unwrap().unwrap().sent);
            p.sent = sent;
            persist(&a.dir, "pending.json", &json!(p)).unwrap();
            if missing {
                a.vault.0.borrow_mut().clear();
            }
            let mut boot = Boot {
                seq: 1,
                trust_epoch: u64::from(committed),
                binding: committed.then(|| Binding {
                    device_id: p.link_id.clone(),
                    spki: p.spki.clone(),
                    revoked: false,
                }),
            };
            assert!(matches!(a.resume("reset", &boot), Err("STALE")));
            if let Some(b) = boot.binding.as_mut() {
                b.revoked = true;
                assert!(matches!(a.resume("init", &boot), Err("STALE")));
                boot.binding.as_mut().unwrap().revoked = false;
            }
            let outcome = match a.resume("init", &boot) {
                Ok(None) => {
                    assert!(a.pending().unwrap().is_none());
                    a.prepare("init", 0).unwrap();
                    "retry"
                }
                Ok(Some((p, k))) if committed => {
                    a.seal(&k, &p).unwrap();
                    assert!(a.pending().unwrap().is_none());
                    "seal"
                }
                Ok(Some(_)) => "reuse",
                Err(e) => e,
            };
            assert_eq!(outcome, expected);
        }
    }
    #[test]
    fn reboot_and_proofs() {
        let tmp = tempfile::tempdir().unwrap();
        let account = Account {
            dir: tmp.path().to_owned(),
            origin: "https://example.invalid",
            user: "user",
            login: "a",
            vault: MemoryKeyring::default(),
        };
        let (p, k) = account.prepare("init", 0).unwrap();
        let stored: Pending =
            serde_json::from_slice(&std::fs::read(tmp.path().join("pending.json")).unwrap())
                .unwrap();
        assert_eq!(spki(&account.recover(&stored).unwrap()).unwrap(), p.spki);
        let other = SigningKey::random(&mut p256::elliptic_curve::rand_core::OsRng);
        let mut t = json!([
            "DL1",
            account.origin,
            account.user,
            "1",
            "pair",
            "register_device",
            1,
            p.link_id,
            "a",
            p.spki,
            "b",
            "login_b",
            spki(&other).unwrap(),
            nonce().unwrap(),
            nonce().unwrap()
        ]);
        let c = sign(&other, &json!(["claim", t]));
        let a = sign(&k, &json!(["approve", "old", t]));
        let b = sign(&other, &json!(["approve", "candidate", t]));
        proofs(&t, &c, &a, &b).unwrap();
        assert!(proofs(&t, &c, &a, &a).is_err());
        t[6] = json!(2);
        assert!(proofs(&t, &c, &a, &b).is_err());
        account.vault.0.borrow_mut().clear();
        assert!(matches!(account.recover(&stored), Err("KEY_LOST")));
    }
}

use super::control::{request, step_up, Factor, ReauthProvider};
use crate::hub_account::PersistedHubIdentity;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Boot {
    trust_epoch: u64,
    seq: u64,
    binding: Option<Binding>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Binding {
    device_id: String,
    spki: String,
    revoked: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Registered {
    e: u64,
    seq: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reconciled {
    e: u64,
    device_id: String,
    spki: String,
    seq: u64,
}

fn local(identity: &PersistedHubIdentity) -> Res<Account<'_, SystemVault>> {
    let origin = identity.base_url.as_deref().ok_or("AUTH")?;
    let user = identity.user_id.as_deref().ok_or("AUTH")?;
    let login = identity.device_id.as_deref().ok_or("AUTH")?;
    if origin != crate::hub_account::OFFICIAL_HUB_URL
        || uuid::Uuid::parse_str(user).is_err()
        || uuid::Uuid::parse_str(login).is_err()
    {
        return Err("AUTH");
    }
    let dir = crate::app_dirs::agenteam_data_dir()
        .ok_or("IO")?
        .join("device-link/v1")
        .join(format!("{:x}", Sha256::digest(origin)))
        .join(user);
    files::first_access(&dir)?;
    Ok(Account {
        dir,
        origin,
        user,
        login,
        vault: SystemVault,
    })
}
impl<V: Vault> Account<'_, V> {
    fn pending(&self) -> Res<Option<Pending>> {
        let path = self.dir.join("pending.json");
        if !path.try_exists().map_err(|_| "IO")? {
            return Ok(None);
        }
        serde_json::from_slice(&std::fs::read(path).map_err(|_| "IO")?)
            .map(Some)
            .map_err(|_| "STALE")
    }
    fn resume(&self, action: &str, boot: &Boot) -> Res<Option<(Pending, SigningKey)>> {
        let Some(p) = self.pending()? else {
            return Ok(None);
        };
        if p.action != action || p.login_id != self.login || p.expected_epoch >= MAX {
            return Err("STALE");
        }
        let committed = boot.trust_epoch == p.expected_epoch + 1;
        if committed {
            if !p.sent
                || !boot
                    .binding
                    .as_ref()
                    .is_some_and(|b| !b.revoked && b.device_id == p.link_id && b.spki == p.spki)
            {
                return Err("STALE");
            }
        } else if boot.trust_epoch != p.expected_epoch
            || (action == "init" && boot.binding.is_some())
        {
            return Err("STALE");
        }
        match self.recover(&p) {
            Ok(key) => Ok(Some((p, key))),
            Err("KEY_LOST") if !committed => {
                std::fs::remove_file(self.dir.join("pending.json")).map_err(|_| "IO")?;
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }
    fn seal(&self, key: &SigningKey, p: &Pending) -> Res<()> {
        let record = json!([
            self.origin,
            self.user,
            p.expected_epoch + 1,
            self.login,
            p.link_id,
            p.spki
        ]);
        persist(
            &self.dir,
            "self.json",
            &json!({"record":record,"endorsement":sign(key,&record)}),
        )?;
        std::fs::remove_file(self.dir.join("pending.json")).map_err(|_| "IO")
    }
    fn bound(&self, epoch: u64, b: &Binding) -> Res<SigningKey> {
        if b.revoked {
            return Err("REVOKED");
        }
        if epoch == 0 || uuid::Uuid::parse_str(&b.device_id).is_err() {
            return Err("STALE");
        }
        let bytes = self.vault.get(&self.key_ref(epoch, &b.device_id))?;
        let key = SigningKey::from_pkcs8_der(&bytes).map_err(|_| "KEY_LOST")?;
        if spki(&key)? != b.spki {
            return Err("KEY_LOST");
        }
        let pin: Value = serde_json::from_slice(
            &std::fs::read(self.dir.join("self.json")).map_err(|_| "KEY_LOST")?,
        )
        .map_err(|_| "STALE")?;
        let record = json!([
            self.origin,
            self.user,
            epoch,
            self.login,
            b.device_id,
            b.spki
        ]);
        if pin["record"] != record {
            return Err("STALE");
        }
        verify(
            &b.spki,
            &record,
            pin["endorsement"].as_str().ok_or("STALE")?,
        )?;
        Ok(key)
    }
}
static OPERATIONS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub(super) async fn change(
    identity: &PersistedHubIdentity,
    action: &str,
    provider: &impl ReauthProvider,
) -> Res<()> {
    let _lock = OPERATIONS.try_lock().map_err(|_| "BUSY")?;
    let account = local(identity)?;
    let boot: Boot = request(identity, "bootstrap", None, None, None).await?;
    if boot.trust_epoch >= MAX || boot.seq > MAX {
        return Err("BAD_INPUT");
    }
    std::fs::create_dir_all(&account.dir).map_err(|_| "IO")?;
    let (mut p, key) = if let Some((p, key)) = account.resume(action, &boot)? {
        if boot.trust_epoch == p.expected_epoch + 1 {
            let b = boot.binding.ok_or("STALE")?;
            if b.revoked || b.device_id != p.link_id || b.spki != p.spki {
                return Err("STALE");
            }
            let r:Reconciled=request(identity,"binding/reconcile",Some(json!({"expected_epoch":p.expected_epoch,"link_id":p.link_id,"spki":p.spki,"action":p.action})),Some((&p.link_id,&key)),None).await?;
            if r.e != boot.trust_epoch
                || r.device_id != p.link_id
                || r.spki != p.spki
                || r.seq < boot.seq
            {
                return Err("STALE");
            }
            return account.seal(&key, &p);
        }
        if p.action != action || p.expected_epoch != boot.trust_epoch {
            return Err("STALE");
        }
        (p, key)
    } else {
        if action == "init" && (boot.trust_epoch != 0 || boot.binding.is_some()) {
            return Err("CIRCLE_EXISTS");
        }
        account.prepare(action, boot.trust_epoch)?
    };
    let factor = Factor {
        scope: action,
        expected_epoch: p.expected_epoch,
        link_id: &p.link_id,
        spki: &p.spki,
        target: None,
    };
    let token = step_up(identity, factor, provider, Some((&p.link_id, &key))).await?;
    let sig = sign(
        &key,
        &json!([
            action,
            account.origin,
            account.user,
            account.login,
            p.expected_epoch,
            p.link_id,
            p.spki,
            B64.encode(Sha256::digest(&*Zeroizing::new(
                B64.decode(token.as_bytes()).map_err(|_| "AUTH")?
            )))
        ]),
    );
    p.sent = true;
    persist(&account.dir, "pending.json", &json!(p))?;
    let result:Registered=request(identity,action,Some(json!({"expected_epoch":p.expected_epoch,"link_id":p.link_id,"spki":p.spki,"step_up":token.as_str(),"self_sig":sig})),Some((&p.link_id,&key)),None).await?;
    if result.e != p.expected_epoch + 1 || result.seq <= boot.seq || result.seq > MAX {
        return Err("STALE");
    }
    account.seal(&key, &p)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Revision {
    seq: u64,
}
pub(super) fn revoke_payload(action: &Value, epoch: u64) -> Res<(String, Value)> {
    match action["op"].as_str() {
        Some("revokeEdge") => Ok((
            format!(
                "edges/{}/revoke",
                action["pairingId"].as_str().ok_or("BAD_INPUT")?
            ),
            json!({"edge_gen":action["edgeGen"]}),
        )),
        Some("revokeDevice") => Ok((
            format!(
                "devices/{}/revoke",
                action["deviceId"].as_str().ok_or("BAD_INPUT")?
            ),
            json!({"e":epoch}),
        )),
        _ => Err("BAD_INPUT"),
    }
}
pub(super) async fn revoke(
    identity: &PersistedHubIdentity,
    action: &Value,
    provider: &impl ReauthProvider,
) -> Res<()> {
    let _lock = OPERATIONS.try_lock().map_err(|_| "BUSY")?;
    let account = local(identity)?;
    let boot: Boot = request(identity, "bootstrap", None, None, None).await?;
    let b = boot.binding.ok_or("KEY_LOST")?;
    let key = account.bound(boot.trust_epoch, &b)?;
    let (route, mut body) = revoke_payload(action, boot.trust_epoch)?;
    if action["op"] == "revokeDevice" {
        let target = action["deviceId"].as_str().ok_or("BAD_INPUT")?;
        if provider.rotation_requested(target) {
            let token = step_up(
                identity,
                Factor {
                    scope: "rotate",
                    expected_epoch: boot.trust_epoch,
                    link_id: &b.device_id,
                    spki: &b.spki,
                    target: Some(target),
                },
                provider,
                Some((&b.device_id, &key)),
            )
            .await?;
            body["action_scope"] = json!("rotate");
            body["step_up_token"] = json!(token.as_str());
        }
    }
    let result: Revision = request(
        identity,
        &route,
        Some(body),
        Some((&b.device_id, &key)),
        None,
    )
    .await?;
    if result.seq <= boot.seq || result.seq > MAX {
        return Err("STALE");
    }
    Ok(())
}

#[derive(Clone)]
pub(super) struct Bound {
    pub id: String,
    pub epoch: u64,
    pub key: SigningKey,
}
impl Bound {
    pub fn signer(&self) -> Option<(&str, &SigningKey)> {
        Some((&self.id, &self.key))
    }
}
pub(super) async fn current(identity: &PersistedHubIdentity) -> Res<Option<Bound>> {
    let account = local(identity)?;
    let boot: Boot = request(identity, "bootstrap", None, None, None).await?;
    if boot.trust_epoch > MAX || boot.seq > MAX {
        return Err("BAD_INPUT");
    }
    let Some(b) = boot.binding else {
        return Ok(None);
    };
    let key = account.bound(boot.trust_epoch, &b)?;
    Ok(Some(Bound {
        id: b.device_id,
        epoch: boot.trust_epoch,
        key,
    }))
}
pub(super) mod pair;

pub(super) fn directory(id: &PersistedHubIdentity) -> Res<PathBuf> {
    Ok(local(id)?.dir)
}
