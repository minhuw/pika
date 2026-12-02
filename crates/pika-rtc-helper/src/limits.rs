use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::{Duration, Instant};

use crate::ipc::{CandidateKind, IceServerConfig};

/// RFC-005 §3.2 default per-session TURN relay bitrate ceiling (`<= 8 Mbps`).
pub const DEFAULT_MAX_RELAY_BITRATE_BPS: u64 = 8_000_000;

/// RFC-005 §3.2 hard upper bound on per-session TURN relay bitrate (`8 Mbps`).
pub const HARD_MAX_RELAY_BITRATE_BPS: u64 = 8_000_000;

/// RFC-005 §3.2 default idle auto-close timeout (`60 min`).
pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 3_600;

/// RFC-005 §3.3 / §4 maximum exit delay when active sessions reach `0` (`<= 5 s`).
pub const MAX_ZERO_SESSION_EXIT_MS: u64 = 5_000;
pub const DEFAULT_ZERO_SESSION_EXIT_MS: u64 = 3_000;

/// Clamp caller-provided relay bitrate ceiling to `<= 8 Mbps`.
pub fn clamp_relay_bitrate_bps(requested: Option<u64>) -> u64 {
	match requested {
		Some(bps) if bps > 0 => bps.min(HARD_MAX_RELAY_BITRATE_BPS),
		_ => DEFAULT_MAX_RELAY_BITRATE_BPS,
	}
}

/// Clamp caller-provided idle auto-close timeout (default `60 min`).
pub fn clamp_idle_timeout(requested_sec: Option<u64>) -> Duration {
	match requested_sec {
		Some(sec) if sec > 0 => Duration::from_secs(sec.min(DEFAULT_IDLE_TIMEOUT_SECS)),
		_ => Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS),
	}
}

/// Classify whether an IP address belongs to Tailscale/WireGuard CGNAT (`100.64.0.0/10`)
/// or Tailscale IPv6 ULA (`fd7a:115c:a1e0::/48`).
pub fn is_tailscale_ip(ip: IpAddr) -> bool {
	match ip {
		IpAddr::V4(v4) => is_tailscale_v4(v4),
		IpAddr::V6(v6) => is_tailscale_v6(v6),
	}
}

fn is_tailscale_v4(ip: Ipv4Addr) -> bool {
	let [a, b, _, _] = ip.octets();
	a == 100 && (64..=127).contains(&b)
}

fn is_tailscale_v6(ip: Ipv6Addr) -> bool {
	let seg = ip.segments();
	seg[0] == 0xfd7a && seg[1] == 0x115c && seg[2] == 0xa1e0
}

