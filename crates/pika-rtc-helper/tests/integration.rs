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

fn deliver_packets(rtc: &mut Rtc, t: Instant, packets: Vec<(SocketAddr, SocketAddr, Vec<u8>)>) {
	for (source, destination, payload) in packets {
		rtc.handle_input(Input::Receive(
			t,
			Receive {
				proto: Protocol::Udp,
				source,
				destination,
				contents: payload.as_slice().try_into().unwrap(),
			},
		))
		.unwrap();
	}
}

fn test_session_cfg(
	rtc_id: &str,
	role: SessionRole,
	client_role: ClientRole,
	max_relay_bitrate_bps: Option<u64>,
	input_stall_timeout: Duration,
) -> SessionOpenConfig {
	SessionOpenConfig {
		rtc_id: rtc_id.to_string(),
		role,
		ice_servers: vec![],
		max_relay_bitrate_bps,
		idle_timeout_sec: Some(60),
		desktop: DesktopPolicy::Control,
		client_role,
		bind_addr: SessionOpenConfig::default_bind_addr(),
		input_stall_timeout,
	}
}

fn send_desktop_input(tx: &mpsc::UnboundedSender<SessionInput>, ev: &DesktopInputEvent) {
	tx.send(SessionInput::ChannelSend {
		channel: CHANNEL_DESKTOP_INPUT.to_string(),
		data: serde_json::to_vec(ev).unwrap(),
		binary: false,
	})
	.unwrap();
}

async fn write_helper_cmd(w: &mut tokio::io::DuplexStream, cmd: &HelperCommand) {
	let mut payload = serde_json::to_string(cmd).unwrap();
	payload.push('\n');
	w.write_all(payload.as_bytes()).await.unwrap();
	w.flush().await.unwrap();
}

#[test]
fn dtls_single_fingerprint_pinning_rejects_missing_mixed_and_mismatched() {
	let valid_sdp = format!(
		"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\na=fingerprint:sha-256 {}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:SHA-256 {}\r\n",
		FP_A.to_lowercase(),
		FP_A
	);
	assert_eq!(verify_sdp_single_fingerprint(&valid_sdp, FP_A).unwrap(), FP_A);

	for (sdp, expected_err) in [
		(
			"v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n".to_string(),
			DtlsPinError::MissingFingerprint,
		),
		(
			format!("v=0\r\na=fingerprint:sha-1 {FP_A}\r\n"),
			DtlsPinError::UnsupportedAlgorithm("sha-1".to_string()),
		),
		(
			format!("v=0\r\na=fingerprint:sha-256 {FP_A}\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-512 {FP_A}\r\n"),
			DtlsPinError::UnsupportedAlgorithm("sha-512".to_string()),
		),
		(
			format!("v=0\r\na=fingerprint:sha-256 {FP_A}\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 {FP_B}\r\n"),
			DtlsPinError::FingerprintMismatch { expected: FP_A.to_string(), actual: FP_B.to_string() },
		),
	] {
		assert_eq!(verify_sdp_single_fingerprint(&sdp, FP_A), Err(expected_err));
	}

	// Bare 64-hex dtlsSha256 normalizes to colon-separated uppercase; malformed rejected.
	let bare_fp_a = FP_A.replace(':', "").to_lowercase();
	assert_eq!(bare_fp_a.len(), 64);
	assert_eq!(normalize_sha256_fingerprint(&bare_fp_a).unwrap(), FP_A);
	assert_eq!(verify_sdp_single_fingerprint(&valid_sdp, &bare_fp_a).unwrap(), FP_A);
	for bad in ["AA:BB:CC", &bare_fp_a[..63]] {
		assert!(matches!(normalize_sha256_fingerprint(bad), Err(DtlsPinError::MalformedFingerprint(_))));
	}
}

