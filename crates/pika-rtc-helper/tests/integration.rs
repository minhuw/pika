use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use pika_rtc_helper::desktop::{
	CaptureConfig, DesktopBackend, DesktopError, EncodedVideoFrame, MAX_VIDEO_BITRATE_BPS, MIN_VIDEO_BITRATE_BPS,
	StaticFrameDetector, create_desktop_backend,
};
use pika_rtc_helper::dtls::{
	DtlsPinError, generate_ephemeral_dtls_cert, normalize_sha256_fingerprint, verify_sdp_single_fingerprint,
};
use pika_rtc_helper::input::{DEFAULT_INPUT_STALL_TIMEOUT, ReleaseReason, StuckKeyTracker};
use pika_rtc_helper::ipc::{
	CHANNEL_BROWSER, CHANNEL_DESKTOP_INPUT, CHANNEL_TERM, CandidateKind, ClientRole, DesktopCapabilities,
	DesktopCapabilityStatus, DesktopControlMode, DesktopInputEvent, DesktopPolicy, HelperCommand, HelperEvent,
	IceServerConfig, SessionRole,
};
use pika_rtc_helper::limits::{
	DEFAULT_IDLE_TIMEOUT_SECS, HARD_MAX_RELAY_BITRATE_BPS, IceServerTransport, RelayRateLimiter, SessionAccounting,
	clamp_idle_timeout, clamp_relay_bitrate_bps, classify_candidate, parse_ice_servers,
};
use pika_rtc_helper::runtime::{RuntimeConfig, run_stdio_loop};
use pika_rtc_helper::session::{
	SessionInput, SessionOpenConfig, ensure_crypto_provider_installed, in_memory_transport_pair,
	spawn_session_with_transport,
};
use str0m::change::{SdpAnswer, SdpOffer};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, Input, Output, Rtc};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

const FP_A: &str = "AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99";
const FP_B: &str = "11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00";

#[derive(Default)]
struct RecordingDesktopBackend {
	injected: Arc<Mutex<Vec<DesktopInputEvent>>>,
}

impl DesktopBackend for RecordingDesktopBackend {
	fn capabilities(&self) -> DesktopCapabilities {
		DesktopCapabilities {
			supported: true,
			screen_capture_access: true,
			accessibility_access: true,
			status: DesktopCapabilityStatus::Ok,
			encoder: "test-h264".to_string(),
		}
	}

	fn start_capture(&mut self, _config: CaptureConfig) -> Result<(), DesktopError> {
		Ok(())
	}

	fn stop_capture(&mut self) {}

	fn poll_encoded_frame(&mut self, _now: Instant) -> Result<Option<EncodedVideoFrame>, DesktopError> {
		Ok(None)
	}

	fn inject_input(&mut self, event: &DesktopInputEvent) -> Result<(), DesktopError> {
		self.injected.lock().unwrap().push(event.clone());
		Ok(())
	}
}

#[test]
fn dtls_single_fingerprint_pinning_rejects_missing_mixed_and_mismatched() {
	// Valid single-fingerprint across session and multiple media sections (case-insensitive hex).
	let valid_sdp = format!(
		"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\na=fingerprint:sha-256 {}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:SHA-256 {}\r\n",
		FP_A.to_lowercase(),
		FP_A
	);
	assert_eq!(verify_sdp_single_fingerprint(&valid_sdp, FP_A).unwrap(), FP_A);

	// Missing fingerprint must be rejected.
	let missing_sdp = "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n";
	assert_eq!(
		verify_sdp_single_fingerprint(missing_sdp, FP_A),
		Err(DtlsPinError::MissingFingerprint)
	);

	// Unsupported algorithm (sha-1) must be rejected.
	let sha1_sdp = format!("v=0\r\na=fingerprint:sha-1 {}\r\n", FP_A);
	assert_eq!(
		verify_sdp_single_fingerprint(&sha1_sdp, FP_A),
		Err(DtlsPinError::UnsupportedAlgorithm("sha-1".to_string()))
	);

	// Mixed algorithms (session sha-256 + media sha-512) must be rejected.
	let mixed_sdp = format!(
		"v=0\r\na=fingerprint:sha-256 {}\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-512 {}\r\n",
		FP_A, FP_A
	);
	assert_eq!(
		verify_sdp_single_fingerprint(&mixed_sdp, FP_A),
		Err(DtlsPinError::UnsupportedAlgorithm("sha-512".to_string()))
	);

	// Multi-section mismatched sha-256 fingerprint must be rejected.
	let mismatched_sdp = format!(
		"v=0\r\na=fingerprint:sha-256 {}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 {}\r\n",
		FP_A, FP_B
	);
	assert_eq!(
		verify_sdp_single_fingerprint(&mismatched_sdp, FP_A),
		Err(DtlsPinError::FingerprintMismatch {
			expected: FP_A.to_string(),
			actual: FP_B.to_string(),
		})
	);

	// Bare 64-hex dtlsSha256 (matching packages/protocol interop) normalizes to colon-separated uppercase.
	let bare_fp_a = FP_A.replace(':', "").to_lowercase();
	assert_eq!(bare_fp_a.len(), 64);
	assert_eq!(normalize_sha256_fingerprint(&bare_fp_a).unwrap(), FP_A);
	assert_eq!(verify_sdp_single_fingerprint(&valid_sdp, &bare_fp_a).unwrap(), FP_A);

	// Malformed expected fingerprint rejected (too short / wrong hex length).
	assert!(matches!(
		normalize_sha256_fingerprint("AA:BB:CC"),
		Err(DtlsPinError::MalformedFingerprint(_))
	));
	assert!(matches!(
		normalize_sha256_fingerprint(&bare_fp_a[..63]),
		Err(DtlsPinError::MalformedFingerprint(_))
	));
}

