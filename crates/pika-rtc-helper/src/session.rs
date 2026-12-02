use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Once;
use std::time::{Duration, Instant};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::ChannelId;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::net::UdpSocket;
use tokio::sync::mpsc;

use crate::desktop::{CaptureConfig, DesktopBackend, create_desktop_backend};
use crate::dtls::{
	DtlsPinError, extract_single_sha256_fingerprint, generate_ephemeral_dtls_cert, verify_sdp_single_fingerprint,
};
use crate::input::{DEFAULT_INPUT_STALL_TIMEOUT, ReleaseReason, StuckKeyTracker};
use crate::ipc::{
	CHANNEL_BROWSER, CHANNEL_DESKTOP_INPUT, CHANNEL_TERM, CandidateKind, ClientRole, DesktopControlMode,
	DesktopInputEvent, DesktopPolicy, HelperEvent, IceServerConfig, RtcSessionState, SessionRole,
};
use crate::limits::{
	SessionAccounting, clamp_idle_timeout, clamp_relay_bitrate_bps, classify_candidate, parse_ice_servers,
};

static INIT_CRYPTO: Once = Once::new();

pub fn ensure_crypto_provider_installed() {
	INIT_CRYPTO.call_once(|| {
		str0m::crypto::from_feature_flags().install_process_default();
	});
}

#[derive(Debug)]
pub enum SessionInput {
	Offer {
		sdp: String,
		dtls_sha256: String,
	},
	Answer {
		sdp: String,
		dtls_sha256: String,
	},
	Ice {
		candidate: String,
	},
	ChannelSend {
		channel: String,
		data: Vec<u8>,
		binary: bool,
	},
	DesktopControl {
		mode: DesktopControlMode,
		lease_active: bool,
	},
	Suspend {
		reason: String,
	},
	Resume,
	StatsQuery,
	Close {
		reason: String,
	},
}

#[derive(Debug, Clone)]
pub struct SessionOpenConfig {
	pub rtc_id: String,
	pub role: SessionRole,
	pub ice_servers: Vec<IceServerConfig>,
	pub max_relay_bitrate_bps: Option<u64>,
	pub idle_timeout_sec: Option<u64>,
	pub desktop: DesktopPolicy,
	pub client_role: ClientRole,
	pub bind_addr: SocketAddr,
	pub input_stall_timeout: Duration,
}

impl SessionOpenConfig {
	pub fn default_bind_addr() -> SocketAddr {
		SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0)
	}
}

pub struct SessionHandle {
	pub tx: mpsc::UnboundedSender<SessionInput>,
}

pub struct SpawnedSession {
	pub handle: SessionHandle,
	pub dtls_sha256: String,
	pub local_addr: SocketAddr,
}

pub enum SessionTransport {
	Udp(UdpSocket),
	InMemory {
		local_addr: SocketAddr,
		peer_addr: SocketAddr,
		tx: mpsc::UnboundedSender<(SocketAddr, SocketAddr, Vec<u8>)>,
		rx: mpsc::UnboundedReceiver<(SocketAddr, SocketAddr, Vec<u8>)>,
	},
}

impl SessionTransport {
	pub fn local_addr(&self) -> Result<SocketAddr, String> {
		match self {
			Self::Udp(sock) => sock
				.local_addr()
				.map_err(|e| format!("failed to inspect bound local addr: {}", e)),
			Self::InMemory { local_addr, .. } => Ok(*local_addr),
		}
	}

	pub async fn send_to(&self, buf: &[u8], dst: SocketAddr) -> std::io::Result<usize> {
		match self {
			Self::Udp(sock) => sock.send_to(buf, dst).await,
			Self::InMemory {
				local_addr,
				peer_addr,
				tx,
				..
			} => {
				if dst != *peer_addr {
					return Err(std::io::Error::new(
						std::io::ErrorKind::AddrNotAvailable,
						"unreachable candidate address in in-memory transport",
					));
				}
				tx.send((*local_addr, dst, buf.to_vec()))
					.map(|()| buf.len())
					.map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "in-memory peer closed"))
			}
		}
	}

	pub async fn recv_from(&mut self, buf: &mut [u8]) -> std::io::Result<(usize, SocketAddr)> {
		match self {
			Self::Udp(sock) => sock.recv_from(buf).await,
			Self::InMemory { rx, .. } => match rx.recv().await {
				Some((src, _dst, payload)) => {
					let n = payload.len().min(buf.len());
					buf[..n].copy_from_slice(&payload[..n]);
					Ok((n, src))
				}
				None => Err(std::io::Error::new(
					std::io::ErrorKind::UnexpectedEof,
					"in-memory peer closed",
				)),
			},
		}
	}
}

