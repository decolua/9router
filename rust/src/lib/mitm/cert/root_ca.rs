// Port of src/mitm/cert/rootCA.js: generate and load a self-signed root CA that
// signs per-domain leaf certificates for TLS interception.
//
// Deliberate divergence from the Node original: the key type is ECDSA P-384
// (rcgen's default) instead of RSA 2048. Every platform this project supports
// trusts ECDSA roots in its system store (macOS Keychain, Windows CertStore,
// Linux ca-certificates/NSS); switching away from RSA does not weaken the
// certificate chain and avoids pulling in a second crypto backend (RSA key
// generation in rcgen requires aws-lc-rs, not the ring backend already used
// elsewhere in this crate).
use rcgen::{
    CertificateParams, DistinguishedName, DnType, Issuer, IsCa, KeyPair, KeyUsagePurpose,
};
use std::path::{Path, PathBuf};
use time::{Duration, OffsetDateTime};

pub(crate) const ROOT_CA_SUBJECT: &str = "9Router MITM Root CA";
const EXPIRY_GRACE: Duration = Duration::days(30);
const ROOT_CA_LIFETIME: Duration = Duration::days(365 * 10);

pub(crate) fn root_ca_paths(mitm_dir: &Path) -> (PathBuf, PathBuf) {
    (mitm_dir.join("rootCA.key"), mitm_dir.join("rootCA.crt"))
}

/// True when the cert is unreadable/unparseable, or expires within 30 days —
/// matching Node's `isCertExpired`, which also treats unreadable certs as expired.
pub(crate) fn is_cert_expired(cert_pem: &str) -> bool {
    let Ok((_, pem)) = x509_parser::pem::parse_x509_pem(cert_pem.as_bytes()) else {
        return true;
    };
    let Ok(cert) = pem.parse_x509() else {
        return true;
    };
    let Ok(not_after) = OffsetDateTime::from_unix_timestamp(cert.validity().not_after.timestamp())
    else {
        return true;
    };
    not_after < OffsetDateTime::now_utc() + EXPIRY_GRACE
}

pub(crate) struct RootCa {
    pub(crate) key_pem: String,
    pub(crate) cert_pem: String,
}

/// Generate a fresh self-signed root CA (new key pair each call — the caller
/// decides whether regeneration is needed via `is_cert_expired`).
pub(crate) fn generate_root_ca() -> Result<RootCa, rcgen::Error> {
    let key = KeyPair::generate()?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, ROOT_CA_SUBJECT);
    dn.push(DnType::OrganizationName, "9Router");
    dn.push(DnType::CountryName, "US");
    let now = OffsetDateTime::now_utc();
    let mut params = CertificateParams::new(Vec::<String>::new())?;
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    params.not_before = now;
    params.not_after = now + ROOT_CA_LIFETIME;
    let cert = params.self_signed(&key)?;
    Ok(RootCa {
        key_pem: key.serialize_pem(),
        cert_pem: cert.pem(),
    })
}

/// Sign a leaf certificate for `domain` (plus its `*.domain` wildcard), issued
/// by the given root CA — matching Node's `generateLeafCert`.
pub(crate) fn generate_leaf_cert(
    domain: &str,
    root_key_pem: &str,
    root_cert_pem: &str,
) -> Result<(String, String), rcgen::Error> {
    let root_key = KeyPair::from_pem(root_key_pem)?;
    let issuer = Issuer::from_ca_cert_pem(root_cert_pem, root_key)?;
    let leaf_key = KeyPair::generate()?;
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, domain);
    let now = OffsetDateTime::now_utc();
    let mut params =
        CertificateParams::new(vec![domain.to_owned(), format!("*.{domain}")])?;
    params.distinguished_name = dn;
    params.is_ca = IsCa::ExplicitNoCa;
    params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    params.extended_key_usages = vec![
        rcgen::ExtendedKeyUsagePurpose::ServerAuth,
        rcgen::ExtendedKeyUsagePurpose::ClientAuth,
    ];
    params.not_before = now;
    params.not_after = now + Duration::days(365);
    let cert = params.signed_by(&leaf_key, &issuer)?;
    Ok((leaf_key.serialize_pem(), cert.pem()))
}
