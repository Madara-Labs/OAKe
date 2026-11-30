//! RFC 3161 timestamp verification with the cryptography built into Windows,
//! which trusts the certificates in the Windows certificate store.

use crate::oake_core::is_timestamping_only;
use std::ffi::CStr;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::Security::Cryptography::{
    szOID_ENHANCED_KEY_USAGE, szOID_NIST_sha256, szOID_PKIX_KP_TIMESTAMP_SIGNING, CertCloseStore, CertFindExtension, CertFreeCertificateChain, CertFreeCertificateContext,
    CertGetCertificateChain, CertVerifyCertificateChainPolicy, CryptMemFree, CryptVerifyTimeStampSignature,
    CERT_CHAIN_CONTEXT, CERT_CHAIN_PARA, CERT_CHAIN_POLICY_BASE, CERT_CHAIN_POLICY_PARA,
    CERT_CHAIN_POLICY_STATUS, CERT_CONTEXT, CERT_TRUST_IS_PARTIAL_CHAIN, CRYPT_TIMESTAMP_CONTEXT, HCERTSTORE,
    USAGE_MATCH_TYPE_AND,
};

/// `token` is the TimeStampToken (CMS ContentInfo) and `digest` the SHA-256 it must be for. `None` means Windows could not finish the check,
/// for example because it cannot find the issuing certificates while offline.
pub fn verify(digest: &[u8], token: &[u8]) -> Option<(bool, String)> {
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
            check_chain(signer, store)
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

/// The signer must lead to a trusted root and be allowed to sign timestamps.
unsafe fn check_chain(signer: *const CERT_CONTEXT, store: HCERTSTORE) -> Option<(bool, String)> {
    let mut usage = szOID_PKIX_KP_TIMESTAMP_SIGNING.cast_mut();
    let mut para: CERT_CHAIN_PARA = std::mem::zeroed();
    para.cbSize = std::mem::size_of::<CERT_CHAIN_PARA>() as u32;
    para.RequestedUsage.dwType = USAGE_MATCH_TYPE_AND;
    para.RequestedUsage.Usage.cUsageIdentifier = 1;
    para.RequestedUsage.Usage.rgpszUsageIdentifier = &mut usage;

    let mut chain: *mut CERT_CHAIN_CONTEXT = null_mut();
    if CertGetCertificateChain(null_mut(), signer, null(), store, &para, 0, null(), &mut chain) == 0 {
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
        Some((false, format!("Windows does not trust the timestamp certificate (0x{:08X})", status.dwError)))
    }
}