pub fn classify_candidate(ip: IpAddr, candidate_type: &str) -> CandidateKind {
	match candidate_type {
		"relay" => CandidateKind::Relay,
		"srflx" | "prflx" => CandidateKind::Srflx,
		_ => {
			if is_tailscale_ip(ip) {
				CandidateKind::Tailscale
			} else {
				CandidateKind::Host
			}
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IceServerTransport {
	StunUdp { host: String, port: u16 },
	TurnUdp { host: String, port: u16 },
	TurnTcp { host: String, port: u16 },
	TurnTls { host: String, port: u16 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedIceServer {
	pub transport: IceServerTransport,
	pub priority_rank: u8,
	pub has_credentials: bool,
}

/// Parse configured STUN/TURN URLs (including TURN-TLS `5349`) and order them
/// with STUN ahead of TURN-TLS/TURN relay fallback per RFC-005 §3.2.
pub fn parse_ice_servers(configs: &[IceServerConfig]) -> Vec<ParsedIceServer> {
	let mut out = Vec::new();
	for cfg in configs {
		let has_credentials = cfg.username.as_deref().is_some_and(|s| !s.is_empty())
			&& cfg.credential.as_deref().is_some_and(|s| !s.is_empty());
		for raw_url in &cfg.urls {
			if let Some(parsed) = parse_single_ice_url(raw_url, has_credentials) {
				out.push(parsed);
			}
		}
	}
	out.sort_by_key(|s| s.priority_rank);
	out
}

fn parse_single_ice_url(raw: &str, has_credentials: bool) -> Option<ParsedIceServer> {
	let trimmed = raw.trim();
	let (scheme, rest) = trimmed.split_once(':')?;
	let (host_port, query) = match rest.split_once('?') {
		Some((hp, q)) => (hp, Some(q)),
		None => (rest, None),
	};
	let host_port = host_port.trim_start_matches("//");
	let (host, port_opt) = if let Some(bracketed) = host_port.strip_prefix('[') {
		let (h, after) = bracketed.split_once(']')?;
		let p = after.strip_prefix(':').and_then(|s| s.parse::<u16>().ok());
		(h.to_string(), p)
	} else if let Some((h, p)) = host_port.rsplit_once(':') {
		(h.to_string(), p.parse::<u16>().ok())
	} else {
		(host_port.to_string(), None)
	};
	if host.is_empty() {
		return None;
	}

	let wants_tcp = query
		.map(|q| q.split('&').any(|kv| kv.eq_ignore_ascii_case("transport=tcp")))
		.unwrap_or(false);

	match scheme.to_ascii_lowercase().as_str() {
		"stun" => Some(ParsedIceServer {
			transport: IceServerTransport::StunUdp {
				host,
				port: port_opt.unwrap_or(3478),
			},
			priority_rank: 1,
			has_credentials,
		}),
		"turns" => Some(ParsedIceServer {
			transport: IceServerTransport::TurnTls {
				host,
				port: port_opt.unwrap_or(5349),
			},
			priority_rank: 2,
			has_credentials,
		}),
		"turn" => {
			let port = port_opt.unwrap_or(3478);
			let transport = if wants_tcp {
				IceServerTransport::TurnTcp { host, port }
			} else {
				IceServerTransport::TurnUdp { host, port }
			};
			Some(ParsedIceServer {
				transport,
				priority_rank: 3,
				has_credentials,
			})
		}
		_ => None,
	}
}

/// Token-bucket byte rate limiter enforcing the per-session TURN relay bitrate ceiling (`<= 8 Mbps`).
#[derive(Debug, Clone)]
pub struct RelayRateLimiter {
	max_bytes_per_sec: f64,
	burst_bytes: f64,
	tokens: f64,
	last_refill: Instant,
}

impl RelayRateLimiter {
	pub fn new(max_bitrate_bps: u64, now: Instant) -> Self {
		let clamped = clamp_relay_bitrate_bps(Some(max_bitrate_bps));
		let max_bytes_per_sec = (clamped as f64) / 8.0;
		// Allow a 250 ms burst window while strictly capping sustained throughput at <= max_bitrate_bps.
		let burst_bytes = (max_bytes_per_sec * 0.25).max(16_384.0);
		Self {
			max_bytes_per_sec,
			burst_bytes,
			tokens: burst_bytes,
			last_refill: now,
		}
	}

	pub fn max_bitrate_bps(&self) -> u64 {
		(self.max_bytes_per_sec * 8.0) as u64
	}

	/// Try to consume `bytes` from the relay budget. Returns `true` if allowed,
	/// `false` if sending would exceed the relay bitrate ceiling.
	pub fn try_consume(&mut self, bytes: usize, now: Instant) -> bool {
		let elapsed = now.saturating_duration_since(self.last_refill).as_secs_f64();
		if elapsed > 0.0 {
			self.tokens = (self.tokens + elapsed * self.max_bytes_per_sec).min(self.burst_bytes);
			self.last_refill = now;
		}
		let needed = bytes as f64;
		if self.tokens >= needed {
			self.tokens -= needed;
			true
		} else {
			false
		}
	}
}

/// Per-session transport byte counters (`rtc_p2p_bytes` vs `rtc_turn_bytes`) and idle tracking.
#[derive(Debug, Clone)]
pub struct SessionAccounting {
	pub rtc_p2p_bytes: u64,
	pub rtc_turn_bytes: u64,
	pub active_candidate: Option<CandidateKind>,
	pub last_activity: Instant,
	pub idle_timeout: Duration,
	relay_limiter: RelayRateLimiter,
}

impl SessionAccounting {
	pub fn new(max_relay_bitrate_bps: u64, idle_timeout: Duration, now: Instant) -> Self {
		Self {
			rtc_p2p_bytes: 0,
			rtc_turn_bytes: 0,
			active_candidate: None,
			last_activity: now,
			idle_timeout,
			relay_limiter: RelayRateLimiter::new(max_relay_bitrate_bps, now),
		}
	}

	pub fn is_relayed(&self) -> bool {
		self.active_candidate == Some(CandidateKind::Relay)
	}

	pub fn allow_outbound(&mut self, bytes: usize, now: Instant) -> bool {
		let kind = self.active_candidate.unwrap_or(CandidateKind::Host);
		self.allow_outbound_for_kind(kind, bytes, now)
	}

	pub fn allow_outbound_for_kind(&mut self, kind: CandidateKind, bytes: usize, now: Instant) -> bool {
		if kind == CandidateKind::Relay {
			self.relay_limiter.try_consume(bytes, now)
		} else {
			true
		}
	}

	pub fn record_bytes(&mut self, bytes: u64, now: Instant) {
		let kind = self.active_candidate.unwrap_or(CandidateKind::Host);
		self.record_bytes_for_kind(kind, bytes, now);
	}

	pub fn record_bytes_for_kind(&mut self, kind: CandidateKind, bytes: u64, now: Instant) {
		self.last_activity = now;
		if kind == CandidateKind::Relay {
			self.rtc_turn_bytes = self.rtc_turn_bytes.saturating_add(bytes);
		} else {
			self.rtc_p2p_bytes = self.rtc_p2p_bytes.saturating_add(bytes);
		}
	}

	pub fn touch(&mut self, now: Instant) {
		self.last_activity = now;
	}

	pub fn is_idle_expired(&self, now: Instant) -> bool {
		now.saturating_duration_since(self.last_activity) >= self.idle_timeout
	}

	pub fn max_relay_bitrate_bps(&self) -> u64 {
		self.relay_limiter.max_bitrate_bps()
	}
}