/// Create a pair of wired in-memory transports for deterministic loopback testing.
pub fn in_memory_transport_pair(addr_a: SocketAddr, addr_b: SocketAddr) -> (SessionTransport, SessionTransport) {
	let (a_to_b_tx, a_to_b_rx) = mpsc::unbounded_channel();
	let (b_to_a_tx, b_to_a_rx) = mpsc::unbounded_channel();
	(
		SessionTransport::InMemory {
			local_addr: addr_a,
			peer_addr: addr_b,
			tx: a_to_b_tx,
			rx: b_to_a_rx,
		},
		SessionTransport::InMemory {
			local_addr: addr_b,
			peer_addr: addr_a,
			tx: b_to_a_tx,
			rx: a_to_b_rx,
		},
	)
}

/// Spawn an isolated Tokio task driving one `str0m::Rtc` session.
pub async fn spawn_session(
	cfg: SessionOpenConfig,
	event_tx: mpsc::UnboundedSender<HelperEvent>,
	closed_tx: mpsc::UnboundedSender<String>,
	backend_override: Option<Box<dyn DesktopBackend>>,
) -> Result<SpawnedSession, String> {
	let socket = UdpSocket::bind(cfg.bind_addr)
		.await
		.map_err(|e| format!("failed to bind UDP socket {}: {}", cfg.bind_addr, e))?;
	spawn_session_with_transport(
		cfg,
		SessionTransport::Udp(socket),
		event_tx,
		closed_tx,
		backend_override,
	)
	.await
}

