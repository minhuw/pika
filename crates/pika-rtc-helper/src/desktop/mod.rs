use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};
use thiserror::Error;

use crate::ipc::{DesktopCapabilities, DesktopInputEvent};

#[cfg(target_os = "macos")]
pub mod macos;

#[cfg(target_os = "linux")]
pub mod linux;

#[cfg(target_os = "windows")]
pub mod windows;

pub const MIN_VIDEO_BITRATE_BPS: u32 = 500_000;
pub const MAX_VIDEO_BITRATE_BPS: u32 = 12_000_000;
pub const DEFAULT_VIDEO_BITRATE_BPS: u32 = 4_000_000;
pub const STATIC_SCREEN_MIN_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureConfig {
	pub width: u32,
	pub height: u32,
	pub target_bitrate_bps: u32,
	pub active_fps: u32,
	pub static_min_interval: Duration,
	/// Strictly `false` per RFC-005 §3.3 (zero-B-frame low-latency H.264).
	pub allow_b_frames: bool,
}

impl Default for CaptureConfig {
	fn default() -> Self {
		Self {
			width: 1920,
			height: 1080,
			target_bitrate_bps: DEFAULT_VIDEO_BITRATE_BPS,
			active_fps: 30,
			static_min_interval: STATIC_SCREEN_MIN_INTERVAL,
			allow_b_frames: false,
		}
	}
}

impl CaptureConfig {
	pub fn clamped_bitrate_bps(&self) -> u32 {
		self.target_bitrate_bps
			.clamp(MIN_VIDEO_BITRATE_BPS, MAX_VIDEO_BITRATE_BPS)
	}
}

#[derive(Debug, Clone)]
pub struct EncodedVideoFrame {
	pub keyframe: bool,
	pub timestamp_us: u64,
	pub h264_annexb: Vec<u8>,
}

#[derive(Debug, Error)]
pub enum DesktopError {
	#[error("desktop backend is platform gated: {0}")]
	PlatformGated(String),
	#[error("desktop session unavailable: {0}")]
	SessionUnavailable(String),
	#[error("macOS TCC permission denied: {0}")]
	PermissionDenied(String),
	#[error("video encoder error: {0}")]
	Encoder(String),
	#[error("input injection error: {0}")]
	Input(String),
}

/// Detects unchanged screen frames and throttles capture/encoding cadence to `<= 1 fps`
/// on static screens per RFC-005 §3.3.
#[derive(Debug)]
pub struct StaticFrameDetector {
	last_digest: Option<[u8; 32]>,
	last_emit_at: Option<Instant>,
	static_min_interval: Duration,
}

impl Default for StaticFrameDetector {
	fn default() -> Self {
		Self::new(STATIC_SCREEN_MIN_INTERVAL)
	}
}

impl StaticFrameDetector {
	pub fn new(static_min_interval: Duration) -> Self {
		Self {
			last_digest: None,
			last_emit_at: None,
			static_min_interval,
		}
	}

	/// Returns `true` if `raw_frame` changed since the previous emitted frame OR
	/// at least `static_min_interval` (`>= 1 s`, i.e. `<= 1 fps`) has elapsed.
	pub fn should_emit(&mut self, raw_frame: &[u8], now: Instant) -> bool {
		let digest: [u8; 32] = Sha256::digest(raw_frame).into();
		let changed = self.last_digest != Some(digest);
		let elapsed_ok = self
			.last_emit_at
			.map(|t| now.saturating_duration_since(t) >= self.static_min_interval)
			.unwrap_or(true);
		if changed || elapsed_ok {
			self.last_digest = Some(digest);
			self.last_emit_at = Some(now);
			true
		} else {
			false
		}
	}
}

/// Platform-gated desktop capture, hardware H.264 encoding, and input injection interface.
pub trait DesktopBackend: Send {
	fn capabilities(&self) -> DesktopCapabilities;
	fn start_capture(&mut self, config: CaptureConfig) -> Result<(), DesktopError>;
	fn stop_capture(&mut self);
	fn poll_encoded_frame(&mut self, now: Instant) -> Result<Option<EncodedVideoFrame>, DesktopError>;
	fn inject_input(&mut self, event: &DesktopInputEvent) -> Result<(), DesktopError>;
	fn release_keys(&mut self, keys: &[String], buttons: &[String]) -> Result<(), DesktopError> {
		for button in buttons {
			let _ = self.inject_input(&DesktopInputEvent::Mouseup {
				button: button.clone(),
				x: 0.0,
				y: 0.0,
			});
		}
		for key in keys {
			let _ = self.inject_input(&DesktopInputEvent::Keyup {
				key: key.clone(),
				code: None,
				modifiers: 0,
			});
		}
		Ok(())
	}
}

pub fn platform_name() -> &'static str {
	#[cfg(target_os = "macos")]
	{
		"macos"
	}
	#[cfg(target_os = "linux")]
	{
		"linux"
	}
	#[cfg(target_os = "windows")]
	{
		"windows"
	}
	#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
	{
		"unsupported"
	}
}

pub fn create_desktop_backend() -> Box<dyn DesktopBackend> {
	#[cfg(target_os = "macos")]
	{
		Box::new(macos::MacOsDesktopBackend::new())
	}
	#[cfg(target_os = "linux")]
	{
		Box::new(linux::LinuxDesktopBackend::new())
	}
	#[cfg(target_os = "windows")]
	{
		Box::new(windows::WindowsDesktopBackend::new())
	}
	#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
	{
		Box::new(UnsupportedDesktopBackend)
	}
}

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
struct UnsupportedDesktopBackend;

#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
impl DesktopBackend for UnsupportedDesktopBackend {
	fn capabilities(&self) -> DesktopCapabilities {
		DesktopCapabilities {
			supported: false,
			screen_capture_access: false,
			accessibility_access: false,
			status: crate::ipc::DesktopCapabilityStatus::PlatformGated,
			encoder: "none".to_string(),
		}
	}

	fn start_capture(&mut self, _config: CaptureConfig) -> Result<(), DesktopError> {
		Err(DesktopError::PlatformGated("unsupported OS".to_string()))
	}

	fn stop_capture(&mut self) {}

	fn poll_encoded_frame(&mut self, _now: Instant) -> Result<Option<EncodedVideoFrame>, DesktopError> {
		Ok(None)
	}

	fn inject_input(&mut self, _event: &DesktopInputEvent) -> Result<(), DesktopError> {
		Err(DesktopError::PlatformGated("unsupported OS".to_string()))
	}
}