#[test]
fn ephemeral_p256_dtls_certs_are_unique_per_session() {
	ensure_crypto_provider_installed();
	let (_c1, fp1) = generate_ephemeral_dtls_cert().expect("cert 1");
	let (_c2, fp2) = generate_ephemeral_dtls_cert().expect("cert 2");
	assert_eq!(fp1.len(), 95);
	assert_eq!(fp2.len(), 95);
	assert_ne!(fp1, fp2, "each rtcId must generate a fresh ephemeral DTLS certificate");
}

#[test]
fn str0m_in_memory_loopback_datachannel_roundtrip_term_and_browser() {
	ensure_crypto_provider_installed();
	let now = Instant::now();

	let (cert_a, fp_a) = generate_ephemeral_dtls_cert().unwrap();
	let (cert_b, fp_b) = generate_ephemeral_dtls_cert().unwrap();

	let addr_a: SocketAddr = "127.0.0.1:50001".parse().unwrap();
	let addr_b: SocketAddr = "127.0.0.1:50002".parse().unwrap();

	let mut rtc_a = Rtc::builder()
		.set_dtls_cert(cert_a)
		.set_fingerprint_verification(true)
		.build(now);
	let mut rtc_b = Rtc::builder()
		.set_dtls_cert(cert_b)
		.set_fingerprint_verification(true)
		.build(now);

	rtc_a.add_local_candidate(Candidate::host(addr_a, "udp").unwrap());
	rtc_b.add_local_candidate(Candidate::host(addr_b, "udp").unwrap());

	let mut change = rtc_a.sdp_api();
	let term_a = change.add_channel(CHANNEL_TERM.to_string());
	let browser_a = change.add_channel(CHANNEL_BROWSER.to_string());
	let (offer, pending) = change.apply().unwrap();

	let offer_sdp = offer.to_sdp_string();
	verify_sdp_single_fingerprint(&offer_sdp, &fp_a).expect("offer SDP single-fingerprint pin");
	assert!(
		verify_sdp_single_fingerprint(&offer_sdp, &fp_b).is_err(),
		"wrong peer fingerprint must fail pin check"
	);

	let answer = rtc_b
		.sdp_api()
		.accept_offer(SdpOffer::from_sdp_string(&offer_sdp).unwrap())
		.unwrap();
	let answer_sdp = answer.to_sdp_string();
	verify_sdp_single_fingerprint(&answer_sdp, &fp_b).expect("answer SDP single-fingerprint pin");

	rtc_a
		.sdp_api()
		.accept_answer(pending, SdpAnswer::from_sdp_string(&answer_sdp).unwrap())
		.unwrap();

	let mut t = now;
	let mut term_b = None;
	let mut browser_b = None;
	let mut term_a_open = false;
	let mut browser_a_open = false;
	let mut sent_from_a = false;
	let mut echoed_from_b = false;
	let mut received_on_b_term: Vec<u8> = Vec::new();
	let mut received_on_b_browser: Vec<u8> = Vec::new();
	let mut received_on_a_term: Vec<u8> = Vec::new();
	let mut p2p_bytes: u64 = 0;

	for _step in 0..400 {
		// Drain A -> collect packets for B
		let mut to_b = Vec::new();
		let next_a = loop {
			match rtc_a.poll_output().unwrap() {
				Output::Timeout(next) => break next,
				Output::Transmit(tx) => {
					p2p_bytes += tx.contents.len() as u64;
					to_b.push((tx.source, tx.destination, tx.contents.to_vec()));
				}
				Output::Event(Event::ChannelOpen(cid, label)) => {
					if label == CHANNEL_TERM && cid == term_a {
						term_a_open = true;
					}
					if label == CHANNEL_BROWSER && cid == browser_a {
						browser_a_open = true;
					}
				}
				Output::Event(Event::ChannelData(data)) => {
					if data.id == term_a {
						received_on_a_term.extend_from_slice(&data.data);
					}
				}
				Output::Event(_) => {}
			}
		};

		// Drain B -> collect packets for A
		let mut to_a = Vec::new();
		let next_b = loop {
			match rtc_b.poll_output().unwrap() {
				Output::Timeout(next) => break next,
				Output::Transmit(tx) => {
					p2p_bytes += tx.contents.len() as u64;
					to_a.push((tx.source, tx.destination, tx.contents.to_vec()));
				}
				Output::Event(Event::ChannelOpen(cid, label)) => {
					if label == CHANNEL_TERM {
						term_b = Some(cid);
					} else if label == CHANNEL_BROWSER {
						browser_b = Some(cid);
					}
				}
				Output::Event(Event::ChannelData(data)) => {
					if Some(data.id) == term_b {
						received_on_b_term.extend_from_slice(&data.data);
					} else if Some(data.id) == browser_b {
						received_on_b_browser.extend_from_slice(&data.data);
					}
				}
				Output::Event(_) => {}
			}
		};

		// Deliver packets respecting str0m's mutate -> drain invariant in next iteration.
		let delivered = !to_b.is_empty() || !to_a.is_empty();
		for (src, dst, payload) in to_b {
			rtc_b
				.handle_input(Input::Receive(
					t,
					Receive {
						proto: Protocol::Udp,
						source: src,
						destination: dst,
						contents: payload.as_slice().try_into().unwrap(),
					},
				))
				.unwrap();
		}
		for (src, dst, payload) in to_a {
			rtc_a
				.handle_input(Input::Receive(
					t,
					Receive {
						proto: Protocol::Udp,
						source: src,
						destination: dst,
						contents: payload.as_slice().try_into().unwrap(),
					},
				))
				.unwrap();
		}

		if term_a_open && browser_a_open && !sent_from_a {
			assert!(rtc_a.channel(term_a).unwrap().write(true, b"ls -la\n").unwrap());
			assert!(
				rtc_a
					.channel(browser_a)
					.unwrap()
					.write(true, &[0xFF, 0xD8, 0xFF, 0xE0, 0x42])
					.unwrap()
			);
			sent_from_a = true;
		} else if !received_on_b_term.is_empty() && !echoed_from_b {
			if let Some(cid) = term_b {
				assert!(rtc_b.channel(cid).unwrap().write(true, b"echo:ls -la\n").unwrap());
				echoed_from_b = true;
			}
		} else if !delivered {
			let next = next_a.min(next_b).min(t + Duration::from_millis(25));
			t = next.max(t + Duration::from_millis(1));
			rtc_a.handle_input(Input::Timeout(t)).unwrap();
			rtc_b.handle_input(Input::Timeout(t)).unwrap();
		}

		if received_on_a_term == b"echo:ls -la\n" && received_on_b_browser == [0xFF, 0xD8, 0xFF, 0xE0, 0x42] {
			break;
		}
	}

	assert_eq!(received_on_b_term, b"ls -la\n");
	assert_eq!(received_on_a_term, b"echo:ls -la\n");
	assert_eq!(received_on_b_browser, vec![0xFF, 0xD8, 0xFF, 0xE0, 0x42]);
	assert!(p2p_bytes > 0);
}

