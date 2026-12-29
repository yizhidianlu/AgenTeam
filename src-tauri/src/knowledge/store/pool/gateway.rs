use super::*;
use ed25519_dalek::{Signature, VerifyingKey};

/// Authority Ed25519 verifying key for bundled signed source manifests.
const MANIFEST_VERIFYING_KEY_HEX: &str =
    "1f073c9090563dae6c0f09ae62873e18bf441777fb5285076a53c0cd2a5c1738";

const SIGNED_BUNDLES: [(&str, &str, &str); 7] = [
    (
        RECORD_FEED,
        include_str!("../../sensors/record/agenteam-plugin.json"),
        "39da6c45548d9ea23f5c06c1a14ac016a8f05cf2c1536451dd32c366f18ded9a20b365485b79ba2e86d0d64b91ed0cf9a0d937aa9de5e3c6e81ae1aa1e731908",
    ),
    (
        "plaud",
        include_str!("../../sensors/plaud/agenteam-plugin.json"),
        "17395b828638dfdc023d498b4af5735414f8b7531f4f68086d9455c976e8af7ee251cedc19f10530fbdeb2bcff51a11162439981ebd5f74e41e73898697a5804",
    ),
    (
        "mail",
        include_str!("../../sensors/mail/agenteam-plugin.json"),
        "87fe76ad4c5278af4e7e19b9fb9bfa0ec729dfaf13b17619cfaddfce8b68c42564a522160f02972c013175b4363fdd842c0258ee80eea010f44ed9534e626301",
    ),
    (
        "calendar",
        include_str!("../../sensors/calendar/agenteam-plugin.json"),
        "9999c01bb0c8000a1d261ef3bcf9e48d531402f96ae58cd1be85e8b78b330f32c2e98f3b92af3bb8f58a97b9553b13affd3ecf9ff44c86a400f43561bcf51205",
    ),
    (
        "readwise",
        include_str!("../../sensors/readwise/agenteam-plugin.json"),
        "13a907cdd0cda4f4fb670314d570e36ed925ebcdb9b6889ea491b043f4eb5e2d0c0f7a61b09e7582a02679d3261a95caf4a803837ab85eaa6fa8440be222930b",
    ),
    (
        "notion",
        include_str!("../../sensors/notion/agenteam-plugin.json"),
        "7dc8561a05cd1064bce123ac54514c1c528f7be35390fab54cf71493affe463b75a5af8e7b5b1ba471050e6cf578bfabb967f956ce39301abc23af9f8e5ce60f",
    ),
    (
        "local_folder",
        include_str!("../../sensors/local_folder/agenteam-plugin.json"),
        "691c9b6ce109d4a4b4c0ba9fdeab80b4f9e46c66ee97b48970477dc06244f390ace5dce6d6621b3b7ea6e5d8d4b400c8d48bcbcfe2a73cd95a4ac2768dd29c07",
    ),
];