/// Spawn a `str0m::Rtc` session task using an explicit transport (UDP or in-memory loopback).
pub async fn spawn_session_with_transport(
	cfg: SessionOpenConfig,
	transport: SessionTransport,
	event_tx: mpsc::UnboundedSender<HelperEvent>,
	closed_tx: mpsc::UnboundedSender<String>,
	backend_override: Option<Box<dyn DesktopBackend>>,
) -> Result<SpawnedSession, String> {
	ensure_crypto_provider_installed();

	let (cert, dtls_sha256) = generate_ephemeral_dtls_cert().map_err(|e| e.to_string())?;
	let local_addr = transport.local_addr()?;

	let now = Instant::now();
	let mut rtc = Rtc::builder()
		.set_dtls_cert(cert)
		.set_fingerprint_verification(true)
		.build(now);

	let local_candidate = Candidate::host(local_addr, "udp")
		.map_err(|e| format!("failed to construct host ICE candidate: {}", e))?;
	let local_candidate_sdp = local_candidate.to_sdp_string();
	let local_candidate_kind = classify_candidate(local_addr.ip(), "host");
	rtc.add_local_candidate(local_candidate);

	let parsed_ice_servers = parse_ice_servers(&cfg.ice_servers);
	let max_relay_bps = clamp_relay_bitrate_bps(cfg.max_relay_bitrate_bps);
	let idle_timeout = clamp_idle_timeout(cfg.idle_timeout_sec);
	let mut accounting = SessionAccounting::new(max_relay_bps, idle_timeout, now);
	accounting.active_candidate = Some(local_candidate_kind);

	let mut backend = backend_override.unwrap_or_else(create_desktop_backend);
	let desktop_caps = backend.capabilities();

	let _ = event_tx.send(HelperEvent::SessionOpened {
		rtc_id: cfg.rtc_id.clone(),
		dtls_sha256: dtls_sha256.clone(),
		desktop_status: desktop_caps.status,
	});
	let _ = event_tx.send(HelperEvent::RtcIce {
		rtc_id: cfg.rtc_id.clone(),
		candidate: local_candidate_sdp,
		candidate_type: local_candidate_kind,
	});

	let mut pending_offer: Option<SdpPendingOffer> = None;
	let mut channel_by_label: HashMap<String, ChannelId> = HashMap::new();
	let mut label_by_channel: HashMap<ChannelId, String> = HashMap::new();

	if cfg.role == SessionRole::Offerer {
		let mut api = rtc.sdp_api();
		let term_id = api.add_channel(CHANNEL_TERM.to_string());
		let browser_id = api.add_channel(CHANNEL_BROWSER.to_string());
		channel_by_label.insert(CHANNEL_TERM.to_string(), term_id);
		label_by_channel.insert(term_id, CHANNEL_TERM.to_string());
		channel_by_label.insert(CHANNEL_BROWSER.to_string(), browser_id);
		label_by_channel.insert(browser_id, CHANNEL_BROWSER.to_string());

		if cfg.desktop == DesktopPolicy::Control && cfg.client_role == ClientRole::Admin {
			let input_id = api.add_channel(CHANNEL_DESKTOP_INPUT.to_string());
			channel_by_label.insert(CHANNEL_DESKTOP_INPUT.to_string(), input_id);
			label_by_channel.insert(input_id, CHANNEL_DESKTOP_INPUT.to_string());
		}

		if let Some((offer, pending)) = api.apply() {
			let sdp = offer.to_sdp_string();
			let offer_fp = extract_single_sha256_fingerprint(&sdp).unwrap_or_else(|_| dtls_sha256.clone());
			pending_offer = Some(pending);
			let _ = event_tx.send(HelperEvent::RtcOffer {
				rtc_id: cfg.rtc_id.clone(),
				sdp,
				dtls_sha256: offer_fp,
			});
		}
	}

	if cfg.desktop != DesktopPolicy::Off && desktop_caps.supported {
		let _ = backend.start_capture(CaptureConfig::default());
	}

	let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<SessionInput>();
	let rtc_id_for_task = cfg.rtc_id.clone();
	let local_dtls_for_task = dtls_sha256.clone();

	tokio::spawn(async move {
		let mut state = SessionTaskState {
			rtc_id: rtc_id_for_task.clone(),
			local_dtls_sha256: local_dtls_for_task,
			rtc,
			socket: transport,
			local_addr,
			pending_offer,
			channel_by_label,
			label_by_channel,
			remote_candidates: HashMap::new(),
			stuck_keys: StuckKeyTracker::new(cfg.input_stall_timeout),
			accounting,
			desktop_policy: cfg.desktop,
			client_role: cfg.client_role,
			control_mode: DesktopControlMode::ViewOnly,
			lease_active: false,
			suspended: false,
			session_state: RtcSessionState::New,
			backend,
			event_tx: event_tx.clone(),
			_parsed_ice_servers: parsed_ice_servers,
		};

		let mut recv_buf = vec![0u8; 65_535];

		// Initial drain to uphold str0m's mutate -> drain invariant.
		let mut next_timeout = state.drain_outputs(Instant::now()).await;

		let close_reason = loop {
			let now = Instant::now();

			if let Some(released) = state.stuck_keys.check_stall(now) {
				state.emit_and_apply_release(released);
			}

			if state.accounting.is_idle_expired(now) {
				break "idle_timeout".to_string();
			}

			let str0m_wait = next_timeout.saturating_duration_since(now);
			let tick_wait = str0m_wait.min(Duration::from_millis(100)).max(Duration::from_millis(1));
			let sleep = tokio::time::sleep(tick_wait);
			tokio::pin!(sleep);

			tokio::select! {
				_ = &mut sleep => {
					let tick_now = Instant::now();
					if tick_now >= next_timeout {
						if state.rtc.handle_input(Input::Timeout(tick_now)).is_err() {
							break "rtc_error".to_string();
						}
						next_timeout = state.drain_outputs(tick_now).await;
					}
				}
				recv = state.socket.recv_from(&mut recv_buf) => {
					match recv {
						Ok((n, source)) => {
							let rx_now = Instant::now();
							state.update_active_candidate_for_peer(source);
							state.accounting.record_bytes(n as u64, rx_now);
							if let Ok(contents) = (&recv_buf[..n]).try_into() {
								let input = Input::Receive(
									rx_now,
									Receive {
										proto: Protocol::Udp,
										source,
										destination: state.local_addr,
										contents,
									},
								);
								if state.rtc.handle_input(input).is_ok() {
									next_timeout = state.drain_outputs(rx_now).await;
								}
							}
						}
						Err(_) => {
							break "socket_error".to_string();
						}
					}
				}
				maybe_cmd = cmd_rx.recv() => {
					let Some(cmd) = maybe_cmd else {
						break "controller_dropped".to_string();
					};
					let cmd_now = Instant::now();
					let should_close = state.handle_command(cmd, cmd_now).await;
					if let Some(reason) = should_close {
						break reason;
					}
					next_timeout = state.drain_outputs(Instant::now()).await;
				}
			}

			if !state.rtc.is_alive() {
				break "disconnected".to_string();
			}
		};

		// Always release held keys and stop capture on exit.
		if let Some(released) = state.stuck_keys.release_all(ReleaseReason::SessionClose) {
			state.emit_and_apply_release(released);
		}
		state.backend.stop_capture();
		let _ = state.event_tx.send(HelperEvent::SessionClosed {
			rtc_id: state.rtc_id.clone(),
			reason: close_reason,
			rtc_p2p_bytes: state.accounting.rtc_p2p_bytes,
			rtc_turn_bytes: state.accounting.rtc_turn_bytes,
		});
		let _ = closed_tx.send(state.rtc_id);
	});

	Ok(SpawnedSession {
		handle: SessionHandle { tx: cmd_tx },
		dtls_sha256,
		local_addr,
	})
}