#[test]
fn stuck_key_tracker_releases_on_stall_revoke_lease_and_channel_close() {
	let start = Instant::now();
	let mut tracker = StuckKeyTracker::new(DEFAULT_INPUT_STALL_TIMEOUT);

	tracker.apply_event(
		&DesktopInputEvent::Keydown {
			key: "ShiftLeft".to_string(),
			code: Some(56),
			modifiers: 0,
		},
		start,
	);
	tracker.apply_event(
		&DesktopInputEvent::Mousedown {
			button: "left".to_string(),
			x: 100.0,
			y: 200.0,
		},
		start,
	);

	// Still within <= 2 s threshold: must not prematurely release.
	assert!(tracker.check_stall(start + Duration::from_millis(1999)).is_none());
	assert!(tracker.check_stall(start + Duration::from_secs(2)).is_none());

	// Strictly > 2 s stall: must release both held key and mouse button.
	let released = tracker
		.check_stall(start + Duration::from_millis(2001))
		.expect("expected input stall release after > 2 s");
	assert_eq!(released.reason, ReleaseReason::InputStall);
	assert_eq!(released.keys, vec!["ShiftLeft"]);
	assert_eq!(released.buttons, vec!["left"]);
	assert!(!tracker.has_held_inputs());

	// Revoke releases all held inputs immediately.
	tracker.apply_event(
		&DesktopInputEvent::Keydown {
			key: "MetaLeft".to_string(),
			code: None,
			modifiers: 0,
		},
		start,
	);
	let revoked = tracker
		.release_all(ReleaseReason::Revoked)
		.expect("expected revoke release");
	assert_eq!(revoked.reason, ReleaseReason::Revoked);
	assert_eq!(revoked.keys, vec!["MetaLeft"]);
	assert!(revoked.buttons.is_empty());

	// Channel close & lease release also synthesize release events.
	tracker.apply_event(
		&DesktopInputEvent::Mousedown {
			button: "right".to_string(),
			x: 10.0,
			y: 20.0,
		},
		start,
	);
	let lease = tracker
		.release_all(ReleaseReason::LeaseReleased)
		.expect("expected lease release");
	assert_eq!(lease.reason, ReleaseReason::LeaseReleased);
	assert_eq!(lease.buttons, vec!["right"]);
	let synthetic = lease.synthetic_events();
	assert_eq!(synthetic.len(), 1);
	assert!(matches!(
		&synthetic[0],
		DesktopInputEvent::Mouseup { button, .. } if button == "right"
	));
}

