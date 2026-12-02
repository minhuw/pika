//! Pure-Rust, `wasm32`-clean cryptographic primitives for `pika-backend`:
//! - RFC 3174 SHA-1 & RFC 2104 HMAC-SHA1 (for `coturn` ephemeral TURN credentials, RFC-005 §3.2)
//! - NIST P-256 (secp256r1) ECDSA + SHA-256 SPKI verification (for `POST /api/v1/nodes/join`, RFC-004 §3.1)

use sha2::{Digest, Sha256};

// ============================================================================
// RFC 3174 SHA-1 & RFC 2104 HMAC-SHA1 (coturn ephemeral credentials)
// ============================================================================

pub fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xefcd_ab89;
    let mut h2: u32 = 0x98ba_dcfe;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xc3d2_e1f0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (i, word) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ed9_eba1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1b_bcdc_u32),
                _ => (b ^ c ^ d, 0xca62_c1d6_u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    out[0..4].copy_from_slice(&h0.to_be_bytes());
    out[4..8].copy_from_slice(&h1.to_be_bytes());
    out[8..12].copy_from_slice(&h2.to_be_bytes());
    out[12..16].copy_from_slice(&h3.to_be_bytes());
    out[16..20].copy_from_slice(&h4.to_be_bytes());
    out
}

pub fn hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha1(key);
        key_block[..20].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut inner = Vec::with_capacity(64 + msg.len());
    for b in key_block {
        inner.push(b ^ 0x36);
    }
    inner.extend_from_slice(msg);
    let inner_digest = sha1(&inner);

    let mut outer = [0u8; 64 + 20];
    for (i, b) in key_block.into_iter().enumerate() {
        outer[i] = b ^ 0x5c;
    }
    outer[64..].copy_from_slice(&inner_digest);
    sha1(&outer)
}

// ============================================================================
// Pure-Rust NIST P-256 (secp256r1) ECDSA-SHA256 Verification
// ============================================================================

/// 256-bit unsigned integer stored as 4 little-endian 64-bit limbs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct U256([u64; 4]);

const ZERO: U256 = U256([0, 0, 0, 0]);
const ONE: U256 = U256([1, 0, 0, 0]);

/// P-256 prime modulus p = 2^256 - 2^224 + 2^192 + 2^96 - 1
const P256_P: U256 = U256([
    0xffff_ffff_ffff_ffff,
    0x0000_0000_ffff_ffff,
    0x0000_0000_0000_0000,
    0xffff_ffff_0000_0001,
]);

/// P-256 curve order n
const P256_N: U256 = U256([
    0xf3b9_cac2_fc63_2551,
    0xbce6_faad_a717_9e84,
    0xffff_ffff_ffff_ffff,
    0xffff_ffff_0000_0000,
]);

/// P-256 curve parameter b
const P256_B: U256 = U256([
    0x3bce_3c3e_27d2_604b,
    0x651d_06b0_cc53_b0f6,
    0xb3eb_bd55_7698_86bc,
    0x5ac6_35d8_aa3a_93e7,
]);

/// P-256 generator G = (Gx, Gy)
const P256_GX: U256 = U256([
    0xf4a1_3945_d898_c296,
    0x7703_7d81_2deb_33a0,
    0xf8bc_e6e5_63a4_40f2,
    0x6b17_d1f2_e12c_4247,
]);

const P256_GY: U256 = U256([
    0xcbb6_4068_37bf_51f5,
    0x2bce_3357_6b31_5ece,
    0x8ee7_eb4a_7c0f_9e16,
    0x4fe3_42e2_fe1a_7f9b,
]);

impl U256 {
    fn from_be_bytes(b: &[u8; 32]) -> Self {
        Self([
            u64::from_be_bytes(b[24..32].try_into().unwrap()),
            u64::from_be_bytes(b[16..24].try_into().unwrap()),
            u64::from_be_bytes(b[8..16].try_into().unwrap()),
            u64::from_be_bytes(b[0..8].try_into().unwrap()),
        ])
    }

    fn is_zero(self) -> bool {
        self.0 == [0, 0, 0, 0]
    }

    fn cmp(self, rhs: Self) -> std::cmp::Ordering {
        for i in (0..4).rev() {
            match self.0[i].cmp(&rhs.0[i]) {
                std::cmp::Ordering::Equal => continue,
                ord => return ord,
            }
        }
        std::cmp::Ordering::Equal
    }

    fn bit(self, idx: usize) -> bool {
        if idx >= 256 {
            return false;
        }
        ((self.0[idx / 64] >> (idx % 64)) & 1) == 1
    }