struct SessionTaskState {
	rtc_id: String,
	local_dtls_sha256: String,
	rtc: Rtc,
	socket: SessionTransport,
	local_addr: SocketAddr,
	pending_offer: Option<SdpPendingOffer>,
	channel_by_label: HashMap<String, ChannelId>,
	label_by_channel: HashMap<ChannelId, String>,
	remote_candidates: HashMap<SocketAddr, CandidateKind>,
	stuck_keys: StuckKeyTracker,
	accounting: SessionAccounting,
	desktop_policy: DesktopPolicy,
	client_role: ClientRole,
	control_mode: DesktopControlMode,
	lease_active: bool,
	suspended: bool,
	session_state: RtcSessionState,
	backend: Box<dyn DesktopBackend>,
	event_tx: mpsc::UnboundedSender<HelperEvent>,
	_parsed_ice_servers: Vec<crate::limits::ParsedIceServer>,
}

impl SessionTaskState {
	fn emit_error(&self, code: &str, message: impl Into<String>) {
		let _ = self.event_tx.send(HelperEvent::Error {
			rtc_id: Some(self.rtc_id.clone()),
			code: code.to_string(),
			message: message.into(),
		});
	}

	fn emit_state(&self) {
		let _ = self.event_tx.send(HelperEvent::RtcState {
			rtc_id: self.rtc_id.clone(),
			state: self.session_state,
			candidate_type: self.accounting.active_candidate,
			rtc_p2p_bytes: self.accounting.rtc_p2p_bytes,
			rtc_turn_bytes: self.accounting.rtc_turn_bytes,
		});
	}

	fn emit_and_apply_release(&mut self, released: crate::input::ReleasedInputs) {
		let _ = self.backend.release_keys(&released.keys, &released.buttons);
		let _ = self.event_tx.send(HelperEvent::DesktopKeysReleased {
			rtc_id: self.rtc_id.clone(),
			reason: released.reason.as_str().to_string(),
			keys: released.keys,
			buttons: released.buttons,
		});
	}

	fn can_inject_desktop_input(&self) -> bool {
		!self.suspended
			&& self.desktop_policy == DesktopPolicy::Control
			&& self.client_role == ClientRole::Admin
			&& self.control_mode == DesktopControlMode::Interactive
			&& self.lease_active
	}

	fn record_remote_candidates_from_sdp(&mut self, sdp: &str) {
		for raw_line in sdp.split(['\r', '\n']) {
			let line = raw_line.trim();
			let Some(cand_str) = line.strip_prefix("a=") else {
				continue;
			};
			if !cand_str.starts_with("candidate:") {
				continue;
			}
			if let Ok(cand) = Candidate::from_sdp_string(cand_str) {
				let kind = classify_candidate(cand.addr().ip(), &cand.kind().to_string());
				self.remote_candidates.insert(cand.addr(), kind);
			}
		}
	}

	fn candidate_kind_for_peer(&self, peer: SocketAddr) -> CandidateKind {
		self.remote_candidates
			.get(&peer)
			.copied()
			.unwrap_or_else(|| classify_candidate(peer.ip(), "host"))
	}

	fn update_active_candidate_for_peer(&mut self, peer: SocketAddr) {
		let kind = self.candidate_kind_for_peer(peer);
		self.accounting.active_candidate = Some(kind);
	}

