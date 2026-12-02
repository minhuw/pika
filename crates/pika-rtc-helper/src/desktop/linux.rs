use std::time::Instant;

use crate::desktop::{CaptureConfig, DesktopBackend, DesktopError, EncodedVideoFrame};
use crate::ipc::{DesktopCapabilities, DesktopCapabilityStatus, DesktopInputEvent};

/// Platform-gated Linux desktop backend (RFC-005 §3.3).
/// Reports `session_unavailable` on headless nodes without X11/Wayland and
/// `platform_gated` until X11/PipeWire portal capture is explicitly enabled.
#[derive(Debug, Default)]
pub struct LinuxDesktopBackend;

impl LinuxDesktopBackend {
	pub fn new() -> Self {
		Self
	}

	fn has_display_session() -> bool {
		std::env::var_os("WAYLAND_DISPLAY").is_some() || std::env::var_os("DISPLAY").is_some()
	}
}

impl DesktopBackend for LinuxDesktopBackend {
	fn capabilities(&self) -> DesktopCapabilities {
		let status = if Self::has_display_session() {
			DesktopCapabilityStatus::PlatformGated
		} else {
			DesktopCapabilityStatus::SessionUnavailable
		};
		DesktopCapabilities {
			supported: false,
			screen_capture_access: false,
			accessibility_access: false,
			status,
			encoder: "platform-gated".to_string(),
		}
	}

	fn start_capture(&mut self, _config: CaptureConfig) -> Result<(), DesktopError> {
		if Self::has_display_session() {
			Err(DesktopError::PlatformGated(
				"Linux X11/Wayland desktop capture is platform-gated in this build".to_string(),
			))
		} else {
			Err(DesktopError::SessionUnavailable(
				"no DISPLAY or WAYLAND_DISPLAY session active".to_string(),
			))
		}
	}

	fn stop_capture(&mut self) {}

	fn poll_encoded_frame(&mut self, _now: Instant) -> Result<Option<EncodedVideoFrame>, DesktopError> {
		Ok(None)
	}

	fn inject_input(&mut self, _event: &DesktopInputEvent) -> Result<(), DesktopError> {
		Err(DesktopError::PlatformGated(
			"Linux desktop input injection is platform-gated in this build".to_string(),
		))
	}
}