    fn add_with_carry(self, rhs: Self) -> (Self, bool) {
        let mut out = [0u64; 4];
        let mut carry = 0u128;
        for (i, slot) in out.iter_mut().enumerate() {
            let sum = u128::from(self.0[i]) + u128::from(rhs.0[i]) + carry;
            *slot = sum as u64;
            carry = sum >> 64;
        }
        (Self(out), carry != 0)
    }

    fn sub_with_borrow(self, rhs: Self) -> (Self, bool) {
        let mut out = [0u64; 4];
        let mut borrow = 0u128;
        for (i, slot) in out.iter_mut().enumerate() {
            let a = u128::from(self.0[i]);
            let b = u128::from(rhs.0[i]) + borrow;
            if a >= b {
                *slot = (a - b) as u64;
                borrow = 0;
            } else {
                *slot = ((1u128 << 64) + a - b) as u64;
                borrow = 1;
            }
        }
        (Self(out), borrow != 0)
    }

    fn add_mod(self, rhs: Self, m: Self) -> Self {
        let (sum, carry) = self.add_with_carry(rhs);
        if carry || sum.cmp(m) != std::cmp::Ordering::Less {
            sum.sub_with_borrow(m).0
        } else {
            sum
        }
    }

    fn sub_mod(self, rhs: Self, m: Self) -> Self {
        let (diff, borrow) = self.sub_with_borrow(rhs);
        if borrow {
            diff.add_with_carry(m).0
        } else {
            diff
        }
    }

    /// Modular multiplication `self * rhs mod m` via 256-step binary shift-and-add.
    /// Simple, overflow-free, and exact for any 256-bit modulus `m` (both `p` and `n`).
    fn mul_mod(self, rhs: Self, m: Self) -> Self {
        let mut acc = ZERO;
        let a = if self.cmp(m) != std::cmp::Ordering::Less {
            self.sub_with_borrow(m).0
        } else {
            self
        };
        for i in (0..256).rev() {
            acc = acc.add_mod(acc, m);
            if rhs.bit(i) {
                acc = acc.add_mod(a, m);
            }
        }
        acc
    }

    /// Modular exponentiation `self^exp mod m`.
    fn pow_mod(self, exp: Self, m: Self) -> Self {
        let mut res = ONE;
        let mut base = if self.cmp(m) != std::cmp::Ordering::Less {
            self.sub_with_borrow(m).0
        } else {
            self
        };
        for i in 0..256 {
            if exp.bit(i) {
                res = res.mul_mod(base, m);
            }
            base = base.mul_mod(base, m);
        }
        res
    }

    /// Modular inverse for prime modulus `m` via Fermat's Little Theorem (`a^(m - 2) mod m`).
    fn inv_mod_prime(self, m: Self) -> Self {
        let two = U256([2, 0, 0, 0]);
        let exp = m.sub_with_borrow(two).0;
        self.pow_mod(exp, m)
    }
}

/// Affine point on P-256 (`infinity = true` represents the point at infinity).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AffinePoint {
    x: U256,
    y: U256,
    infinity: bool,
}

impl AffinePoint {
    const INFINITY: Self = Self {
        x: ZERO,
        y: ZERO,
        infinity: true,
    };

    const GENERATOR: Self = Self {
        x: P256_GX,
        y: P256_GY,
        infinity: false,
    };

    fn is_on_curve(self) -> bool {
        if self.infinity {
            return false;
        }
        if self.x.cmp(P256_P) != std::cmp::Ordering::Less
            || self.y.cmp(P256_P) != std::cmp::Ordering::Less
        {
            return false;
        }
        // y^2 == x^3 - 3x + b (mod p)
        let y2 = self.y.mul_mod(self.y, P256_P);
        let x2 = self.x.mul_mod(self.x, P256_P);
        let x3 = x2.mul_mod(self.x, P256_P);
        let three_x = self
            .x
            .add_mod(self.x, P256_P)
            .add_mod(self.x, P256_P);
        let rhs = x3.sub_mod(three_x, P256_P).add_mod(P256_B, P256_P);
        y2 == rhs
    }
}

/// Jacobian projective point `(X, Y, Z)` representing `(X/Z^2, Y/Z^3)`.
#[derive(Clone, Copy, Debug)]
struct JacobianPoint {
    x: U256,
    y: U256,
    z: U256,
}

impl JacobianPoint {
    const INFINITY: Self = Self {
        x: ONE,
        y: ONE,
        z: ZERO,
    };

    fn from_affine(p: AffinePoint) -> Self {
        if p.infinity {
            Self::INFINITY
        } else {
            Self {
                x: p.x,
                y: p.y,
                z: ONE,
            }
        }
    }