#[test]
fn ephemeral_p256_dtls_certs_are_unique_per_session() {
	ensure_crypto_provider_installed();
	let (_c1, fp1) = generate_ephemeral_dtls_cert().expect("cert 1");
	let (_c2, fp2) = generate_ephemeral_dtls_cert().expect("cert 2");
	assert_eq!((fp1.len(), fp2.len()), (95, 95));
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

	let mut rtc_a = Rtc::builder().set_dtls_cert(cert_a).set_fingerprint_verification(true).build(now);
	let mut rtc_b = Rtc::builder().set_dtls_cert(cert_b).set_fingerprint_verification(true).build(now);
	rtc_a.add_local_candidate(Candidate::host(addr_a, "udp").unwrap());
	rtc_b.add_local_candidate(Candidate::host(addr_b, "udp").unwrap());

	let mut change = rtc_a.sdp_api();
	let term_a = change.add_channel(CHANNEL_TERM.to_string());
	let browser_a = change.add_channel(CHANNEL_BROWSER.to_string());
	let (offer, pending) = change.apply().unwrap();

	let offer_sdp = offer.to_sdp_string();
	verify_sdp_single_fingerprint(&offer_sdp, &fp_a).expect("offer SDP single-fingerprint pin");
	assert!(verify_sdp_single_fingerprint(&offer_sdp, &fp_b).is_err(), "wrong peer fingerprint must fail pin check");

	let answer_sdp = rtc_b
		.sdp_api()
		.accept_offer(SdpOffer::from_sdp_string(&offer_sdp).unwrap())
		.unwrap()
		.to_sdp_string();
	verify_sdp_single_fingerprint(&answer_sdp, &fp_b).expect("answer SDP single-fingerprint pin");
	rtc_a.sdp_api().accept_answer(pending, SdpAnswer::from_sdp_string(&answer_sdp).unwrap()).unwrap();

	let mut t = now;
	let (mut term_b, mut browser_b) = (None, None);
	let (mut term_a_open, mut browser_a_open, mut sent_from_a, mut echoed_from_b) = (false, false, false, false);
	let (mut received_on_b_term, mut received_on_b_browser, mut received_on_a_term) = (Vec::new(), Vec::new(), Vec::new());
	let mut p2p_bytes = 0u64;

	for _step in 0..400 {
		let mut to_b = Vec::new();
		let next_a = loop {
			match rtc_a.poll_output().unwrap() {
				Output::Timeout(next) => break next,
				Output::Transmit(tx) => {
					p2p_bytes += tx.contents.len() as u64;
					to_b.push((tx.source, tx.destination, tx.contents.to_vec()));
				}
				Output::Event(Event::ChannelOpen(cid, label)) => {
					if label == CHANNEL_TERM && cid == term_a { term_a_open = true; }
					if label == CHANNEL_BROWSER && cid == browser_a { browser_a_open = true; }
				}
				Output::Event(Event::ChannelData(data)) if data.id == term_a => {
					received_on_a_term.extend_from_slice(&data.data);
				}
				Output::Event(_) => {}
			}
		};

		let mut to_a = Vec::new();
		let next_b = loop {
			match rtc_b.poll_output().unwrap() {
				Output::Timeout(next) => break next,
				Output::Transmit(tx) => {
					p2p_bytes += tx.contents.len() as u64;
					to_a.push((tx.source, tx.destination, tx.contents.to_vec()));
				}
				Output::Event(Event::ChannelOpen(cid, label)) => {
					if label == CHANNEL_TERM { term_b = Some(cid); } else if label == CHANNEL_BROWSER { browser_b = Some(cid); }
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

		let delivered = !to_b.is_empty() || !to_a.is_empty();
		deliver_packets(&mut rtc_b, t, to_b);
		deliver_packets(&mut rtc_a, t, to_a);

		if term_a_open && browser_a_open && !sent_from_a {
			assert!(rtc_a.channel(term_a).unwrap().write(true, b"ls -la\n").unwrap());
			assert!(rtc_a.channel(browser_a).unwrap().write(true, &[0xFF, 0xD8, 0xFF, 0xE0, 0x42]).unwrap());
			sent_from_a = true;
		} else if !received_on_b_term.is_empty() && !echoed_from_b {
			if let Some(cid) = term_b {
				assert!(rtc_b.channel(cid).unwrap().write(true, b"echo:ls -la\n").unwrap());
				echoed_from_b = true;
			}
		} else if !delivered {
			t = next_a.min(next_b).min(t + Duration::from_millis(25)).max(t + Duration::from_millis(1));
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

	tracker.apply_event(&DesktopInputEvent::Keydown { key: "ShiftLeft".to_string(), code: Some(56), modifiers: 0 }, start);
	tracker.apply_event(&DesktopInputEvent::Mousedown { button: "left".to_string(), x: 100.0, y: 200.0 }, start);

	assert!(tracker.check_stall(start + Duration::from_millis(1999)).is_none());
	assert!(tracker.check_stall(start + Duration::from_secs(2)).is_none());

	let released = tracker.check_stall(start + Duration::from_millis(2001)).expect("expected input stall release after > 2 s");
	assert_eq!((released.reason, released.keys, released.buttons), (ReleaseReason::InputStall, vec!["ShiftLeft".to_string()], vec!["left".to_string()]));
	assert!(!tracker.has_held_inputs());

	tracker.apply_event(&DesktopInputEvent::Keydown { key: "MetaLeft".to_string(), code: None, modifiers: 0 }, start);
	let revoked = tracker.release_all(ReleaseReason::Revoked).expect("expected revoke release");
	assert_eq!((revoked.reason, revoked.keys), (ReleaseReason::Revoked, vec!["MetaLeft".to_string()]));
	assert!(revoked.buttons.is_empty());

	tracker.apply_event(&DesktopInputEvent::Mousedown { button: "right".to_string(), x: 10.0, y: 20.0 }, start);
	let lease = tracker.release_all(ReleaseReason::LeaseReleased).expect("expected lease release");
	assert_eq!((lease.reason, lease.buttons.as_slice()), (ReleaseReason::LeaseReleased, ["right".to_string()].as_slice()));
	let synthetic = lease.synthetic_events();
	assert_eq!(synthetic.len(), 1);
	assert!(matches!(&synthetic[0], DesktopInputEvent::Mouseup { button, .. } if button == "right"));
}

#[test]
fn relay_bitrate_ceiling_idle_timeout_and_ice_priority() {
	assert_eq!(clamp_relay_bitrate_bps(None), HARD_MAX_RELAY_BITRATE_BPS);
	assert_eq!(clamp_relay_bitrate_bps(Some(50_000_000)), HARD_MAX_RELAY_BITRATE_BPS);
	assert_eq!(clamp_relay_bitrate_bps(Some(4_000_000)), 4_000_000);

	assert_eq!(clamp_idle_timeout(None), Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS));
	assert_eq!(clamp_idle_timeout(Some(7200)), Duration::from_secs(DEFAULT_IDLE_TIMEOUT_SECS));
	assert_eq!(clamp_idle_timeout(Some(120)), Duration::from_secs(120));

	let now = Instant::now();
	let mut limiter = RelayRateLimiter::new(8_000_000, now);
	assert_eq!(limiter.max_bitrate_bps(), 8_000_000);
	assert!(limiter.try_consume(200_000, now));
	assert!(!limiter.try_consume(200_000, now));
	assert!(limiter.try_consume(200_000, now + Duration::from_millis(250)));

	let mut acct = SessionAccounting::new(8_000_000, Duration::from_secs(3600), now);
	acct.active_candidate = Some(CandidateKind::Tailscale);
	acct.record_bytes(1024, now);
	assert_eq!((acct.rtc_p2p_bytes, acct.rtc_turn_bytes), (1024, 0));

	acct.active_candidate = Some(CandidateKind::Relay);
	acct.record_bytes(2048, now + Duration::from_secs(10));
	assert_eq!((acct.rtc_p2p_bytes, acct.rtc_turn_bytes), (1024, 2048));
	assert!(!acct.is_idle_expired(now + Duration::from_secs(3609)));
	assert!(acct.is_idle_expired(now + Duration::from_secs(3610)));

	for (ip, typ, expected) in [
		(Ipv4Addr::new(100, 100, 10, 5), "host", CandidateKind::Tailscale),
		(Ipv4Addr::new(192, 168, 1, 20), "host", CandidateKind::Host),
		(Ipv4Addr::new(203, 0, 113, 5), "relay", CandidateKind::Relay),
	] {
		assert_eq!(classify_candidate(IpAddr::V4(ip), typ), expected);
	}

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
	let cfg = CaptureConfig { target_bitrate_bps: 100_000, ..CaptureConfig::default() };
	assert_eq!(cfg.clamped_bitrate_bps(), MIN_VIDEO_BITRATE_BPS);
	assert!(!cfg.allow_b_frames, "zero-B-frame H.264 required");
	let high_cfg = CaptureConfig { target_bitrate_bps: 50_000_000, ..CaptureConfig::default() };
	assert_eq!(high_cfg.clamped_bitrate_bps(), MAX_VIDEO_BITRATE_BPS);

	let t0 = Instant::now();
	let mut detector = StaticFrameDetector::default();
	let (frame_a, frame_b) = (vec![42u8; 64], vec![99u8; 64]);
	assert!(detector.should_emit(&frame_a, t0));
	assert!(!detector.should_emit(&frame_a, t0 + Duration::from_millis(33)));
	assert!(!detector.should_emit(&frame_a, t0 + Duration::from_millis(999)));
	assert!(detector.should_emit(&frame_a, t0 + Duration::from_secs(1)));
	assert!(detector.should_emit(&frame_b, t0 + Duration::from_millis(1016)));

	assert!(!create_desktop_backend().capabilities().encoder.is_empty());
}

#[cfg(target_os = "macos")]
#[test]
fn macos_desktop_backend_probes_tcc_sck_and_videotoolbox_h264() {
	use pika_rtc_helper::desktop::macos::{
		MacOsDesktopBackend, VideoToolboxH264Session, has_screencapturekit_runtime,
	};

	assert!(has_screencapturekit_runtime(), "ScreenCaptureKit SCShareableContent class must be present on macOS");
	let caps = MacOsDesktopBackend::new().capabilities();
	assert!(caps.supported);
	assert_eq!(caps.encoder, "videotoolbox-h264");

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
	let stall = Duration::from_millis(150);
	let offerer = spawn_session_with_transport(
		test_session_cfg("rtc-offerer", SessionRole::Offerer, ClientRole::Admin, Some(8_000_000), stall),
		tx_offerer, ev_tx.clone(), closed_tx.clone(), None,
	)
	.await
	.expect("spawn offerer");
	let answerer = spawn_session_with_transport(
		test_session_cfg("rtc-answerer", SessionRole::Answerer, ClientRole::Admin, Some(8_000_000), stall),
		tx_answerer, ev_tx.clone(), closed_tx.clone(),
		Some(Box::new(RecordingDesktopBackend { injected: Arc::clone(&injected) })),
	)
	.await
	.expect("spawn answerer");

	// Verify member clientRole cannot enable interactive desktop control (forbidden).
	let (member_tx, _unused_tx) =
		in_memory_transport_pair("127.0.0.1:51003".parse().unwrap(), "127.0.0.1:51004".parse().unwrap());
	let member_session = spawn_session_with_transport(
		test_session_cfg("rtc-member", SessionRole::Answerer, ClientRole::Member, None, Duration::from_secs(2)),
		member_tx, ev_tx.clone(), closed_tx.clone(), None,
	)
	.await
	.expect("spawn member session");
	member_session
		.handle
		.tx
		.send(SessionInput::DesktopControl { mode: DesktopControlMode::Interactive, lease_active: true })
		.unwrap();

	let (mut offer_sdp, mut offer_fp, mut saw_member_forbidden) = (None, None, false);
	let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
	while offer_sdp.is_none() || !saw_member_forbidden {
		match tokio::time::timeout_at(deadline, ev_rx.recv()).await.expect("offer/member timeout").unwrap() {
			HelperEvent::RtcOffer { rtc_id, sdp, dtls_sha256 } if rtc_id == "rtc-offerer" => {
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
	let _ = member_session.handle.tx.send(SessionInput::Close { reason: "done".to_string() });
	let (offer_sdp, offer_fp) = (offer_sdp.unwrap(), offer_fp.unwrap());

	// 1. Tampered dtlsSha256 rejected with dtls_fingerprint_mismatch.
	let wrong_fp = if offer_fp == FP_A { FP_B } else { FP_A };
	answerer.handle.tx.send(SessionInput::Offer { sdp: offer_sdp.clone(), dtls_sha256: wrong_fp.to_string() }).unwrap();
	let mut saw_pin_error = false;
	while !saw_pin_error {
		let ev = tokio::time::timeout_at(deadline, ev_rx.recv()).await.expect("pin error timeout").unwrap();
		if let HelperEvent::Error { rtc_id, code, .. } = ev
			&& rtc_id.as_deref() == Some("rtc-answerer")
			&& code == "dtls_fingerprint_mismatch"
		{
			saw_pin_error = true;
		}
	}
	assert!(saw_pin_error);

	// 2. Genuine offer (bare 64-hex) + unreachable remote TURN candidate trickle -> P2P bytes > 0, TURN == 0.
	answerer.handle.tx.send(SessionInput::Offer { sdp: offer_sdp, dtls_sha256: offer_fp.replace(':', "").to_lowercase() }).unwrap();
	answerer.handle.tx.send(SessionInput::Ice {
		candidate: "candidate:99 1 udp 16777215 203.0.113.99 5349 typ relay raddr 127.0.0.1 rport 51001".to_string(),
	})
	.unwrap();

	let (mut answer_sent, mut term_open_on_offerer, mut input_open_on_offerer) = (false, false, false);
	let (mut sent_payloads, mut sent_revoke_payload) = (false, false);
	let (mut saw_term_data, mut saw_stall_release, mut saw_revoke_release) = (false, false, false);

	let run_deadline = tokio::time::Instant::now() + Duration::from_secs(10);
	while !(saw_term_data && saw_stall_release && saw_revoke_release) {
		match tokio::time::timeout_at(run_deadline, ev_rx.recv()).await.expect("live loopback session timeout").unwrap() {
			HelperEvent::RtcAnswer { rtc_id, sdp, dtls_sha256 } if rtc_id == "rtc-answerer" && !answer_sent => {
				offerer.handle.tx.send(SessionInput::Answer { sdp, dtls_sha256 }).unwrap();
				answer_sent = true;
			}
			HelperEvent::ChannelOpen { rtc_id, channel } if rtc_id == "rtc-offerer" => {
				if channel == CHANNEL_TERM { term_open_on_offerer = true; }
				if channel == CHANNEL_DESKTOP_INPUT { input_open_on_offerer = true; }
				if term_open_on_offerer && input_open_on_offerer && !sent_payloads {
					answerer.handle.tx.send(SessionInput::DesktopControl { mode: DesktopControlMode::Interactive, lease_active: true }).unwrap();
					offerer.handle.tx.send(SessionInput::ChannelSend {
						channel: CHANNEL_TERM.to_string(),
						data: b"hello-pika-term".to_vec(),
						binary: true,
					}).unwrap();
					send_desktop_input(&offerer.handle.tx, &DesktopInputEvent::Keydown { key: "ShiftLeft".to_string(), code: Some(56), modifiers: 0 });
					sent_payloads = true;
				}
			}
			HelperEvent::ChannelData { rtc_id, channel, data_base64, .. } if rtc_id == "rtc-answerer" && channel == CHANNEL_TERM => {
				assert_eq!(BASE64.decode(data_base64.as_bytes()).unwrap(), b"hello-pika-term");
				saw_term_data = true;
			}
			HelperEvent::DesktopKeysReleased { rtc_id, reason, keys, buttons } if rtc_id == "rtc-answerer" => {
				if reason == "input_stall" && !saw_stall_release {
					assert_eq!(keys, vec!["ShiftLeft"]);
					saw_stall_release = true;
					if !sent_revoke_payload {
						send_desktop_input(&offerer.handle.tx, &DesktopInputEvent::Keydown { key: "MetaLeft".to_string(), code: Some(55), modifiers: 0 });
						send_desktop_input(&offerer.handle.tx, &DesktopInputEvent::Mousedown { button: "left".to_string(), x: 50.0, y: 60.0 });
						let answerer_tx = answerer.handle.tx.clone();
						tokio::spawn(async move {
							tokio::time::sleep(Duration::from_millis(40)).await;
							let _ = answerer_tx.send(SessionInput::Suspend { reason: "revoked".to_string() });
						});
						sent_revoke_payload = true;
					}
				} else if reason == "revoked" {
					assert_eq!((keys, buttons), (vec!["MetaLeft".to_string()], vec!["left".to_string()]));
					saw_revoke_release = true;
				}
			}
			_ => {}
		}
	}
	assert!(saw_term_data && saw_stall_release && saw_revoke_release);

	answerer.handle.tx.send(SessionInput::StatsQuery).unwrap();
	let mut verified_p2p_stats = false;
	let stats_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
	while !verified_p2p_stats {
		let ev = tokio::time::timeout_at(stats_deadline, ev_rx.recv()).await.expect("stats query timeout").unwrap();
		if let HelperEvent::RtcState { rtc_id, candidate_type, rtc_p2p_bytes, rtc_turn_bytes, .. } = ev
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
	assert!(events.iter().any(|e| matches!(e, DesktopInputEvent::Keyup { key, .. } if key == "ShiftLeft")));
	assert!(events.iter().any(|e| matches!(e, DesktopInputEvent::Keyup { key, .. } if key == "MetaLeft")));
	assert!(events.iter().any(|e| matches!(e, DesktopInputEvent::Mouseup { button, .. } if button == "left")));

	let _ = offerer.handle.tx.send(SessionInput::Close { reason: "test_done".to_string() });
	let _ = answerer.handle.tx.send(SessionInput::Close { reason: "test_done".to_string() });
}

#[tokio::test]
async fn zero_active_sessions_triggers_clean_exit_within_5s() {
	let (mut client_write, helper_read) = tokio::io::duplex(64 * 1024);
	let (helper_write, client_read) = tokio::io::duplex(64 * 1024);
	let handle = tokio::spawn(async move {
		run_stdio_loop(BufReader::new(helper_read), helper_write, RuntimeConfig::new(200)).await
	});
	let mut lines = BufReader::new(client_read).lines();

	let ready: HelperEvent = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
	assert!(matches!(ready, HelperEvent::HelperReady { .. }));

	write_helper_cmd(
		&mut client_write,
		&HelperCommand::SessionOpen {
			rtc_id: "rtc-exit-test".to_string(),
			role: SessionRole::Answerer,
			ice_servers: vec![],
			max_relay_bitrate_bps: None,
			idle_timeout_sec: None,
			desktop: DesktopPolicy::Off,
			client_role: ClientRole::Member,
		},
	)
	.await;

	loop {
		let ev: HelperEvent = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
		if matches!(ev, HelperEvent::SessionOpened { rtc_id, .. } if rtc_id == "rtc-exit-test") {
			break;
		}
	}

	let closed_at = Instant::now();
	write_helper_cmd(
		&mut client_write,
		&HelperCommand::SessionClose { rtc_id: "rtc-exit-test".to_string(), reason: Some("client_done".to_string()) },
	)
	.await;

	let mut saw_exiting = false;
	while let Ok(Some(line)) = tokio::time::timeout(Duration::from_secs(3), lines.next_line()).await.unwrap() {
		if let HelperEvent::HelperExiting { reason } = serde_json::from_str(&line).unwrap() {
			assert_eq!(reason, "zero_active_sessions");
			saw_exiting = true;
			break;
		}
	}

	assert!(saw_exiting, "expected helper.exiting event on 0 active sessions");
	assert!(closed_at.elapsed() <= Duration::from_secs(5), "0-session auto-exit took {:?} (> 5 s)", closed_at.elapsed());
	assert_eq!(tokio::time::timeout(Duration::from_secs(2), handle).await.unwrap().unwrap().unwrap(), "zero_active_sessions");
}
