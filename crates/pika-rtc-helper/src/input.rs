use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use crate::ipc::DesktopInputEvent;

/// RFC-005 §3.3 stuck-key safety threshold: any `> 2 s` input stall releases all held inputs.
pub const DEFAULT_INPUT_STALL_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseReason {
	ChannelClose,
	InputStall,
	Revoked,
	LeaseReleased,
	Plane1Disconnect,
	SessionClose,
}

impl ReleaseReason {
	pub fn as_str(self) -> &'static str {
		match self {
			Self::ChannelClose => "channel_close",
			Self::InputStall => "input_stall",
			Self::Revoked => "revoked",
			Self::LeaseReleased => "lease_released",
			Self::Plane1Disconnect => "plane1_disconnect",
			Self::SessionClose => "session_close",
		}
	}

	pub fn from_suspend_reason(reason: &str) -> Self {
		match reason {
			"revoked" => Self::Revoked,
			"lease_released" => Self::LeaseReleased,
			"channel_close" => Self::ChannelClose,
			"input_stall" => Self::InputStall,
			"session_close" => Self::SessionClose,
			_ => Self::Plane1Disconnect,
		}
	}
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleasedInputs {
	pub reason: ReleaseReason,
	pub keys: Vec<String>,
	pub buttons: Vec<String>,
}

impl ReleasedInputs {
	pub fn synthetic_events(&self) -> Vec<DesktopInputEvent> {
		let mut out = Vec::with_capacity(self.buttons.len() + self.keys.len());
		for button in &self.buttons {
			out.push(DesktopInputEvent::Mouseup {
				button: button.clone(),
				x: 0.0,
				y: 0.0,
			});
		}
		for key in &self.keys {
			out.push(DesktopInputEvent::Keyup {
				key: key.clone(),
				code: None,
				modifiers: 0,
			});
		}
		out
	}
}

/// Tracks every currently held keyboard key and mouse button on `desktop-input/1`
/// so channel close, `> 2 s` input stalls, revocations, or lease releases
/// immediately synthesize `mouseup` / `keyup` events with zero stuck modifiers.
#[derive(Debug)]
pub struct StuckKeyTracker {
	pressed_keys: BTreeSet<String>,
	pressed_buttons: BTreeSet<String>,
	last_input_at: Option<Instant>,
	stall_timeout: Duration,
}

impl Default for StuckKeyTracker {
	fn default() -> Self {
		Self::new(DEFAULT_INPUT_STALL_TIMEOUT)
	}
}

impl StuckKeyTracker {
	pub fn new(stall_timeout: Duration) -> Self {
		Self {
			pressed_keys: BTreeSet::new(),
			pressed_buttons: BTreeSet::new(),
			last_input_at: None,
			stall_timeout,
		}
	}

	pub fn has_held_inputs(&self) -> bool {
		!self.pressed_keys.is_empty() || !self.pressed_buttons.is_empty()
	}

	pub fn apply_event(&mut self, event: &DesktopInputEvent, now: Instant) {
		self.last_input_at = Some(now);
		match event {
			DesktopInputEvent::Keydown { key, .. } => {
				self.pressed_keys.insert(key.clone());
			}
			DesktopInputEvent::Keyup { key, .. } => {
				self.pressed_keys.remove(key);
			}
			DesktopInputEvent::Mousedown { button, .. } => {
				self.pressed_buttons.insert(button.clone());
			}
			DesktopInputEvent::Mouseup { button, .. } => {
				self.pressed_buttons.remove(button);
			}
			DesktopInputEvent::Mousemove { .. }
			| DesktopInputEvent::Wheel { .. }
			| DesktopInputEvent::Heartbeat => {}
		}
	}

	/// Check whether held keys/buttons have stalled longer than `stall_timeout` (`> 2 s`).
	pub fn check_stall(&mut self, now: Instant) -> Option<ReleasedInputs> {
		if !self.has_held_inputs() {
			return None;
		}
		let last = self.last_input_at?;
		if now.saturating_duration_since(last) > self.stall_timeout {
			return self.release_all(ReleaseReason::InputStall);
		}
		None
	}

	/// Immediately release all currently held keys and mouse buttons.
	pub fn release_all(&mut self, reason: ReleaseReason) -> Option<ReleasedInputs> {
		if !self.has_held_inputs() {
			return None;
		}
		let keys: Vec<String> = self.pressed_keys.iter().cloned().collect();
		let buttons: Vec<String> = self.pressed_buttons.iter().cloned().collect();
		self.pressed_keys.clear();
		self.pressed_buttons.clear();
		self.last_input_at = None;
		Some(ReleasedInputs { reason, keys, buttons })
	}
}