    fn is_infinity(self) -> bool {
        self.z.is_zero()
    }

    fn to_affine(self) -> AffinePoint {
        if self.is_infinity() {
            return AffinePoint::INFINITY;
        }
        let z_inv = self.z.inv_mod_prime(P256_P);
        let z_inv2 = z_inv.mul_mod(z_inv, P256_P);
        let z_inv3 = z_inv2.mul_mod(z_inv, P256_P);
        AffinePoint {
            x: self.x.mul_mod(z_inv2, P256_P),
            y: self.y.mul_mod(z_inv3, P256_P),
            infinity: false,
        }
    }

    /// Standard Jacobian doubling for a = -3 curves (dbl-2001-b).
    fn double(self) -> Self {
        if self.is_infinity() || self.y.is_zero() {
            return Self::INFINITY;
        }
        let p = P256_P;
        let delta = self.z.mul_mod(self.z, p);
        let gamma = self.y.mul_mod(self.y, p);
        let beta = self.x.mul_mod(gamma, p);
        let t1 = self.x.sub_mod(delta, p);
        let t2 = self.x.add_mod(delta, p);
        let t3 = t1.mul_mod(t2, p);
        let alpha = t3.add_mod(t3, p).add_mod(t3, p); // 3 * (X - Z^2)(X + Z^2)

        let alpha2 = alpha.mul_mod(alpha, p);
        let beta2 = beta.add_mod(beta, p);
        let beta4 = beta2.add_mod(beta2, p);
        let beta8 = beta4.add_mod(beta4, p);
        let x3 = alpha2.sub_mod(beta8, p);

        let yz = self.y.mul_mod(self.z, p);
        let z3 = yz.add_mod(yz, p);

        let gamma_sq = gamma.mul_mod(gamma, p);
        let gamma_sq2 = gamma_sq.add_mod(gamma_sq, p);
        let gamma_sq4 = gamma_sq2.add_mod(gamma_sq2, p);
        let gamma_sq8 = gamma_sq4.add_mod(gamma_sq4, p);
        let y3 = alpha.mul_mod(beta4.sub_mod(x3, p), p).sub_mod(gamma_sq8, p);

        Self {
            x: x3,
            y: y3,
            z: z3,
        }
    }

    /// Mixed addition: Jacobian `self` + Affine `rhs`.
    fn add_affine(self, rhs: AffinePoint) -> Self {
        if rhs.infinity {
            return self;
        }
        if self.is_infinity() {
            return Self::from_affine(rhs);
        }
        let p = P256_P;
        let z1z1 = self.z.mul_mod(self.z, p);
        let u2 = rhs.x.mul_mod(z1z1, p);
        let s2 = rhs.y.mul_mod(self.z, p).mul_mod(z1z1, p);
        let h = u2.sub_mod(self.x, p);
        let r = s2.sub_mod(self.y, p);

        if h.is_zero() {
            if r.is_zero() {
                return self.double();
            }
            return Self::INFINITY;
        }

        let hh = h.mul_mod(h, p);
        let hhh = hh.mul_mod(h, p);
        let v = self.x.mul_mod(hh, p);

        let r2 = r.mul_mod(r, p);
        let v2 = v.add_mod(v, p);
        let x3 = r2.sub_mod(hhh, p).sub_mod(v2, p);
        let y3 = r
            .mul_mod(v.sub_mod(x3, p), p)
            .sub_mod(self.y.mul_mod(hhh, p), p);
        let z3 = self.z.mul_mod(h, p);

        Self {
            x: x3,
            y: y3,
            z: z3,
        }
    }

    fn scalar_mul_affine(scalar: U256, pt: AffinePoint) -> Self {
        let mut acc = Self::INFINITY;
        for i in (0..256).rev() {
            acc = acc.double();
            if scalar.bit(i) {
                acc = acc.add_affine(pt);
            }
        }
        acc
    }

    /// Shamir's trick: computes `u1 * G + u2 * Q` in a single 256-bit doubling loop.
    fn shamir_mul_add(u1: U256, g: AffinePoint, u2: U256, q: AffinePoint) -> Self {
        let g_plus_q = Self::from_affine(g).add_affine(q).to_affine();
        let mut acc = Self::INFINITY;
        for i in (0..256).rev() {
            acc = acc.double();
            match (u1.bit(i), u2.bit(i)) {
                (true, true) => acc = acc.add_affine(g_plus_q),
                (true, false) => acc = acc.add_affine(g),
                (false, true) => acc = acc.add_affine(q),
                (false, false) => {}
            }
        }
        acc
    }
}

