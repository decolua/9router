// Port of src/mitm/cert/{generate,rootCA}.js: on-disk root CA lifecycle and
// per-domain leaf certificate generation for SNI-based TLS interception.
pub(crate) mod install;
mod root_ca;

use root_ca::{generate_leaf_cert, generate_root_ca, is_cert_expired, root_ca_paths};
pub(crate) use root_ca::is_cert_expired as expired;
use std::fs;
use std::path::Path;

pub(crate) use root_ca::ROOT_CA_SUBJECT;

pub(crate) struct LeafCert {
    pub(crate) key_pem: String,
    pub(crate) cert_pem: String,
}

/// Ensure a valid (non-expired) root CA exists on disk, generating one if
/// missing or expired. Matches Node's `generateCert()` + the expiry check it
/// performs inline in `manager.js::startServer`.
pub(crate) fn ensure_root_ca(mitm_dir: &Path) -> std::io::Result<bool> {
    let (key_path, cert_path) = root_ca_paths(mitm_dir);
    let existing_cert = fs::read_to_string(&cert_path).ok();
    let exists = key_path.is_file() && existing_cert.is_some();
    let expired = existing_cert
        .as_deref()
        .is_none_or(is_cert_expired);
    if exists && !expired {
        return Ok(false);
    }
    fs::create_dir_all(mitm_dir)?;
    let root = generate_root_ca().map_err(std::io::Error::other)?;
    // Write the cert before the key so a crash mid-write never leaves a key
    // on disk whose matching cert looks present from a stale prior run.
    fs::write(&cert_path, &root.cert_pem)?;
    fs::write(&key_path, &root.key_pem)?;
    Ok(true)
}

/// Read a cert for `domain` signed by the on-disk root CA, generating it if
/// this is the first time `domain` has been seen. Matches Node's
/// `getCertForDomain`, which the SNI callback calls on every new servername.
pub(crate) fn leaf_cert_for_domain(mitm_dir: &Path, domain: &str) -> std::io::Result<LeafCert> {
    let (key_path, cert_path) = root_ca_paths(mitm_dir);
    let root_key_pem = fs::read_to_string(&key_path)?;
    let root_cert_pem = fs::read_to_string(&cert_path)?;
    let (key_pem, cert_pem) = generate_leaf_cert(domain, &root_key_pem, &root_cert_pem)
        .map_err(std::io::Error::other)?;
    Ok(LeafCert { key_pem, cert_pem })
}

/// Root CA cert PEM for chaining onto leaf certs served over TLS (the SNI
/// callback in Node sends `leafCert + rootCAPem` so clients can build the
/// chain without the root being pre-trusted for the handshake itself).
pub(crate) fn root_ca_cert_pem(mitm_dir: &Path) -> std::io::Result<String> {
    fs::read_to_string(root_ca_paths(mitm_dir).1)
}

pub(crate) fn root_ca_exists(mitm_dir: &Path) -> bool {
    let (key_path, cert_path) = root_ca_paths(mitm_dir);
    key_path.is_file() && cert_path.is_file()
}

#[cfg(test)]
mod tests {
    use super::*;
    use x509_parser::prelude::*;

    #[test]
    fn root_ca_is_generated_once_and_reused() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!root_ca_exists(dir.path()));
        assert!(ensure_root_ca(dir.path()).unwrap(), "first call generates");
        assert!(root_ca_exists(dir.path()));
        let first_cert = root_ca_cert_pem(dir.path()).unwrap();
        assert!(!ensure_root_ca(dir.path()).unwrap(), "second call reuses");
        assert_eq!(root_ca_cert_pem(dir.path()).unwrap(), first_cert, "not regenerated");

        let (_, pem) = parse_x509_pem(first_cert.as_bytes()).unwrap();
        let cert = pem.parse_x509().unwrap();
        assert!(cert.basic_constraints().unwrap().unwrap().value.ca, "root must be a CA");
        assert_eq!(
            cert.subject().iter_common_name().next().unwrap().as_str().unwrap(),
            ROOT_CA_SUBJECT
        );
        let validity = cert.validity();
        let lifetime_days = (validity.not_after.timestamp() - validity.not_before.timestamp()) / 86400;
        assert!((3649..=3651).contains(&lifetime_days), "root CA should last ~10 years, got {lifetime_days}d");
    }

    #[test]
    fn leaf_cert_is_signed_by_the_root_and_covers_the_domain() {
        let dir = tempfile::tempdir().unwrap();
        ensure_root_ca(dir.path()).unwrap();
        let leaf = leaf_cert_for_domain(dir.path(), "example.test").unwrap();

        let (_, leaf_pem) = parse_x509_pem(leaf.cert_pem.as_bytes()).unwrap();
        let leaf_cert = leaf_pem.parse_x509().unwrap();
        assert!(!leaf_cert.basic_constraints().unwrap().unwrap().value.ca, "leaf must not be a CA");
        let sans: Vec<_> = leaf_cert
            .subject_alternative_name()
            .unwrap()
            .unwrap()
            .value
            .general_names
            .iter()
            .filter_map(|name| match name {
                x509_parser::extensions::GeneralName::DNSName(n) => Some(*n),
                _ => None,
            })
            .collect();
        assert!(sans.contains(&"example.test"), "{sans:?}");
        assert!(sans.contains(&"*.example.test"), "{sans:?}");

        let root_pem_text = root_ca_cert_pem(dir.path()).unwrap();
        let (_, root_pem) = parse_x509_pem(root_pem_text.as_bytes()).unwrap();
        let root_cert = root_pem.parse_x509().unwrap();
        assert_eq!(leaf_cert.issuer(), root_cert.subject(), "leaf issuer must be the root subject");
        leaf_cert.verify_signature(Some(root_cert.public_key())).expect("leaf must verify against the root's key");

        // Every call to leaf_cert_for_domain mints a fresh leaf key pair (no cache
        // at this layer — the SNI callback in server.rs is responsible for caching).
        let leaf2 = leaf_cert_for_domain(dir.path(), "example.test").unwrap();
        assert_ne!(leaf.key_pem, leaf2.key_pem);
    }

    #[test]
    fn expired_root_ca_is_regenerated() {
        let dir = tempfile::tempdir().unwrap();
        ensure_root_ca(dir.path()).unwrap();
        let (key_path, cert_path) = root_ca_paths(dir.path());
        let stale_key = fs::read_to_string(&key_path).unwrap();
        let stale_cert = fs::read_to_string(&cert_path).unwrap();
        // Simulate an expired cert without waiting 10 years: corrupt it so
        // `is_cert_expired` falls into its "unreadable → treat as expired" branch,
        // the same branch Node's `isCertExpired` takes on a parse failure.
        fs::write(&cert_path, "not a certificate").unwrap();
        assert!(ensure_root_ca(dir.path()).unwrap(), "unparseable cert must be regenerated");
        assert_ne!(fs::read_to_string(&key_path).unwrap(), stale_key);
        assert_ne!(fs::read_to_string(&cert_path).unwrap(), stale_cert);
    }
}
