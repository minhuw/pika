pub use pika_core::util::*;

use base64ct::Encoding;

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).expect("system randomness unavailable");
    buf
}

/// A random 32-byte secret as unpadded base64url: 43 characters.
pub fn random_secret() -> String {
    base64ct::Base64UrlUnpadded::encode_string(&random_bytes::<32>())
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