/// Expected X.509 SPKI DER header for an uncompressed ECDSA P-256 public key:
/// `SEQUENCE { SEQUENCE { OID ecPublicKey, OID prime256v1 }, BIT STRING (0 unused, 0x04 || X || Y) }`
const P256_SPKI_PREFIX: [u8; 26] = [
    0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
    0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
];

fn parse_p256_spki_point(spki_der: &[u8]) -> Option<AffinePoint> {
    let raw_point = if spki_der.len() == 91 && spki_der.starts_with(&P256_SPKI_PREFIX) {
        &spki_der[26..]
    } else if spki_der.len() == 65 && spki_der[0] == 0x04 {
        spki_der
    } else {
        return None;
    };
    if raw_point.len() != 65 || raw_point[0] != 0x04 {
        return None;
    }
    let x = U256::from_be_bytes(raw_point[1..33].try_into().ok()?);
    let y = U256::from_be_bytes(raw_point[33..65].try_into().ok()?);
    let pt = AffinePoint {
        x,
        y,
        infinity: false,
    };
    pt.is_on_curve().then_some(pt)
}

fn parse_der_int_32(input: &[u8]) -> Option<(U256, &[u8])> {
    if input.len() < 3 || input[0] != 0x02 {
        return None;
    }
    let len = input[1] as usize;
    if len == 0 || input.len() < 2 + len {
        return None;
    }
    let bytes = &input[2..2 + len];
    // Reject negative integers or non-minimal leading zeros.
    if (bytes[0] & 0x80) != 0 {
        return None;
    }
    let trimmed = if bytes.len() > 1 && bytes[0] == 0x00 {
        if (bytes[1] & 0x80) == 0 {
            return None;
        }
        &bytes[1..]
    } else {
        bytes
    };
    if trimmed.len() > 32 {
        return None;
    }
    let mut padded = [0u8; 32];
    padded[32 - trimmed.len()..].copy_from_slice(trimmed);
    Some((U256::from_be_bytes(&padded), &input[2 + len..]))
}

fn parse_ecdsa_signature(sig: &[u8]) -> Option<(U256, U256)> {
    // IEEE P1363 64-byte raw `(r || s)` (WebCrypto default)
    if sig.len() == 64 {
        let r = U256::from_be_bytes(sig[0..32].try_into().ok()?);
        let s = U256::from_be_bytes(sig[32..64].try_into().ok()?);
        return Some((r, s));
    }
    // ASN.1 DER `SEQUENCE { INTEGER r, INTEGER s }`
    if sig.len() >= 8 && sig[0] == 0x30 {
        let seq_len = sig[1] as usize;
        if sig.len() != 2 + seq_len {
            return None;
        }
        let (r, rest) = parse_der_int_32(&sig[2..])?;
        let (s, tail) = parse_der_int_32(rest)?;
        if !tail.is_empty() {
            return None;
        }
        return Some((r, s));
    }
    None
}

/// Verifies a P-256 ECDSA signature over a 32-byte SHA-256 `digest` against `spki_der`.
pub fn verify_p256_spki_digest(spki_der: &[u8], digest: &[u8; 32], sig: &[u8]) -> bool {
    let Some(q) = parse_p256_spki_point(spki_der) else {
        return false;
    };
    let Some((r, s)) = parse_ecdsa_signature(sig) else {
        return false;
    };
    if r.is_zero()
        || r.cmp(P256_N) != std::cmp::Ordering::Less
        || s.is_zero()
        || s.cmp(P256_N) != std::cmp::Ordering::Less
    {
        return false;
    }
    let mut z = U256::from_be_bytes(digest);
    if z.cmp(P256_N) != std::cmp::Ordering::Less {
        z = z.sub_with_borrow(P256_N).0;
    }
    let s_inv = s.inv_mod_prime(P256_N);
    let u1 = z.mul_mod(s_inv, P256_N);
    let u2 = r.mul_mod(s_inv, P256_N);
    let pt = JacobianPoint::shamir_mul_add(u1, AffinePoint::GENERATOR, u2, q).to_affine();
    if pt.infinity {
        return false;
    }
    let x_mod_n = if pt.x.cmp(P256_N) != std::cmp::Ordering::Less {
        pt.x.sub_with_borrow(P256_N).0
    } else {
        pt.x
    };
    x_mod_n == r
}

/// Verifies a P-256 ECDSA-SHA256 signature over `message` against `spki_der`
/// (accepts both 64-byte WebCrypto IEEE P1363 and ASN.1 DER signatures).
pub fn verify_p256_spki_sha256(spki_der: &[u8], message: &[u8], sig: &[u8]) -> bool {
    let digest: [u8; 32] = Sha256::digest(message).into();
    verify_p256_spki_digest(spki_der, &digest, sig)
}