const OFFICIAL_MANIFEST_IDS: [&str; 7] = [
    RECORD_FEED,
    "plaud",
    "mail",
    "calendar",
    "readwise",
    "notion",
    "local_folder",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ManifestLimits {
    max_bytes: usize,
    max_items: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ManifestIdentity {
    pub external_id_field: String,
    pub revision_strategy: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    id: String,
    name: String,
    version: String,
    icon: String,
    facets: Vec<String>,
    mode: String,
    kind: String,
    delivery: String,
    permissions: Vec<String>,
    limits: ManifestLimits,
    identity: ManifestIdentity,
    deletion: String,
    #[serde(default)]
    compliance_note: Option<String>,
    sensor: Sensor,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Sensor {
    runtime: String,
    feeds: Vec<Feed>,
    reads_memory: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Feed {
    pub id: String,
    kind: String,
    pub default_admission: String,
    pub max_bytes: usize,
    pub max_items: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SourceManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub icon: String,
    pub mode: String,
    pub kind: String,
    pub delivery: String,
    pub permissions: Vec<String>,
    pub max_bytes: usize,
    pub max_items: usize,
    pub identity: ManifestIdentity,
    pub deletion_policy: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compliance_note: Option<String>,
}

fn decode_hex(hex_str: &str) -> StoreResult<Vec<u8>> {
    if !hex_str.len().is_multiple_of(2) {
        return Err(KbInvalidInput);
    }
    let bytes = hex_str.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let hi = (pair[0] as char).to_digit(16).ok_or(KbInvalidInput)?;
        let lo = (pair[1] as char).to_digit(16).ok_or(KbInvalidInput)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Ok(out)
}

fn parse_semver(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn verify_and_parse(manifest_bytes: &[u8], signature_hex: &str) -> StoreResult<(SourceManifest, Feed)> {
    let normalized = String::from_utf8(manifest_bytes.to_vec())
        .map_err(|_| KbInvalidInput)?
        .replace("\r\n", "\n");

    let pub_bytes = decode_hex(MANIFEST_VERIFYING_KEY_HEX)?;
    let pub_arr: [u8; 32] = pub_bytes.try_into().map_err(|_| KbInvalidInput)?;
    let vk = VerifyingKey::from_bytes(&pub_arr).map_err(|_| KbInvalidInput)?;

    let sig_bytes = decode_hex(signature_hex.trim())?;
    let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| KbInvalidInput)?;
    let sig = Signature::from_bytes(&sig_arr);

    vk.verify_strict(normalized.as_bytes(), &sig)
        .map_err(|_| KbInvalidInput)?;

    let mut m: Manifest = serde_json::from_str(&normalized).map_err(|_| KbInvalidInput)?;
    let f = m.sensor.feeds.pop().ok_or(KbInvalidInput)?;

    let version_tuple = parse_semver(&m.version).ok_or(KbInvalidInput)?;
    if version_tuple < (1, 0, 0)
        || !m.sensor.feeds.is_empty()
        || !OFFICIAL_MANIFEST_IDS.contains(&f.id.as_str())
        || m.facets != ["sensor"]
        || m.sensor.runtime != "builtin"
        || m.sensor.reads_memory
        || m.id != format!("agenteam.{}", f.id)
        || m.permissions != [format!("{}.read", f.id)]
        || !matches!(m.mode.as_str(), "archive" | "live")
        || !matches!(
            m.kind.as_str(),
            "record" | "meeting" | "mail" | "event" | "article" | "message"
        )
        || m.kind != f.kind
        || !matches!(m.delivery.as_str(), "push" | "poll" | "file")
        || !matches!(
            m.deletion.as_str(),
            "tombstone" | "retain" | "mark_removed" | "remote_only"
        )
        || !matches!(f.default_admission.as_str(), "auto" | "inbox")
        || !(1..=MAX_PROJECTED_CONTENT_BYTES).contains(&f.max_bytes)
        || !(1..=10000).contains(&f.max_items)
        || m.limits.max_bytes != f.max_bytes
        || m.limits.max_items != f.max_items
        || m.name.trim().is_empty()
        || m.icon.trim().is_empty()
    {
        return Err(KbInvalidInput);
    }

    let summary = SourceManifest {
        id: f.id.clone(),
        name: m.name,
        version: m.version,
        icon: m.icon,
        mode: m.mode,
        kind: m.kind,
        delivery: m.delivery,
        permissions: m.permissions,
        max_bytes: m.limits.max_bytes,
        max_items: m.limits.max_items,
        identity: m.identity,
        deletion_policy: m.deletion,
        compliance_note: m.compliance_note,
    };
    Ok((summary, f))
}

/// Public verifier for signed declarative source manifests (Ed25519 strict).
/// Rejects tampered signatures, unregistered IDs, non-readonly permissions,
/// `readsMemory: true`, non-builtin runtimes, version downgrades, and limit overflows.
#[allow(dead_code)]
pub(crate) fn verify_signed_manifest(
    manifest_bytes: &[u8],
    signature_hex: &str,
) -> StoreResult<SourceManifest> {
    verify_and_parse(manifest_bytes, signature_hex).map(|(m, _)| m)
}

fn register_signed(installs: &[(usize, &str, &str)]) -> StoreResult<Vec<(SourceManifest, Feed)>> {
    let mut out: Vec<(SourceManifest, Feed)> = Vec::with_capacity(installs.len());
    for &(slot, bytes, sig) in installs {
        let Some(&(expected_id, expected_bytes, expected_sig)) = SIGNED_BUNDLES.get(slot) else {
            return Err(KbInvalidInput);
        };
        if bytes != expected_bytes || sig != expected_sig {
            return Err(KbInvalidInput);
        }
        let (manifest, feed) = verify_and_parse(bytes.as_bytes(), sig)?;
        if manifest.id != expected_id || out.iter().any(|(old, _)| old.id == manifest.id) {
            return Err(KbInvalidInput);
        }
        out.push((manifest, feed));
    }
    Ok(out)
}

fn all_verified() -> StoreResult<Vec<(SourceManifest, Feed)>> {
    let installs: Vec<(usize, &str, &str)> = SIGNED_BUNDLES
        .iter()
        .enumerate()
        .map(|(idx, &(_, bytes, sig))| (idx, bytes, sig))
        .collect();
    register_signed(&installs)
}

/// Archive-mode feeds registered in `feeds.json`.
pub(super) fn registry() -> StoreResult<Vec<Feed>> {
    Ok(all_verified()?
        .into_iter()
        .filter(|(m, _)| m.mode == "archive")
        .map(|(_, f)| f)
        .collect())
}

/// Builtin signed source manifests covering all 7 official sources
/// (archive sources + live direct-query `mail`).
pub(crate) fn source_manifests() -> StoreResult<Vec<SourceManifest>> {
    Ok(all_verified()?.into_iter().map(|(m, _)| m).collect())
}

pub(crate) struct MemoryIngestGateway {
    feeds: Vec<KnowledgeFeed>,
    connection: Option<u64>,
}

pub(super) struct Checked<'a> {
    gateway: &'a MemoryIngestGateway,
    stamp: String,
    note_scope: Option<String>,
    explicit_feed: Option<String>,
}

impl Checked<'_> {
    pub(super) fn note_scope(&self) -> Option<&str> {
        self.note_scope.as_deref()
    }

    pub(super) fn explicit_feed(&self) -> Option<&str> {
        self.explicit_feed.as_deref()
    }

    pub(super) fn stamp(&self) -> &str {
        &self.stamp
    }

    pub(super) fn authorize(
        &self,
        files: &StoreFiles,
        feed: &str,
        owner: &str,
    ) -> StoreResult<Option<Feed>> {
        if self.note_scope().is_some() {
            return Ok(Some(Feed {
                id: "note".into(),
                kind: "agent_note".into(),
                default_admission: "auto".into(),
                max_bytes: 16384,
                max_items: 10000,
            }));
        }
        if feed == "mail_collected" {
            return Ok(Some(Feed {
                id: "mail_collected".into(),
                kind: "mail".into(),
                default_admission: "auto".into(),
                max_bytes: MAX_PROJECTED_CONTENT_BYTES,
                max_items: 10000,
            }));
        }
        if matches!(feed, "calendar" | "readwise" | "notion" | "local_folder") {
            let current: Vec<KnowledgeFeed> = files.read_json(FEEDS)?.unwrap_or_default();
            if current.iter().any(|s| s.id == feed && !s.enabled) {
                return Ok(None);
            }
            return registry()?
                .into_iter()
                .find(|f| f.id == feed)
                .map(Some)
                .ok_or(KbInvalidInput);
        }
        let current: Vec<KnowledgeFeed> = files.read_json(FEEDS)?.unwrap_or_default();
        let active = self.gateway.feeds.iter().any(|f| {
            f.id == feed
                && f.enabled
                && current
                    .iter()
                    .find(|s| s.id == feed)
                    .map_or(f.generation == 0, |s| s == f)
        });
        if !active {
            return Ok(None);
        }
        if feed != RECORD_FEED {
            let state = files.connector_state()?;
            let Some(link) = state
                .items
                .values()
                .find(|i| i.record_id.as_deref() == Some(owner))
            else {
                return Err(KbStoreCorrupt);
            };
            if link.dismissed
                || link.account_id != state.account_id
                || state.connected_at_ms.is_none()
                || state.connected_at_ms != self.gateway.connection
                || state.reauthorization_required
            {
                return Ok(None);
            }
        }
        registry()?
            .into_iter()
            .find(|f| f.id == feed)
            .map(Some)
            .ok_or(KbInvalidInput)
    }
}

impl MemoryIngestGateway {
    pub(crate) fn note(
        store: &KnowledgeStore,
        scope: String,
        text: &str,
    ) -> StoreResult<KnowledgeSource> {
        if !scope.starts_with("project:") || !memory::valid_scope(&scope) || text.len() > 16384 {
            return Err(KbInvalidInput);
        }
        Self::external(store, scope, text, &Uuid::new_v4().to_string())
    }

    pub(crate) fn external(
        store: &KnowledgeStore,
        scope: String,
        text: &str,
        id: &str,
    ) -> StoreResult<KnowledgeSource> {
        if !memory::valid_scope(&scope) || text.len() > 16384 {
            return Err(KbInvalidInput);
        }
        let gateway = Self {
            feeds: Vec::new(),
            connection: None,
        };
        let owner = SourceOwner {
            kind: "agent_note".into(),
            id: id.rsplit_once(':').map_or(id, |(_, rest)| rest).into(),
            revision: 1,
        };
        let title: String = text
            .trim()
            .lines()
            .next()
            .unwrap_or_default()
            .chars()
            .take(80)
            .collect();
        store
            .persist_projection(
                Checked {
                    gateway: &gateway,
                    stamp: "note1".into(),
                    note_scope: Some(scope),
                    explicit_feed: None,
                },
                None,
                owner,
                &title,
                text,
                now_ms(),
            )?
            .ok_or(KbInvalidInput)
    }

    /// Submit an item from a signed extension source (`calendar`, `readwise`, `notion`,
    /// `local_folder`) or an explicitly user-collected mail (`mail_collected`).
    /// Always enters the pool with empty scopes (zero team visibility until granted).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn submit_source_item(
        store: &KnowledgeStore,
        feed: &str,
        existing: Option<&str>,
        owner: SourceOwner,
        title: &str,
        body: &str,
        occurred: i64,
    ) -> StoreResult<Option<KnowledgeSource>> {
        if !matches!(
            feed,
            "calendar" | "readwise" | "notion" | "local_folder" | "mail_collected"
        ) || title.trim().is_empty()
            || title.len() > 4096
            || body.trim().is_empty()
            || body.len() > MAX_PROJECTED_CONTENT_BYTES
        {
            return Err(KbInvalidInput);
        }
        store.ensure_pool()?;
        let gateway = Self {
            feeds: store.list_feeds()?,
            connection: None,
        };
        store.persist_projection(
            Checked {
                gateway: &gateway,
                stamp: format!("ext-{feed}-v1"),
                note_scope: None,
                explicit_feed: Some(feed.to_owned()),
            },
            existing,
            owner,
            title,
            body,
            occurred,
        )
    }

    pub(crate) fn capture(store: &KnowledgeStore) -> StoreResult<Self> {
        let feeds = store.list_feeds()?;
        let connection = store.locked(|files, _| Ok(files.connector_state()?.connected_at_ms))?;
        Ok(Self { feeds, connection })
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn submit(
        &self,
        store: &KnowledgeStore,
        stamp: String,
        existing: Option<&str>,
        owner: SourceOwner,
        title: &str,
        body: &str,
        occurred: i64,
    ) -> StoreResult<Option<KnowledgeSource>> {
        if owner.kind != RECORD_FEED
            || title.len() > 4096
            || body.len() > MAX_PROJECTED_CONTENT_BYTES
            || stamp.len() > 128
        {
            return Err(KbInvalidInput);
        }
        let locale = crate::i18n::current_locale();
        let version = format!(
            "render2-policy1-{}-{stamp}",
            match locale {
                crate::i18n::SupportedLocale::EnUs => "en",
                crate::i18n::SupportedLocale::ZhCn => "zh",
            }
        );
        store.persist_projection(
            Checked {
                gateway: self,
                stamp: version,
                note_scope: None,
                explicit_feed: None,
            },
            existing,
            owner,
            title,
            body,
            occurred,
        )
    }
}

#[test]
fn reject_external_duplicate_forged_or_downgraded_installations() {
    assert_eq!(registry().unwrap().len(), 6);
    assert_eq!(source_manifests().unwrap().len(), 7);
    let (_, rec_bytes, rec_sig) = SIGNED_BUNDLES[0];
    for slot in [1, 7] {
        assert!(register_signed(&[(slot, rec_bytes, rec_sig)]).is_err());
    }
    assert!(register_signed(&[(0, rec_bytes, rec_sig); 2]).is_err());
    for (old, new) in [
        ("1.0.0", "0.9.0"),
        ("agenteam.", "other."),
        ("record.read", "record.write"),
        ("\"readsMemory\": false", "\"readsMemory\": true"),
        ("\"runtime\": \"builtin\"", "\"runtime\": \"external\""),
    ] {
        let tampered = rec_bytes.replace(old, new);
        assert!(verify_signed_manifest(tampered.as_bytes(), rec_sig).is_err());
    }
    assert!(verify_signed_manifest(rec_bytes.as_bytes(), &"00".repeat(64)).is_err());
}