	async fn handle_command(&mut self, cmd: SessionInput, now: Instant) -> Option<String> {
		self.accounting.touch(now);
		match cmd {
			SessionInput::Offer { sdp, dtls_sha256 } => {
				if let Err(err) = verify_sdp_single_fingerprint(&sdp, &dtls_sha256) {
					self.emit_pin_error(err);
					return None;
				}
				self.record_remote_candidates_from_sdp(&sdp);
				let offer = match SdpOffer::from_sdp_string(&sdp) {
					Ok(o) => o,
					Err(e) => {
						self.emit_error("invalid_sdp", format!("failed to parse SDP offer: {}", e));
						return None;
					}
				};
				match self.rtc.sdp_api().accept_offer(offer) {
					Ok(answer) => {
						self.session_state = RtcSessionState::Connecting;
						let answer_sdp = answer.to_sdp_string();
						let local_fp = extract_single_sha256_fingerprint(&answer_sdp)
							.unwrap_or_else(|_| self.local_dtls_sha256.clone());
						let _ = self.event_tx.send(HelperEvent::RtcAnswer {
							rtc_id: self.rtc_id.clone(),
							sdp: answer_sdp,
							dtls_sha256: local_fp,
						});
						self.emit_state();
					}
					Err(e) => {
						self.emit_error("sdp_accept_failed", format!("failed to accept SDP offer: {}", e));
					}
				}
			}
			SessionInput::Answer { sdp, dtls_sha256 } => {
				if let Err(err) = verify_sdp_single_fingerprint(&sdp, &dtls_sha256) {
					self.emit_pin_error(err);
					return None;
				}
				self.record_remote_candidates_from_sdp(&sdp);
				let Some(pending) = self.pending_offer.take() else {
					self.emit_error("unexpected_answer", "received rtc.answer with no pending local offer");
					return None;
				};
				let answer = match SdpAnswer::from_sdp_string(&sdp) {
					Ok(a) => a,
					Err(e) => {
						self.pending_offer = Some(pending);
						self.emit_error("invalid_sdp", format!("failed to parse SDP answer: {}", e));
						return None;
					}
				};
				if let Err(e) = self.rtc.sdp_api().accept_answer(pending, answer) {
					self.emit_error("sdp_accept_failed", format!("failed to accept SDP answer: {}", e));
				} else {
					self.session_state = RtcSessionState::Connecting;
					self.emit_state();
				}
			}
			SessionInput::Ice { candidate } => {
				if candidate.trim().is_empty() {
					return None;
				}
				match Candidate::from_sdp_string(&candidate) {
					Ok(cand) => {
						let kind = classify_candidate(cand.addr().ip(), &cand.kind().to_string());
						self.remote_candidates.insert(cand.addr(), kind);
						self.rtc.add_remote_candidate(cand);
					}
					Err(e) => {
						self.emit_error("invalid_candidate", format!("invalid ICE candidate: {}", e));
					}
				}
			}
			SessionInput::ChannelSend {
				channel,
				data,
				binary,
			} => {
				if self.suspended {
					return None;
				}
				if !self.accounting.allow_outbound(data.len(), now) {
					self.emit_error(
						"relay_bitrate_exceeded",
						format!(
							"outbound send dropped: relay ceiling <= {} bps",
							self.accounting.max_relay_bitrate_bps()
						),
					);
					return None;
				}
				let Some(&cid) = self.channel_by_label.get(&channel) else {
					self.emit_error("channel_not_open", format!("channel '{}' is not open", channel));
					return None;
				};
				if let Some(mut ch) = self.rtc.channel(cid)
					&& let Err(e) = ch.write(binary, &data)
				{
					self.emit_error("channel_write_failed", format!("channel write error: {}", e));
				}
			}
			SessionInput::DesktopControl { mode, lease_active } => {
				if mode == DesktopControlMode::Interactive
					&& (self.desktop_policy != DesktopPolicy::Control || self.client_role != ClientRole::Admin)
				{
					self.emit_error(
						"forbidden",
						"interactive desktop control requires desktop=control and clientRole=admin",
					);
					return None;
				}
				let was_interactive = self.can_inject_desktop_input();
				self.control_mode = mode;
				self.lease_active = lease_active;
				if was_interactive
					&& !self.can_inject_desktop_input()
					&& let Some(released) = self.stuck_keys.release_all(ReleaseReason::LeaseReleased)
				{
					self.emit_and_apply_release(released);
				}
			}
			SessionInput::Suspend { reason } => {
				self.suspended = true;
				self.session_state = RtcSessionState::Suspended;
				let release_reason = ReleaseReason::from_suspend_reason(&reason);
				if let Some(released) = self.stuck_keys.release_all(release_reason) {
					self.emit_and_apply_release(released);
				}
				self.emit_state();
			}
			SessionInput::Resume => {
				self.suspended = false;
				self.session_state = if self.rtc.is_connected() {
					RtcSessionState::Connected
				} else {
					RtcSessionState::Connecting
				};
				self.emit_state();
			}
			SessionInput::StatsQuery => {
				self.emit_state();
			}
			SessionInput::Close { reason } => {
				return Some(reason);
			}
		}
		None
	}