#[test]
fn relay_bitrate_ceiling_idle_timeout_and_ice_priority() {
	// Relay ceiling clamps strictly to <= 8 Mbps.
	assert_eq!(clamp_relay_bitrate_bps(None), HARD_MAX_RELAY_BITRATE_BPS);
	assert_eq!(clamp_relay_bitrate_bps(Some(50_000_000)), HARD_MAX_RELAY_BITRATE_BPS);
	assert_eq!(clamp_relay_bitrate_bps(Some(4_000_000)), 4_000_000);

	// Idle timeout defaults to 60 min (3600 s) and clamps above 60 min.
	assert_eq!(clamp_idle_timeout(None), Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS));
	assert_eq!(clamp_idle_timeout(Some(7200)), Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS));
	assert_eq!(clamp_idle_timeout(Some(120)), Duration::from_secs(120));

	// RelayRateLimiter enforces <= 8 Mbps ceiling while accounting distinguishes P2P vs TURN bytes.
	let now = Instant::now();
	let mut limiter = RelayRateLimiter::new(8_000_000, now);
	assert_eq!(limiter.max_bitrate_bps(), 8_000_000);
	// Burst window is 250 ms = 250_000 bytes; sending 200_000 succeeds, second 200_000 immediately fails.
	assert!(limiter.try_consume(200_000, now));
	assert!(!limiter.try_consume(200_000, now));
	// After 250 ms refill (250_000 bytes), sending 200_000 succeeds again.
	assert!(limiter.try_consume(200_000, now + Duration::from_millis(250)));

	let mut acct = SessionAccounting::new(8_000_000, Duration::from_secs(3600), now);
	acct.active_candidate = Some(CandidateKind::Tailscale);
	acct.record_bytes(1024, now);
	assert_eq!(acct.rtc_p2p_bytes, 1024);
	assert_eq!(acct.rtc_turn_bytes, 0);

	acct.active_candidate = Some(CandidateKind::Relay);
	acct.record_bytes(2048, now + Duration::from_secs(10));
	assert_eq!(acct.rtc_p2p_bytes, 1024);
	assert_eq!(acct.rtc_turn_bytes, 2048);
	assert!(!acct.is_idle_expired(now + Duration::from_secs(3609)));
	assert!(acct.is_idle_expired(now + Duration::from_secs(3610)));

	// Candidate classification & ICE server priority (STUN before TURN-TLS 5349 before TURN UDP).
	assert_eq!(
		classify_candidate(IpAddr::V4(Ipv4Addr::new(100, 100, 10, 5)), "host"),
		CandidateKind::Tailscale
	);
	assert_eq!(
		classify_candidate(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 20)), "host"),
		CandidateKind::Host
	);
	assert_eq!(
		classify_candidate(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 5)), "relay"),
		CandidateKind::Relay
	);

	let parsed = parse_ice_servers(&[IceServerConfig {
		urls: vec![
			"turn:turn.cloudflare.com:3478?transport=udp".to_string(),
			"turns:turn.cloudflare.com:5349?transport=tcp".to_string(),
			"stun:stun.cloudflare.com:3478".to_string(),
		],
		username: Some("u".to_string()),
		credential: Some("p".to_string()),
	}]);
	assert_eq!(parsed.len(), 3);
	assert!(matches!(parsed[0].transport, IceServerTransport::StunUdp { port: 3478, .. }));
	assert!(matches!(parsed[1].transport, IceServerTransport::TurnTls { port: 5349, .. }));
	assert!(matches!(parsed[2].transport, IceServerTransport::TurnUdp { port: 3478, .. }));
}

