//! RFC 3161 timestamp verification with the cryptography built into Windows. Only the given roots are
//! trusted, and certificates are checked as of the signing time.

use crate::oake_core::is_timestamping_only;
use std::ffi::CStr;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{GetLastError, FILETIME};
use windows_sys::Win32::Security::Cryptography::{
    szOID_ENHANCED_KEY_USAGE, szOID_NIST_sha256, szOID_PKIX_KP_TIMESTAMP_SIGNING, CertCloseStore, CertFindExtension, CertFreeCertificateChain, CertFreeCertificateContext,
    CertGetCertificateChain, CertVerifyCertificateChainPolicy, CryptMemFree, CryptVerifyTimeStampSignature,
    CERT_CHAIN_CONTEXT, CERT_CHAIN_PARA, CERT_CHAIN_POLICY_BASE, CERT_CHAIN_POLICY_PARA,
    CERT_CHAIN_POLICY_STATUS, CERT_CONTEXT, CERT_TRUST_IS_PARTIAL_CHAIN, CRYPT_TIMESTAMP_CONTEXT, HCERTSTORE,
    USAGE_MATCH_TYPE_AND, CertAddEncodedCertificateToStore, CertCreateCertificateChainEngine, CertFreeCertificateChainEngine,
    CertOpenStore, CERT_CHAIN_ENGINE_CONFIG, CERT_STORE_ADD_ALWAYS, CERT_STORE_PROV_MEMORY, HCERTCHAINENGINE, X509_ASN_ENCODING,
};

/// `token` is the TimeStampToken (CMS ContentInfo), `digest` the SHA-256 it must be for, `signed_at` its
/// time in Unix seconds and `roots` the DER certificates to trust. `None` means Windows could not finish
/// the check, for example because the chain to a root is incomplete.
pub fn verify(digest: &[u8], token: &[u8], signed_at: i64, roots: &[Vec<u8>]) -> Option<(bool, String)> {
    let length = u32::try_from(token.len()).ok()?;
    let mut context: *mut CRYPT_TIMESTAMP_CONTEXT = null_mut();
    let mut signer: *mut CERT_CONTEXT = null_mut();
    let mut store: HCERTSTORE = null_mut();

    // SAFETY: `token` outlives the call, and every returned handle is released below.
    unsafe {
        let signed = CryptVerifyTimeStampSignature(
            token.as_ptr(),
            length,
            null(),
            0,
            null_mut(),
            &mut context,
            &mut signer,
            &mut store,
        );
        if signed == 0 {
            let code = GetLastError();
            return Some((false, format!("Windows rejected the timestamp signature (0x{code:08X})")));
        }
        // Compare what Windows read from the signed content, not what another parser found.
        let result = if !is_for_digest(context, digest) {
            Some((false, "The timestamp is for a different file".to_string()))
        } else if !is_timestamp_signer(signer) {
            Some((false, "The signing certificate is not a timestamp certificate".to_string()))
        } else {
            check_chain(signer, store, signed_at, roots)
        };
        CryptMemFree(context.cast());
        CertFreeCertificateContext(signer);
        CertCloseStore(store, 0);
        result
    }
}

unsafe fn is_for_digest(context: *const CRYPT_TIMESTAMP_CONTEXT, digest: &[u8]) -> bool {
    // Windows packs this structure into one buffer without aligning it.
    let info = std::ptr::read_unaligned((*context).pTimeStamp);
    let algorithm = CStr::from_ptr(info.HashAlgorithm.pszObjId.cast());
    let imprint = &info.HashedMessage;
    algorithm == CStr::from_ptr(szOID_NIST_sha256.cast())
        && imprint.cbData as usize == digest.len()
        && std::slice::from_raw_parts(imprint.pbData, digest.len()) == digest
}

