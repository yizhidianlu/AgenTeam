use super::Res;
use rcgen::{CertificateParams, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, PublicKeyData};
use rustls::{
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, ServerName, UnixTime},
    server::danger::{ClientCertVerified, ClientCertVerifier},
    DigitallySignedStruct, DistinguishedName, Error, SignatureScheme,
};
use std::sync::Arc;
const ALPN: &[u8] = b"agenteam-device-link/1";
fn leaf(key: &KeyPair, server: bool) -> Res<CertificateDer<'static>> {
    let mut p = CertificateParams::default();
    p.serial_number = Some(1u64.into());
    p.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    p.extended_key_usages = vec![if server {
        ExtendedKeyUsagePurpose::ServerAuth
    } else {
        ExtendedKeyUsagePurpose::ClientAuth
    }];
    Ok(p.self_signed(key).map_err(|_| "KEY_LOST")?.der().clone())
}
// Accept only our exact rcgen leaf profile. Compare the complete signed DER
// with a locally generated template, replacing only the SPKI with the pin.
fn take<'a>(input: &mut &'a [u8], tag: u8) -> Option<&'a [u8]> {
    let (&t, rest) = input.split_first()?;
    if t != tag {
        return None;
    }
    let (&prefix, rest) = rest.split_first()?;
    let (n, rest) = match prefix {
        0..=127 => (prefix as usize, rest),
        129 if *rest.first()? >= 128 => (rest[0] as usize, &rest[1..]),
        130 if *rest.first()? > 0 => (
            u16::from_be_bytes(rest.get(..2)?.try_into().ok()?) as usize,
            &rest[2..],
        ),
        _ => return None,
    };
    let (v, tail) = rest.split_at_checked(n)?;
    *input = tail;
    Some(v)
}
fn split(mut cert: &[u8]) -> Option<(&[u8], &[u8], &[u8])> {
    let mut body = take(&mut cert, 48)?;
    if !cert.is_empty() {
        return None;
    }
    let all = body;
    take(&mut body, 48)?;
    let signed = &all[..all.len() - body.len()];
    let alg = take(&mut body, 48)?;
    let sig = take(&mut body, 3)?;
    if !body.is_empty() || sig.first() != Some(&0) {
        return None;
    }
    Some((signed, alg, &sig[1..]))
}
#[derive(Debug)]
struct Pin {
    signed: Vec<u8>,
    alg: Vec<u8>,
    point: Vec<u8>,
}
impl Pin {
    fn new(pin: &[u8], server: bool) -> Res<Arc<Self>> {
        use p256::pkcs8::{DecodePublicKey, EncodePublicKey};
        let public = p256::PublicKey::from_public_key_der(pin).map_err(|_| "PROOF_INVALID")?;
        if public
            .to_public_key_der()
            .map_err(|_| "PROOF_INVALID")?
            .as_bytes()
            != pin
        {
            return Err("PROOF_INVALID");
        }
        let key = KeyPair::generate().map_err(|_| "KEY_LOST")?;
        let original = key.subject_public_key_info();
        if original.len() != pin.len() || pin.len() < 65 {
            return Err("PROOF_INVALID");
        }
        let cert = leaf(&key, server)?;
        let (tbs, alg, _) = split(&cert).ok_or("PROOF_INVALID")?;
        let offset = tbs
            .windows(original.len())
            .position(|s| s == original)
            .ok_or("PROOF_INVALID")?;
        let mut signed = tbs.to_vec();
        signed[offset..offset + pin.len()].copy_from_slice(pin);
        Ok(Arc::new(Self {
            signed,
            alg: alg.to_vec(),
            point: pin[pin.len() - 65..].to_vec(),
        }))
    }
    fn check(
        &self,
        cert: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<(), Error> {
        let reject = || Error::General("invalid device leaf".into());
        let (tbs, alg, sig) = split(cert).ok_or_else(reject)?;
        // rcgen default validity 1975-01-01 through 4096-01-01.
        if !chain.is_empty() || tbs != self.signed || alg != self.alg || now.as_secs() > 67090118400
        {
            return Err(reject());
        }
        ring::signature::UnparsedPublicKey::new(
            &ring::signature::ECDSA_P256_SHA256_ASN1,
            &self.point,
        )
        .verify(tbs, sig)
        .map_err(|_| reject())
    }
}
macro_rules! signatures {
    () => {
        fn verify_tls12_signature(
            &self,
            _: &[u8],
            _: &CertificateDer<'_>,
            _: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, Error> {
            Err(Error::General("TLS 1.3 required".into()))
        }
        fn verify_tls13_signature(
            &self,
            msg: &[u8],
            cert: &CertificateDer<'_>,
            sig: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, Error> {
            rustls::crypto::verify_tls13_signature(
                msg,
                cert,
                sig,
                &rustls::crypto::ring::default_provider().signature_verification_algorithms,
            )
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            vec![SignatureScheme::ECDSA_NISTP256_SHA256]
        }
    };
}
impl ClientCertVerifier for Pin {
    fn root_hint_subjects(&self) -> &[DistinguishedName] {
        &[]
    }
    fn verify_client_cert(
        &self,
        cert: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        now: UnixTime,
    ) -> Result<ClientCertVerified, Error> {
        self.check(cert, chain, now)?;
        Ok(ClientCertVerified::assertion())
    }
    signatures!();
}
impl ServerCertVerifier for Pin {
    fn verify_server_cert(
        &self,
        cert: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        self.check(cert, chain, now)?;
        Ok(ServerCertVerified::assertion())
    }
    signatures!();
}
fn private(key: &KeyPair) -> PrivateKeyDer<'static> {
    PrivatePkcs8KeyDer::from(key.serialize_der()).into()
}
pub(super) fn server(key: &KeyPair, peer: &[u8]) -> Res<rustls::ServerConnection> {
    let mut s = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .map_err(|_| "UNAVAILABLE")?
    .with_client_cert_verifier(Pin::new(peer, false)?)
    .with_single_cert(vec![leaf(key, true)?], private(key))
    .map_err(|_| "KEY_LOST")?;
    s.alpn_protocols = vec![ALPN.into()];
    s.send_tls13_tickets = 0;
    s.max_early_data_size = 0;
    s.session_storage = Arc::new(rustls::server::NoServerSessionStorage {});
    rustls::ServerConnection::new(Arc::new(s)).map_err(|_| "UNAVAILABLE")
}
pub(super) fn client(key: &KeyPair, peer: &[u8]) -> Res<rustls::ClientConnection> {
    let mut c = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .map_err(|_| "UNAVAILABLE")?
    .dangerous()
    .with_custom_certificate_verifier(Pin::new(peer, true)?)
    .with_client_auth_cert(vec![leaf(key, false)?], private(key))
    .map_err(|_| "KEY_LOST")?;
    c.alpn_protocols = vec![ALPN.into()];
    c.enable_early_data = false;
    c.resumption = rustls::client::Resumption::disabled();
    rustls::ClientConnection::new(
        Arc::new(c),
        ServerName::try_from("device.invalid").map_err(|_| "BAD_INPUT")?,
    )
    .map_err(|_| "UNAVAILABLE")
}
#[cfg(test)]
pub(super) fn tls_pair(
    a: &KeyPair,
    b: &KeyPair,
    ap: &[u8],
    bp: &[u8],
) -> Res<(rustls::ServerConnection, rustls::ClientConnection)> {
    Ok((server(a, bp)?, client(b, ap)?))
}

#[cfg(test)]
#[test]
fn rejects_ca_wrong_role_and_wrong_alpn() {
    let source = KeyPair::generate().unwrap();
    let reader = KeyPair::generate().unwrap();
    let pin = Pin::new(&source.subject_public_key_info(), true).unwrap();
    let mut p = CertificateParams::default();
    p.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let cert = p.self_signed(&source).unwrap();
    assert!(pin.check(cert.der(), &[], UnixTime::now()).is_err());
    assert!(pin
        .check(&leaf(&source, false).unwrap(), &[], UnixTime::now())
        .is_err());
    let mut s = server(&source, &reader.subject_public_key_info()).unwrap();
    let mut config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_protocol_versions(&[&rustls::version::TLS13])
    .unwrap()
    .dangerous()
    .with_custom_certificate_verifier(pin)
    .with_client_auth_cert(vec![leaf(&reader, false).unwrap()], private(&reader))
    .unwrap();
    config.alpn_protocols = vec![b"wrong".to_vec()];
    let mut c = rustls::ClientConnection::new(
        Arc::new(config),
        ServerName::try_from("device.invalid").unwrap(),
    )
    .unwrap();
    let mut buf = vec![];
    c.write_tls(&mut buf).unwrap();
    s.read_tls(&mut buf.as_slice()).unwrap();
    assert!(matches!(
        s.process_new_packets(),
        Err(Error::NoApplicationProtocol)
    ));
}