/// Builds a P-256 keypair (`spki_der`) and signs `message` with SHA-256 + ECDSA (IEEE P1363 64-byte)
/// using a caller-provided 32-byte private key and deterministic nonce `k` (test/fixture helper).
pub fn test_p256_keypair_and_sign(priv_key_be: &[u8; 32], k_be: &[u8; 32], message: &[u8]) -> (Vec<u8>, [u8; 64]) {
    let d = U256::from_be_bytes(priv_key_be);
    let pub_pt = JacobianPoint::scalar_mul_affine(d, AffinePoint::GENERATOR).to_affine();
    let mut spki = Vec::with_capacity(91);
    spki.extend_from_slice(&P256_SPKI_PREFIX);
    spki.push(0x04);
    for limb in pub_pt.x.0.iter().rev() {
        spki.extend_from_slice(&limb.to_be_bytes());
    }
    for limb in pub_pt.y.0.iter().rev() {
        spki.extend_from_slice(&limb.to_be_bytes());
    }

    let digest: [u8; 32] = Sha256::digest(message).into();
    let mut z = U256::from_be_bytes(&digest);
    if z.cmp(P256_N) != std::cmp::Ordering::Less {
        z = z.sub_with_borrow(P256_N).0;
    }
    let k = U256::from_be_bytes(k_be);
    let r_pt = JacobianPoint::scalar_mul_affine(k, AffinePoint::GENERATOR).to_affine();
    let r = if r_pt.x.cmp(P256_N) != std::cmp::Ordering::Less {
        r_pt.x.sub_with_borrow(P256_N).0
    } else {
        r_pt.x
    };
    let k_inv = k.inv_mod_prime(P256_N);
    let s = k_inv.mul_mod(z.add_mod(r.mul_mod(d, P256_N), P256_N), P256_N);

    let mut sig = [0u8; 64];
    for (i, limb) in r.0.iter().rev().enumerate() {
        sig[i * 8..(i + 1) * 8].copy_from_slice(&limb.to_be_bytes());
    }
    for (i, limb) in s.0.iter().rev().enumerate() {
        sig[32 + i * 8..32 + (i + 1) * 8].copy_from_slice(&limb.to_be_bytes());
    }
    (spki, sig)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc2202_hmac_sha1_vectors() {
        // Test case 1: key = 20 x 0x0b, data = "Hi There"
        let mac1 = hmac_sha1(&[0x0b; 20], b"Hi There");
        assert_eq!(hex::encode(mac1), "b617318655057264e28bc0b6fb378c8ef146be00");

        // Test case 2: key = "Jefe", data = "what do ya want for nothing?"
        let mac2 = hmac_sha1(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(hex::encode(mac2), "effcdf6ae5eb2fa2d27416d5f184df9c259a7c79");
    }

    #[test]
    fn p256_sign_and_verify_roundtrip_and_tamper_rejection() {
        let priv_key = [
            0xc9, 0xaf, 0xa9, 0xd8, 0x45, 0xba, 0x75, 0x16, 0x6b, 0x5c, 0x21, 0x57, 0x67, 0xb1,
            0xd6, 0x93, 0x4e, 0x50, 0xc3, 0xdb, 0x36, 0xe8, 0x9b, 0x12, 0x7b, 0x8a, 0x62, 0x2b,
            0x12, 0x0f, 0x67, 0x21,
        ];
        let k = [
            0xa6, 0xe3, 0xc5, 0x7d, 0xd0, 0x1a, 0xbe, 0x90, 0x08, 0x65, 0x38, 0x39, 0x83, 0x55,
            0xdd, 0x4c, 0x3b, 0x17, 0xaa, 0x87, 0x33, 0x82, 0xb0, 0xf2, 0x4d, 0x61, 0x29, 0x49,
            0x3d, 0x8a, 0xad, 0x60,
        ];
        let msg = b"pika-node/1 join|pkt_secret|nodeSpki";
        let (spki, sig) = test_p256_keypair_and_sign(&priv_key, &k, msg);
        assert_eq!(spki.len(), 91);
        assert!(verify_p256_spki_sha256(&spki, msg, &sig));

        // Tampered message fails
        assert!(!verify_p256_spki_sha256(&spki, b"tampered", &sig));
        // Tampered signature fails
        let mut bad_sig = sig;
        bad_sig[0] ^= 0x01;
        assert!(!verify_p256_spki_sha256(&spki, msg, &bad_sig));
    }
}