#[test]
fn desktop_capture_config_and_static_screen_1fps_throttling() {
	let cfg = CaptureConfig {
		target_bitrate_bps: 100_000,
		..CaptureConfig::default()
	};
	assert_eq!(cfg.clamped_bitrate_bps(), MIN_VIDEO_BITRATE_BPS);
	assert!(!cfg.allow_b_frames, "zero-B-frame H.264 required");

	let high_cfg = CaptureConfig {
		target_bitrate_bps: 50_000_000,
		..CaptureConfig::default()
	};
	assert_eq!(high_cfg.clamped_bitrate_bps(), MAX_VIDEO_BITRATE_BPS);

	// Static screen must drop to <= 1 fps (>= 1000 ms interval) while changed frames emit immediately.
	let t0 = Instant::now();
	let mut detector = StaticFrameDetector::default();
	let frame_a = vec![42u8; 64];
	let frame_b = vec![99u8; 64];

	assert!(detector.should_emit(&frame_a, t0));
	assert!(!detector.should_emit(&frame_a, t0 + Duration::from_millis(33)));
	assert!(!detector.should_emit(&frame_a, t0 + Duration::from_millis(999)));
	assert!(detector.should_emit(&frame_a, t0 + Duration::from_secs(1)));
	// Immediate emit on visual change.
	assert!(detector.should_emit(&frame_b, t0 + Duration::from_millis(1016)));

	// Platform capability probe never panics.
	let backend = create_desktop_backend();
	let caps = backend.capabilities();
	assert!(!caps.encoder.is_empty());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_desktop_backend_probes_tcc_sck_and_videotoolbox_h264() {
	use pika_rtc_helper::desktop::macos::{
		MacOsDesktopBackend, VideoToolboxH264Session, has_screencapturekit_runtime,
	};

	assert!(
		has_screencapturekit_runtime(),
		"ScreenCaptureKit SCShareableContent class must be present on macOS"
	);
	let backend = MacOsDesktopBackend::new();
	let caps = backend.capabilities();
	assert!(caps.supported);
	assert_eq!(caps.encoder, "videotoolbox-h264");

	// Creating a zero-B-frame VideoToolbox H.264 session (500 kbps - 12 Mbps) succeeds on host macOS;
	// inside a restricted Seatbelt sandbox, Apple's VTEncoderXPCService is unreachable (-12908).
	match VideoToolboxH264Session::new(&CaptureConfig {
		width: 640,
		height: 360,
		target_bitrate_bps: 2_000_000,
		allow_b_frames: false,
		..CaptureConfig::default()
	}) {
		Ok(session) => assert_eq!(session.bitrate_bps, 2_000_000),
		Err(DesktopError::Encoder(msg)) if msg.contains("-12908") => {}
		Err(other) => panic!("unexpected VideoToolbox error: {other}"),
	}
}

#[tokio::test]
async fn live_session_rejects_bad_dtls_pin_and_enforces_stuck_key_release_and_member_gate() {
	let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<HelperEvent>();
	let (closed_tx, _closed_rx) = mpsc::unbounded_channel::<String>();
	let injected = Arc::new(Mutex::new(Vec::<DesktopInputEvent>::new()));

	let (tx_offerer, tx_answerer) =
		in_memory_transport_pair("127.0.0.1:51001".parse().unwrap(), "127.0.0.1:51002".parse().unwrap());

	let offerer_cfg = SessionOpenConfig {
		rtc_id: "rtc-offerer".to_string(),
		role: SessionRole::Offerer,
		ice_servers: vec![],
		max_relay_bitrate_bps: Some(8_000_000),
		idle_timeout_sec: Some(60),
		desktop: DesktopPolicy::Control,
		client_role: ClientRole::Admin,
		bind_addr: SessionOpenConfig::default_bind_addr(),
		input_stall_timeout: Duration::from_millis(150),
	};
	let answerer_cfg = SessionOpenConfig {
		rtc_id: "rtc-answerer".to_string(),
		role: SessionRole::Answerer,
		ice_servers: vec![],
		max_relay_bitrate_bps: Some(8_000_000),
		idle_timeout_sec: Some(60),
		desktop: DesktopPolicy::Control,
		client_role: ClientRole::Admin,
		bind_addr: SessionOpenConfig::default_bind_addr(),
		input_stall_timeout: Duration::from_millis(150),
	};

	let answerer_backend = Box::new(RecordingDesktopBackend {
		injected: Arc::clone(&injected),
	});
	let offerer = spawn_session_with_transport(offerer_cfg, tx_offerer, ev_tx.clone(), closed_tx.clone(), None)
		.await
		.expect("spawn offerer");
	let answerer = spawn_session_with_transport(
		answerer_cfg,
		tx_answerer,
		ev_tx.clone(),
		closed_tx.clone(),
		Some(answerer_backend),
	)
	.await
	.expect("spawn answerer");

	// Verify member clientRole cannot enable interactive desktop control (forbidden).
	let (member_tx, _unused_tx) =
		in_memory_transport_pair("127.0.0.1:51003".parse().unwrap(), "127.0.0.1:51004".parse().unwrap());
	let member_session = spawn_session_with_transport(
		SessionOpenConfig {
			rtc_id: "rtc-member".to_string(),
			role: SessionRole::Answerer,
			ice_servers: vec![],
			max_relay_bitrate_bps: None,
			idle_timeout_sec: Some(60),
			desktop: DesktopPolicy::Control,
			client_role: ClientRole::Member,
			bind_addr: SessionOpenConfig::default_bind_addr(),
			input_stall_timeout: Duration::from_secs(2),
		},
		member_tx,
		ev_tx.clone(),
		closed_tx.clone(),
		None,
	)
	.await
	.expect("spawn member session");
	member_session
		.handle
		.tx
		.send(SessionInput::DesktopControl {
			mode: DesktopControlMode::Interactive,
			lease_active: true,
		})
		.unwrap();

	let mut offer_sdp = None;
	let mut offer_fp = None;
	let mut saw_member_forbidden = false;
	let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
	while offer_sdp.is_none() || !saw_member_forbidden {
		let ev = tokio::time::timeout_at(deadline, ev_rx.recv())
			.await
			.expect("offer/member timeout")
			.unwrap();
		match ev {
			HelperEvent::RtcOffer {
				rtc_id,
				sdp,
				dtls_sha256,
			} if rtc_id == "rtc-offerer" => {
				offer_sdp = Some(sdp);
				offer_fp = Some(dtls_sha256);
			}
			HelperEvent::Error { rtc_id, code, .. }
				if rtc_id.as_deref() == Some("rtc-member") && code == "forbidden" =>
			{
				saw_member_forbidden = true;
			}
			_ => {}
		}
	}
	assert!(saw_member_forbidden);
	let _ = member_session.handle.tx.send(SessionInput::Close {
		reason: "done".to_string(),
	});
	let offer_sdp = offer_sdp.unwrap();
	let offer_fp = offer_fp.unwrap();

	// 1. Send tampered dtlsSha256 first -> answerer must reject with dtls_fingerprint_mismatch.
	let wrong_fp = if offer_fp == FP_A { FP_B } else { FP_A };
	answerer
		.handle
		.tx
		.send(SessionInput::Offer {
			sdp: offer_sdp.clone(),
			dtls_sha256: wrong_fp.to_string(),
		})
		.unwrap();

	let mut saw_pin_error = false;
	while !saw_pin_error {
		let ev = tokio::time::timeout_at(deadline, ev_rx.recv())
			.await
			.expect("pin error timeout")
			.unwrap();
		if let HelperEvent::Error { rtc_id, code, .. } = ev
			&& rtc_id.as_deref() == Some("rtc-answerer")
			&& code == "dtls_fingerprint_mismatch"
		{
			saw_pin_error = true;
		}
	}
	assert!(saw_pin_error);

	// 2. Send genuine offer (using bare 64-hex dtlsSha256 interop form) AND trickle a remote TURN relay
	//    candidate alongside the direct host pair -> verify direct P2P packets stay in rtc_p2p_bytes
	//    with rtc_turn_bytes == 0, while pika-term/1 & desktop-input/1 + stuck-key release work.
	let bare_offer_fp = offer_fp.replace(':', "").to_lowercase();
	answerer
		.handle
		.tx
		.send(SessionInput::Offer {
			sdp: offer_sdp,
			dtls_sha256: bare_offer_fp,
		})
		.unwrap();
	// Trickle an unreachable remote TURN relay candidate; must NOT misclassify direct P2P traffic as TURN.
	answerer
		.handle
		.tx
		.send(SessionInput::Ice {
			candidate: "candidate:99 1 udp 16777215 203.0.113.99 5349 typ relay raddr 127.0.0.1 rport 51001".to_string(),
		})
		.unwrap();

	let mut answer_sent = false;
	let mut term_open_on_offerer = false;
	let mut input_open_on_offerer = false;
	let mut sent_payloads = false;
	let mut sent_revoke_payload = false;
	let mut saw_term_data = false;
	let mut saw_stall_release = false;
	let mut saw_revoke_release = false;

	let run_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
	while !(saw_term_data && saw_stall_release && saw_revoke_release) {
		let ev = tokio::time::timeout_at(run_deadline, ev_rx.recv())
			.await
			.expect("live loopback session timeout")
			.unwrap();
		match ev {
			HelperEvent::RtcAnswer {
				rtc_id,
				sdp,
				dtls_sha256,
			} if rtc_id == "rtc-answerer" && !answer_sent => {
				offerer
					.handle
					.tx
					.send(SessionInput::Answer { sdp, dtls_sha256 })
					.unwrap();
				answer_sent = true;
			}
			HelperEvent::ChannelOpen { rtc_id, channel } if rtc_id == "rtc-offerer" => {
				if channel == CHANNEL_TERM {
					term_open_on_offerer = true;
				}
				if channel == CHANNEL_DESKTOP_INPUT {
					input_open_on_offerer = true;
				}
				if term_open_on_offerer && input_open_on_offerer && !sent_payloads {
					// Enable interactive lease on answerer.
					answerer
						.handle
						.tx
						.send(SessionInput::DesktopControl {
							mode: DesktopControlMode::Interactive,
							lease_active: true,
						})
						.unwrap();
					// Send bytes over pika-term/1.
					offerer
						.handle
						.tx
						.send(SessionInput::ChannelSend {
							channel: CHANNEL_TERM.to_string(),
							data: b"hello-pika-term".to_vec(),
							binary: true,
						})
						.unwrap();
					// Hold ShiftLeft over desktop-input/1 without sending keyup -> must auto-release on stall.
					let keydown = serde_json::to_vec(&DesktopInputEvent::Keydown {
						key: "ShiftLeft".to_string(),
						code: Some(56),
						modifiers: 0,
					})
					.unwrap();
					offerer
						.handle
						.tx
						.send(SessionInput::ChannelSend {
							channel: CHANNEL_DESKTOP_INPUT.to_string(),
							data: keydown,
							binary: false,
						})
						.unwrap();
					sent_payloads = true;
				}
			}
			HelperEvent::ChannelData {
				rtc_id,
				channel,
				data_base64,
				..
			} if rtc_id == "rtc-answerer" && channel == CHANNEL_TERM => {
				let bytes = BASE64.decode(data_base64.as_bytes()).unwrap();
				assert_eq!(bytes, b"hello-pika-term");
				saw_term_data = true;
			}
			HelperEvent::DesktopKeysReleased {
				rtc_id,
				reason,
				keys,
				buttons,
			} if rtc_id == "rtc-answerer" => {
				if reason == "input_stall" && !saw_stall_release {
					assert_eq!(keys, vec!["ShiftLeft"]);
					saw_stall_release = true;
					// Now test immediate revoke release while holding MetaLeft + left mouse button.
					if !sent_revoke_payload {
						let keydown = serde_json::to_vec(&DesktopInputEvent::Keydown {
							key: "MetaLeft".to_string(),
							code: Some(55),
							modifiers: 0,
						})
						.unwrap();
						let mousedown = serde_json::to_vec(&DesktopInputEvent::Mousedown {
							button: "left".to_string(),
							x: 50.0,
							y: 60.0,
						})
						.unwrap();
						offerer
							.handle
							.tx
							.send(SessionInput::ChannelSend {
								channel: CHANNEL_DESKTOP_INPUT.to_string(),
								data: keydown,
								binary: false,
							})
							.unwrap();
						offerer
							.handle
							.tx
							.send(SessionInput::ChannelSend {
								channel: CHANNEL_DESKTOP_INPUT.to_string(),
								data: mousedown,
								binary: false,
							})
							.unwrap();
						let answerer_tx = answerer.handle.tx.clone();
						tokio::spawn(async move {
							tokio::time::sleep(Duration::from_millis(40)).await;
							let _ = answerer_tx.send(SessionInput::Suspend {
								reason: "revoked".to_string(),
							});
						});
						sent_revoke_payload = true;
					}
				} else if reason == "revoked" {
					assert_eq!(keys, vec!["MetaLeft"]);
					assert_eq!(buttons, vec!["left"]);
					saw_revoke_release = true;
				}
			}
			_ => {}
		}
	}

	assert!(saw_term_data);
	assert!(saw_stall_release);
	assert!(saw_revoke_release);

	// Verify mixed host + relay trickle kept direct traffic classified as Host (P2P), with 0 TURN bytes.
	answerer.handle.tx.send(SessionInput::StatsQuery).unwrap();
	let mut verified_p2p_stats = false;
	let stats_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
	while !verified_p2p_stats {
		let ev = tokio::time::timeout_at(stats_deadline, ev_rx.recv())
			.await
			.expect("stats query timeout")
			.unwrap();
		if let HelperEvent::RtcState {
			rtc_id,
			candidate_type,
			rtc_p2p_bytes,
			rtc_turn_bytes,
			..
		} = ev
			&& rtc_id == "rtc-answerer"
		{
			assert_eq!(candidate_type, Some(CandidateKind::Host));
			assert!(rtc_p2p_bytes > 0, "expected direct P2P bytes > 0");
			assert_eq!(rtc_turn_bytes, 0, "trickled relay candidate must not count direct P2P traffic as TURN");
			verified_p2p_stats = true;
		}
	}
	assert!(verified_p2p_stats);

	let events = injected.lock().unwrap().clone();
	assert!(
		events
			.iter()
			.any(|e| matches!(e, DesktopInputEvent::Keyup { key, .. } if key == "ShiftLeft")),
		"synthetic keyup must be injected into DesktopBackend on stall"
	);
	assert!(
		events
			.iter()
			.any(|e| matches!(e, DesktopInputEvent::Keyup { key, .. } if key == "MetaLeft")),
		"synthetic keyup must be injected into DesktopBackend on revoke"
	);
	assert!(
		events
			.iter()
			.any(|e| matches!(e, DesktopInputEvent::Mouseup { button, .. } if button == "left")),
		"synthetic mouseup must be injected into DesktopBackend on revoke"
	);

	let _ = offerer.handle.tx.send(SessionInput::Close {
		reason: "test_done".to_string(),
	});
	let _ = answerer.handle.tx.send(SessionInput::Close {
		reason: "test_done".to_string(),
	});
}

#[tokio::test]
async fn zero_active_sessions_triggers_clean_exit_within_5s() {
	let (mut client_write, helper_read) = tokio::io::duplex(64 * 1024);
	let (helper_write, client_read) = tokio::io::duplex(64 * 1024);

	let handle = tokio::spawn(async move {
		run_stdio_loop(BufReader::new(helper_read), helper_write, RuntimeConfig::new(200)).await
	});

	let mut lines = BufReader::new(client_read).lines();

	// Expect helper.ready first.
	let ready_line = lines.next_line().await.unwrap().unwrap();
	let ready: HelperEvent = serde_json::from_str(&ready_line).unwrap();
	assert!(matches!(ready, HelperEvent::HelperReady { .. }));

	// Open a session.
	let open_cmd = HelperCommand::SessionOpen {
		rtc_id: "rtc-exit-test".to_string(),
		role: SessionRole::Answerer,
		ice_servers: vec![],
		max_relay_bitrate_bps: None,
		idle_timeout_sec: None,
		desktop: DesktopPolicy::Off,
		client_role: ClientRole::Member,
	};
	let mut payload = serde_json::to_string(&open_cmd).unwrap();
	payload.push('\n');
	client_write.write_all(payload.as_bytes()).await.unwrap();
	client_write.flush().await.unwrap();

	// Wait for session.opened.
	let mut opened = false;
	while !opened {
		let line = lines.next_line().await.unwrap().unwrap();
		let ev: HelperEvent = serde_json::from_str(&line).unwrap();
		if matches!(ev, HelperEvent::SessionOpened { rtc_id, .. } if rtc_id == "rtc-exit-test") {
			opened = true;
		}
	}

	// Close the only session -> helper must exit automatically within <= 5 s (configured 200 ms) WITHOUT closing stdin!
	let close_cmd = HelperCommand::SessionClose {
		rtc_id: "rtc-exit-test".to_string(),
		reason: Some("client_done".to_string()),
	};
	let mut close_payload = serde_json::to_string(&close_cmd).unwrap();
	close_payload.push('\n');
	let closed_at = Instant::now();
	client_write.write_all(close_payload.as_bytes()).await.unwrap();
	client_write.flush().await.unwrap();

	let mut saw_exiting = false;
	while let Ok(Some(line)) = tokio::time::timeout(Duration::from_secs(3), lines.next_line()).await.unwrap() {
		let ev: HelperEvent = serde_json::from_str(&line).unwrap();
		if let HelperEvent::HelperExiting { reason } = ev {
			assert_eq!(reason, "zero_active_sessions");
			saw_exiting = true;
			break;
		}
	}

	let elapsed = closed_at.elapsed();
	assert!(saw_exiting, "expected helper.exiting event on 0 active sessions");
	assert!(
		elapsed <= Duration::from_secs(5),
		"0-session auto-exit took {:?} (> 5 s)",
		elapsed
	);

	let exit_reason = tokio::time::timeout(Duration::from_secs(2), handle)
		.await
		.unwrap()
		.unwrap()
		.unwrap();
	assert_eq!(exit_reason, "zero_active_sessions");
}
