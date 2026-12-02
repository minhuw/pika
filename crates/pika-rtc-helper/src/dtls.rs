use sha2::{Digest, Sha256};
use str0m::config::DtlsCert;
use thiserror::Error;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DtlsPinError {
	#[error("malformed DTLS sha-256 fingerprint: {0}")]
	MalformedFingerprint(String),
	#[error("SDP missing required a=fingerprint attribute")]
	MissingFingerprint,
	#[error("SDP contains unsupported fingerprint algorithm '{0}' (only sha-256 is permitted)")]
	UnsupportedAlgorithm(String),
	#[error("SDP fingerprint mismatch: expected {expected}, found {actual}")]
	FingerprintMismatch { expected: String, actual: String },
	#[error("failed to generate ephemeral P-256 DTLS certificate: {0}")]
	CertGeneration(String),
}

/// Normalize and validate a 32-byte SHA-256 DTLS fingerprint in either
/// colon-separated format (`AA:BB:...:FF`) or bare 64-hex format (`aabb...ff`),
/// returning canonical uppercase colon-separated `AA:BB:...:FF`.
pub fn normalize_sha256_fingerprint(raw: &str) -> Result<String, DtlsPinError> {
	let trimmed = raw.trim();
	if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
		let mut out = String::with_capacity(95);
		for i in 0..32 {
			if i > 0 {
				out.push(':');
			}
			let start = i * 2;
			out.push_str(&trimmed[start..start + 2].to_ascii_uppercase());
		}
		return Ok(out);
	}
	let parts: Vec<&str> = trimmed.split(':').collect();
	if parts.len() != 32 {
		return Err(DtlsPinError::MalformedFingerprint(format!(
			"expected 32 colon-separated octets or 64 hex chars, found {} part(s)",
			parts.len()
		)));
	}
	let mut out = String::with_capacity(95);
	for (idx, part) in parts.iter().enumerate() {
		if part.len() != 2 || !part.bytes().all(|b| b.is_ascii_hexdigit()) {
			return Err(DtlsPinError::MalformedFingerprint(format!(
				"invalid hex octet '{}' at index {}",
				part, idx
			)));
		}
		if idx > 0 {
			out.push(':');
		}
		out.push_str(&part.to_ascii_uppercase());
	}
	Ok(out)
}

/// Format raw DER X.509 certificate bytes as an uppercase colon-separated SHA-256
/// DTLS fingerprint (`AA:BB:...`).
pub fn sha256_fingerprint_from_der(cert_der: &[u8]) -> String {
	let digest = Sha256::digest(cert_der);
	let mut out = String::with_capacity(95);
	for (idx, byte) in digest.iter().enumerate() {
		if idx > 0 {
			out.push(':');
		}
		use std::fmt::Write;
		let _ = write!(&mut out, "{:02X}", byte);
	}
	out
}

/// Generate a fresh ephemeral P-256 DTLS certificate via `str0m`'s active crypto provider
/// and return `(DtlsCert, normalized_sha256_fingerprint)`.
pub fn generate_ephemeral_dtls_cert() -> Result<(DtlsCert, String), DtlsPinError> {
	let provider = str0m::crypto::from_feature_flags();
	let cert = provider
		.dtls_provider
		.generate_certificate()
		.ok_or_else(|| DtlsPinError::CertGeneration("provider returned no certificate".to_string()))?;
	let fp = sha256_fingerprint_from_der(&cert.certificate);
	Ok((cert, fp))
}

/// Enforce RFC-005 §3.1 strict single-fingerprint DTLS pinning:
/// - SDP must contain at least one `a=fingerprint:` attribute.
/// - EVERY session-level and media-level `a=fingerprint:` attribute must use
///   algorithm `sha-256` and match `expected_dtls_sha256` exactly.
/// - Missing, malformed, mixed-algorithm, or mismatched fingerprints are rejected immediately.
pub fn verify_sdp_single_fingerprint(sdp: &str, expected_dtls_sha256: &str) -> Result<String, DtlsPinError> {
	let expected = normalize_sha256_fingerprint(expected_dtls_sha256)?;
	let mut seen_count = 0usize;

	for raw_line in sdp.split(['\r', '\n']) {
		let line = raw_line.trim();
		if line.is_empty() {
			continue;
		}
		let Some(rest) = line.strip_prefix("a=fingerprint:") else {
			continue;
		};
		let mut tokens = rest.split_whitespace();
		let Some(alg) = tokens.next() else {
			return Err(DtlsPinError::MalformedFingerprint(line.to_string()));
		};
		let Some(value) = tokens.next() else {
			return Err(DtlsPinError::MalformedFingerprint(line.to_string()));
		};
		if tokens.next().is_some() {
			return Err(DtlsPinError::MalformedFingerprint(format!(
				"unexpected trailing tokens in '{}'",
				line
			)));
		}
		if !alg.eq_ignore_ascii_case("sha-256") {
			return Err(DtlsPinError::UnsupportedAlgorithm(alg.to_string()));
		}
		let actual = normalize_sha256_fingerprint(value)?;
		if actual != expected {
			return Err(DtlsPinError::FingerprintMismatch { expected, actual });
		}
		seen_count += 1;
	}

	if seen_count == 0 {
		return Err(DtlsPinError::MissingFingerprint);
	}

	Ok(expected)
}

/// Extract and verify a single consistent `sha-256` fingerprint across all
/// `a=fingerprint:` lines in a locally generated SDP.
pub fn extract_single_sha256_fingerprint(sdp: &str) -> Result<String, DtlsPinError> {
	let mut first: Option<String> = None;
	for raw_line in sdp.split(['\r', '\n']) {
		let line = raw_line.trim();
		let Some(rest) = line.strip_prefix("a=fingerprint:") else {
			continue;
		};
		let mut tokens = rest.split_whitespace();
		let Some(alg) = tokens.next() else {
			return Err(DtlsPinError::MalformedFingerprint(line.to_string()));
		};
		let Some(value) = tokens.next() else {
			return Err(DtlsPinError::MalformedFingerprint(line.to_string()));
		};
		if tokens.next().is_some() {
			return Err(DtlsPinError::MalformedFingerprint(line.to_string()));
		}
		if !alg.eq_ignore_ascii_case("sha-256") {
			return Err(DtlsPinError::UnsupportedAlgorithm(alg.to_string()));
		}
		let normalized = normalize_sha256_fingerprint(value)?;
		match &first {
			None => first = Some(normalized),
			Some(expected) if expected != &normalized => {
				return Err(DtlsPinError::FingerprintMismatch {
					expected: expected.clone(),
					actual: normalized,
				});
			}
			Some(_) => {}
		}
	}
	first.ok_or(DtlsPinError::MissingFingerprint)
}
