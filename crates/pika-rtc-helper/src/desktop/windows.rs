use std::time::Instant;

use crate::desktop::{CaptureConfig, DesktopBackend, DesktopError, EncodedVideoFrame};
use crate::ipc::{DesktopCapabilities, DesktopCapabilityStatus, DesktopInputEvent};

/// Platform-gated Windows desktop backend (RFC-005 §3.3).
/// Reports `platform_gated` / `session_unavailable` cleanly without failing compilation.
#[derive(Debug, Default)]
pub struct WindowsDesktopBackend;

impl WindowsDesktopBackend {
	pub fn new() -> Self {
		Self
	}
}

impl DesktopBackend for WindowsDesktopBackend {
	fn capabilities(&self) -> DesktopCapabilities {
		DesktopCapabilities {
			supported: false,
			screen_capture_access: false,
			accessibility_access: false,
			status: DesktopCapabilityStatus::PlatformGated,
			encoder: "platform-gated".to_string(),
		}
	}

	fn start_capture(&mut self, _config: CaptureConfig) -> Result<(), DesktopError> {
		Err(DesktopError::PlatformGated(
			"Windows WGC/Media Foundation desktop capture is platform-gated in this build".to_string(),
		))
	}

	fn stop_capture(&mut self) {}

	fn poll_encoded_frame(&mut self, _now: Instant) -> Result<Option<EncodedVideoFrame>, DesktopError> {
		Ok(None)
	}

	fn inject_input(&mut self, _event: &DesktopInputEvent) -> Result<(), DesktopError> {
		Err(DesktopError::PlatformGated(
			"Windows SendInput injection is platform-gated in this build".to_string(),
		))
	}
}