	fn emit_pin_error(&self, err: DtlsPinError) {
		self.emit_error("dtls_fingerprint_mismatch", err.to_string());
	}

	async fn drain_outputs(&mut self, now: Instant) -> Instant {
		loop {
			match self.rtc.poll_output() {
				Ok(Output::Timeout(next)) => return next,
				Ok(Output::Transmit(tx)) => {
					let len = tx.contents.len();
					let kind = self.candidate_kind_for_peer(tx.destination);
					if self.accounting.allow_outbound_for_kind(kind, len, now)
						&& self.socket.send_to(&tx.contents, tx.destination).await.is_ok()
					{
						self.accounting.record_bytes_for_kind(kind, len as u64, now);
					}
				}
				Ok(Output::Event(ev)) => self.handle_rtc_event(ev, now),
				Err(e) => {
					self.emit_error("rtc_poll_error", e.to_string());
					return now + Duration::from_millis(50);
				}
			}
		}
	}

	fn handle_rtc_event(&mut self, ev: Event, now: Instant) {
		match ev {
			Event::Connected => {
				if !self.suspended {
					self.session_state = RtcSessionState::Connected;
				}
				self.emit_state();
			}
			Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
				self.session_state = RtcSessionState::Closed;
				if let Some(released) = self.stuck_keys.release_all(ReleaseReason::Plane1Disconnect) {
					self.emit_and_apply_release(released);
				}
				self.emit_state();
			}
			Event::ChannelOpen(cid, label) => {
				self.channel_by_label.insert(label.clone(), cid);
				self.label_by_channel.insert(cid, label.clone());
				let _ = self.event_tx.send(HelperEvent::ChannelOpen {
					rtc_id: self.rtc_id.clone(),
					channel: label,
				});
			}
			Event::ChannelClose(cid) => {
				if let Some(label) = self.label_by_channel.remove(&cid) {
					self.channel_by_label.remove(&label);
					if label == CHANNEL_DESKTOP_INPUT
						&& let Some(released) = self.stuck_keys.release_all(ReleaseReason::ChannelClose)
					{
						self.emit_and_apply_release(released);
					}
					let _ = self.event_tx.send(HelperEvent::ChannelClose {
						rtc_id: self.rtc_id.clone(),
						channel: label,
					});
				}
			}
			Event::ChannelData(data) => {
				self.accounting.touch(now);
				let Some(label) = self.label_by_channel.get(&data.id).cloned() else {
					return;
				};
				if label == CHANNEL_DESKTOP_INPUT {
					if !self.can_inject_desktop_input() {
						return;
					}
					if let Ok(input_ev) = serde_json::from_slice::<DesktopInputEvent>(&data.data) {
						self.stuck_keys.apply_event(&input_ev, now);
						let _ = self.backend.inject_input(&input_ev);
					}
					return;
				}
				if !self.suspended {
					let _ = self.event_tx.send(HelperEvent::ChannelData {
						rtc_id: self.rtc_id.clone(),
						channel: label,
						data_base64: BASE64.encode(&data.data),
						binary: data.binary,
					});
				}
			}
			_ => {}
		}
	}
}

pub fn default_open_config(
	rtc_id: String,
	role: SessionRole,
	ice_servers: Vec<IceServerConfig>,
	max_relay_bitrate_bps: Option<u64>,
	idle_timeout_sec: Option<u64>,
	desktop: DesktopPolicy,
	client_role: ClientRole,
) -> SessionOpenConfig {
	SessionOpenConfig {
		rtc_id,
		role,
		ice_servers,
		max_relay_bitrate_bps,
		idle_timeout_sec,
		desktop,
		client_role,
		bind_addr: SessionOpenConfig::default_bind_addr(),
		input_stall_timeout: DEFAULT_INPUT_STALL_TIMEOUT,
	}
}
