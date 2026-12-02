use serde::{Deserialize, Serialize};

pub const CHANNEL_TERM: &str = "pika-term/1";
pub const CHANNEL_BROWSER: &str = "pika-browser/1";
pub const CHANNEL_DESKTOP_INPUT: &str = "desktop-input/1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SessionRole {
	#[default]
	Answerer,
	Offerer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DesktopPolicy {
	#[default]
	Off,
	View,
	Control,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ClientRole {
	Admin,
	#[default]
	Member,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DesktopControlMode {
	#[default]
	ViewOnly,
	Interactive,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CandidateKind {
	Host,
	Tailscale,
	Srflx,
	Relay,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RtcSessionState {
	New,
	Connecting,
	Connected,
	Suspended,
	Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DesktopCapabilityStatus {
	Ok,
	PermissionDenied,
	PlatformGated,
	SessionUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCapabilities {
	pub supported: bool,
	pub screen_capture_access: bool,
	pub accessibility_access: bool,
	pub status: DesktopCapabilityStatus,
	pub encoder: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IceServerConfig {
	pub urls: Vec<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub username: Option<String>,
	#[serde(default, skip_serializing_if = "Option::is_none")]
	pub credential: Option<String>,
}

/// Commands received on stdin from `pika-node` (newline-framed JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum HelperCommand {
	#[serde(rename = "session.open", rename_all = "camelCase")]
	SessionOpen {
		rtc_id: String,
		#[serde(default)]
		role: SessionRole,
		#[serde(default)]
		ice_servers: Vec<IceServerConfig>,
		#[serde(default)]
		max_relay_bitrate_bps: Option<u64>,
		#[serde(default)]
		idle_timeout_sec: Option<u64>,
		#[serde(default)]
		desktop: DesktopPolicy,
		#[serde(default)]
		client_role: ClientRole,
	},
	#[serde(rename = "rtc.offer", rename_all = "camelCase")]
	RtcOffer {
		rtc_id: String,
		sdp: String,
		dtls_sha256: String,
	},
	#[serde(rename = "rtc.answer", rename_all = "camelCase")]
	RtcAnswer {
		rtc_id: String,
		sdp: String,
		dtls_sha256: String,
	},
	#[serde(rename = "rtc.ice", rename_all = "camelCase")]
	RtcIce {
		rtc_id: String,
		candidate: String,
		#[serde(default)]
		sdp_mid: Option<String>,
		#[serde(default)]
		sdp_m_line_index: Option<u16>,
	},
	#[serde(rename = "channel.send", rename_all = "camelCase")]
	ChannelSend {
		rtc_id: String,
		channel: String,
		data_base64: String,
		#[serde(default = "default_true")]
		binary: bool,
	},
	#[serde(rename = "desktop.control", rename_all = "camelCase")]
	DesktopControl {
		rtc_id: String,
		mode: DesktopControlMode,
		lease_active: bool,
	},
	#[serde(rename = "session.suspend", rename_all = "camelCase")]
	SessionSuspend {
		rtc_id: String,
		#[serde(default = "default_suspend_reason")]
		reason: String,
	},
	#[serde(rename = "session.resume", rename_all = "camelCase")]
	SessionResume { rtc_id: String },
	#[serde(rename = "session.close", rename_all = "camelCase")]
	SessionClose {
		rtc_id: String,
		#[serde(default)]
		reason: Option<String>,
	},
	#[serde(rename = "stats.query", rename_all = "camelCase")]
	StatsQuery { rtc_id: String },
	#[serde(rename = "shutdown")]
	Shutdown,
}

fn default_true() -> bool {
	true
}

fn default_suspend_reason() -> String {
	"plane1_disconnect".to_string()
}

/// Events emitted on stdout to `pika-node` (newline-framed JSON).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum HelperEvent {
	#[serde(rename = "helper.ready", rename_all = "camelCase")]
	HelperReady {
		version: String,
		platform: String,
		desktop_capabilities: DesktopCapabilities,
	},
	#[serde(rename = "session.opened", rename_all = "camelCase")]
	SessionOpened {
		rtc_id: String,
		dtls_sha256: String,
		desktop_status: DesktopCapabilityStatus,
	},
	#[serde(rename = "rtc.offer", rename_all = "camelCase")]
	RtcOffer {
		rtc_id: String,
		sdp: String,
		dtls_sha256: String,
	},
	#[serde(rename = "rtc.answer", rename_all = "camelCase")]
	RtcAnswer {
		rtc_id: String,
		sdp: String,
		dtls_sha256: String,
	},
	#[serde(rename = "rtc.ice", rename_all = "camelCase")]
	RtcIce {
		rtc_id: String,
		candidate: String,
		candidate_type: CandidateKind,
	},
	#[serde(rename = "rtc.state")]
	RtcState {
		#[serde(rename = "rtcId")]
		rtc_id: String,
		state: RtcSessionState,
		#[serde(rename = "candidateType", skip_serializing_if = "Option::is_none")]
		candidate_type: Option<CandidateKind>,
		rtc_p2p_bytes: u64,
		rtc_turn_bytes: u64,
	},
	#[serde(rename = "channel.open", rename_all = "camelCase")]
	ChannelOpen { rtc_id: String, channel: String },
	#[serde(rename = "channel.close", rename_all = "camelCase")]
	ChannelClose { rtc_id: String, channel: String },
	#[serde(rename = "channel.data", rename_all = "camelCase")]
	ChannelData {
		rtc_id: String,
		channel: String,
		data_base64: String,
		binary: bool,
	},
	#[serde(rename = "desktop.keys_released", rename_all = "camelCase")]
	DesktopKeysReleased {
		rtc_id: String,
		reason: String,
		keys: Vec<String>,
		buttons: Vec<String>,
	},
	#[serde(rename = "session.closed")]
	SessionClosed {
		#[serde(rename = "rtcId")]
		rtc_id: String,
		reason: String,
		rtc_p2p_bytes: u64,
		rtc_turn_bytes: u64,
	},
	#[serde(rename = "error", rename_all = "camelCase")]
	Error {
		#[serde(skip_serializing_if = "Option::is_none")]
		rtc_id: Option<String>,
		code: String,
		message: String,
	},
	#[serde(rename = "helper.exiting", rename_all = "camelCase")]
	HelperExiting { reason: String },
}

/// Structured input event transmitted over the `desktop-input/1` DataChannel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DesktopInputEvent {
	Keydown {
		key: String,
		#[serde(default)]
		code: Option<u16>,
		#[serde(default)]
		modifiers: u32,
	},
	Keyup {
		key: String,
		#[serde(default)]
		code: Option<u16>,
		#[serde(default)]
		modifiers: u32,
	},
	Mousedown {
		button: String,
		x: f64,
		y: f64,
	},
	Mouseup {
		button: String,
		x: f64,
		y: f64,
	},
	Mousemove {
		x: f64,
		y: f64,
	},
	Wheel {
		dx: f64,
		dy: f64,
	},
	Heartbeat,
}
