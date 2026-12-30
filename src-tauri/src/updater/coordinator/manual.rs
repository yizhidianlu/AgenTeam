//! Unsigned preview packages are browser links only. Never construct an updater artifact here.
use super::*;

const MAC_FEED: &str = "https://download.agenteamhub.com/releases/latest-macos.json";
const PUBLIC_FEED: &str = "https://download.agenteamhub.com/releases/latest.json";

pub(super) fn should_probe(os: &str, endpoint: &str, outcome: PublicFetchOutcome) -> bool {
    os == "macos" && endpoint == MAC_FEED && outcome == PublicFetchOutcome::HttpStatus(404)
}

pub(super) fn allowed(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && matches!(
            url.host_str(),
            Some("dl.agenteamhub.com" | "download.agenteamhub.com")
        )
}

pub(super) struct Candidate {
    pub(super) version: String,
    notes: Option<String>,
    url: String,
}

impl Candidate {
    pub(super) fn apply(self, core: &mut CoordinatorCore, ticket: &OperationTicket) {
        core.apply_manual_available(ticket, &self.version, self.notes, self.url);
    }
}

pub(super) async fn probe<F: Future<Output = PublicFetchResult>>(
    arch: &str,
    running: &str,
    mut fetch: impl FnMut(Method, String) -> F,
) -> Result<Option<Candidate>, PublicFetchOutcome> {
    #[derive(Deserialize)]
    struct Release {
        version: String,
        notes: Option<String>,
    }

    let feed = fetch(Method::GET, PUBLIC_FEED.to_owned()).await;
    if feed.outcome != PublicFetchOutcome::Body {
        return Err(feed.outcome);
    }
    let invalid = PublicFetchOutcome::Network(UpdaterErrorCode::IntegrityError);
    let Release { version, notes } = serde_json::from_slice(&feed.body).map_err(|_| invalid)?;
    if !version::is_strict_version(&version) {
        return Err(invalid);
    }
    if !version::is_strict_newer(&version, running) || arch != "aarch64" {
        return Ok(None);
    }
    let url = format!("https://dl.agenteamhub.com/releases/v{version}/AgenTeam_{version}_aarch64-unsigned-internal.dmg");
    match fetch(Method::HEAD, url.clone()).await.outcome {
        PublicFetchOutcome::Body => Ok(Some(Candidate {
            version,
            notes: cache::sanitize_release_notes(notes.as_deref()),
            url,
        })),
        PublicFetchOutcome::HttpStatus(404) => Ok(None),
        failure => Err(failure),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use PublicFetchOutcome::{Body, HttpStatus, Network};
    const DMG: &str =
        "https://dl.agenteamhub.com/releases/v0.9.14/AgenTeam_0.9.14_aarch64-unsigned-internal.dmg";

    async fn check(
        os: &str,
        arch: &str,
        version: &str,
        head: Option<PublicFetchOutcome>,
    ) -> Result<UpdaterSnapshot, PublicFetchOutcome> {
        let mut core = CoordinatorCore::new("0.9.13");
        let ticket = core.begin_check();
        let mut calls = 0;
        assert!(should_probe(os, MAC_FEED, HttpStatus(404)));
        let result = probe(arch, "0.9.13", |method, url| {
            calls += 1;
            let (outcome, body) = if calls == 1 {
                assert_eq!((method, url), (Method::GET, PUBLIC_FEED.to_string()));
                (
                    Body,
                    serde_json::to_vec(&serde_json::json!({"version":version,"notes":"notes"}))
                        .unwrap(),
                )
            } else {
                assert_eq!(calls, 2);
                assert_eq!((method, url), (Method::HEAD, DMG.to_string()));
                (head.expect("unexpected HEAD"), Vec::new())
            };
            std::future::ready(PublicFetchResult { outcome, body })
        })
        .await?;
        assert_eq!(calls, if head.is_some() { 2 } else { 1 });
        if let Some(candidate) = result {
            candidate.apply(&mut core, &ticket);
        } else {
            core.apply_no_update(&ticket, None);
        }
        Ok(core.snapshot())
    }

    fn idle(s: UpdaterSnapshot) {
        assert_eq!(s.phase, UpdaterPhase::Idle);
        assert_eq!(s.version, None);
        assert_eq!(s.error_code, None);
        assert_eq!(s.manual_download_url, None);
    }

    #[tokio::test]
    async fn synchronized_dmg() {
        let s = check("macos", "aarch64", "0.9.14", Some(Body))
            .await
            .unwrap();
        assert_eq!(s.phase, UpdaterPhase::Available);
        assert_eq!(s.version.as_deref(), Some("0.9.14"));
        assert_eq!(s.channel_head_version, s.version);
        assert_eq!(s.notes.as_deref(), Some("notes"));
        assert_eq!(s.manual_download_url.as_deref(), Some(DMG));
        assert_eq!(s.error_code, None);
    }

    #[tokio::test]
    async fn unpublished_dmg() {
        idle(
            check("macos", "aarch64", "0.9.14", Some(HttpStatus(404)))
                .await
                .unwrap(),
        );
    }

    #[tokio::test]
    async fn current_or_older() {
        for v in ["0.9.12", "0.9.13"] {
            idle(check("macos", "aarch64", v, None).await.unwrap());
        }
    }

    #[tokio::test]
    async fn invalid_version_never_probed() {
        for v in ["../evil", "0.9.14-rc1", "v0.9.14", "01.9.14", " 0.9.14", ""] {
            assert_eq!(
                check("macos", "aarch64", v, None).await.unwrap_err(),
                Network(UpdaterErrorCode::IntegrityError)
            );
        }
    }

    #[tokio::test]
    async fn preserve_faults_and_block_untrusted_redirects() {
        for failure in [
            HttpStatus(500),
            HttpStatus(503),
            Network(UpdaterErrorCode::Offline),
            PublicFetchOutcome::Gate(GateError::Blocked),
        ] {
            assert!(!should_probe("macos", MAC_FEED, failure));
            assert_eq!(
                check("macos", "aarch64", "0.9.14", Some(failure))
                    .await
                    .unwrap_err(),
                failure
            );
        }
        assert!(allowed(&reqwest::Url::parse(DMG).unwrap()));
        for url in [
            "https://evil.example.com/a.dmg",
            "http://dl.agenteamhub.com/a",
            "https://dl.agenteamhub.com@evil.com/a",
        ] {
            assert!(!allowed(&reqwest::Url::parse(url).unwrap()));
        }
    }

    #[tokio::test]
    async fn only_mac_arm() {
        assert!(!should_probe("windows", PUBLIC_FEED, HttpStatus(404)));
        assert!(!should_probe("windows", MAC_FEED, HttpStatus(404)));
        assert!(!should_probe("macos", PUBLIC_FEED, HttpStatus(404)));
        assert!(!should_probe("macos", MAC_FEED, Body));
        idle(check("macos", "x86_64", "0.9.14", None).await.unwrap());
    }

    #[test]
    fn reject_in_app_actions_until_next_check() {
        let mut core = CoordinatorCore::new("0.9.13");
        let ticket = core.begin_check();
        Candidate {
            version: "0.9.14".into(),
            notes: None,
            url: DMG.into(),
        }
        .apply(&mut core, &ticket);
        let before = core.snapshot();
        assert!(core.begin_download_from_available(None).is_none());
        assert!(core.begin_stable_install().is_none());
        assert_eq!(before, core.snapshot());
        let ticket = core.begin_check();
        assert_eq!(core.snapshot().manual_download_url, None);
        core.apply_available(&ticket, "0.9.14", None, None, None);
        assert!(core.begin_download_from_available(None).is_some());
    }
}