/// Windows would also accept a certificate with no stated usage, so require it explicitly.
unsafe fn is_timestamp_signer(signer: *const CERT_CONTEXT) -> bool {
    let info = &*(*signer).pCertInfo;
    let found = CertFindExtension(szOID_ENHANCED_KEY_USAGE, info.cExtension, info.rgExtension);
    if found.is_null() {
        return false;
    }
    let value = std::slice::from_raw_parts((*found).Value.pbData, (*found).Value.cbData as usize);
    is_timestamping_only((*found).fCritical != 0, value)
}

/// A chain engine that trusts only `roots`. The caller frees both handles.
unsafe fn engine_trusting(roots: &[Vec<u8>]) -> Option<(HCERTCHAINENGINE, HCERTSTORE)> {
    let store = CertOpenStore(CERT_STORE_PROV_MEMORY, 0, 0, 0, null());
    if store.is_null() {
        return None;
    }
    let added = roots.iter().all(|der| {
        let Ok(length) = u32::try_from(der.len()) else { return false };
        CertAddEncodedCertificateToStore(store, X509_ASN_ENCODING, der.as_ptr(), length, CERT_STORE_ADD_ALWAYS, null_mut()) != 0
    });
    let mut config: CERT_CHAIN_ENGINE_CONFIG = std::mem::zeroed();
    config.cbSize = std::mem::size_of::<CERT_CHAIN_ENGINE_CONFIG>() as u32;
    config.hExclusiveRoot = store;
    let mut engine: HCERTCHAINENGINE = null_mut();
    if !added || CertCreateCertificateChainEngine(&config, &mut engine) == 0 {
        CertCloseStore(store, 0);
        return None;
    }
    Some((engine, store))
}

/// Unix seconds as the 100-nanosecond count since 1601 that Windows uses.
fn file_time(unix_seconds: i64) -> Option<FILETIME> {
    let ticks = u64::try_from(unix_seconds.checked_add(11_644_473_600)?.checked_mul(10_000_000)?).ok()?;
    Some(FILETIME {
        dwLowDateTime: ticks as u32,
        dwHighDateTime: (ticks >> 32) as u32,
    })
}

/// The signer must lead to a trusted root and be allowed to sign timestamps.
unsafe fn check_chain(
    signer: *const CERT_CONTEXT,
    store: HCERTSTORE,
    signed_at: i64,
    roots: &[Vec<u8>],
) -> Option<(bool, String)> {
    let mut usage = szOID_PKIX_KP_TIMESTAMP_SIGNING.cast_mut();
    let mut para: CERT_CHAIN_PARA = std::mem::zeroed();
    para.cbSize = std::mem::size_of::<CERT_CHAIN_PARA>() as u32;
    para.RequestedUsage.dwType = USAGE_MATCH_TYPE_AND;
    para.RequestedUsage.Usage.cUsageIdentifier = 1;
    para.RequestedUsage.Usage.rgpszUsageIdentifier = &mut usage;

    let time = file_time(signed_at)?;
    let (engine, trusted) = engine_trusting(roots)?;
    let mut chain: *mut CERT_CHAIN_CONTEXT = null_mut();
    let built = CertGetCertificateChain(engine, signer, &time, store, &para, 0, null(), &mut chain);
    CertFreeCertificateChainEngine(engine);
    CertCloseStore(trusted, 0);
    if built == 0 {
        return None;
    }
    let partial = (*chain).TrustStatus.dwErrorStatus & CERT_TRUST_IS_PARTIAL_CHAIN != 0;

    let mut policy: CERT_CHAIN_POLICY_PARA = std::mem::zeroed();
    policy.cbSize = std::mem::size_of::<CERT_CHAIN_POLICY_PARA>() as u32;
    let mut status: CERT_CHAIN_POLICY_STATUS = std::mem::zeroed();
    status.cbSize = std::mem::size_of::<CERT_CHAIN_POLICY_STATUS>() as u32;
    let checked = CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_BASE, chain, &policy, &mut status);
    CertFreeCertificateChain(chain);

    if checked == 0 || partial {
        None
    } else if status.dwError == 0 {
        Some((true, "Verification: OK".to_string()))
    } else {
        Some((false, format!("The timestamp certificate does not lead to a trusted root (0x{:08X})", status.dwError)))
    }
}
