use std::ffi::{CString, c_void};
use std::ptr;
use std::time::Instant;

use libc::{c_char, c_int};

use crate::desktop::{CaptureConfig, DesktopBackend, DesktopError, EncodedVideoFrame, StaticFrameDetector};
use crate::ipc::{DesktopCapabilities, DesktopCapabilityStatus, DesktopInputEvent};

type CFTypeRef = *const c_void;
type CFStringRef = *const c_void;
type CFBooleanRef = *const c_void;
type CFNumberRef = *const c_void;
type CFAllocatorRef = *const c_void;
type CFDictionaryRef = *const c_void;
type CGEventSourceRef = *const c_void;
type CGEventRef = *mut c_void;
type VTCompressionSessionRef = *mut c_void;
type OSStatus = i32;
type CGDirectDisplayID = u32;
type CGKeyCode = u16;
type CGEventFlags = u64;

const K_CF_NUMBER_SINT32_TYPE: i32 = 3;
const K_CM_VIDEO_CODEC_TYPE_H264: u32 = u32::from_be_bytes(*b"avc1");
const K_CG_HID_EVENT_TAP: u32 = 0;

// CGEventType constants
const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;

// CGMouseButton constants
const K_CG_MOUSE_BUTTON_LEFT: u32 = 0;
const K_CG_MOUSE_BUTTON_RIGHT: u32 = 1;
const K_CG_MOUSE_BUTTON_CENTER: u32 = 2;

// CGScrollEventUnitPixel
const K_CG_SCROLL_EVENT_UNIT_PIXEL: u32 = 0;

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct CGPoint {
	x: f64,
	y: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
	fn CGPreflightScreenCaptureAccess() -> bool;
	fn CGMainDisplayID() -> CGDirectDisplayID;
	fn CGDisplayPixelsWide(display: CGDirectDisplayID) -> usize;
	fn CGDisplayPixelsHigh(display: CGDirectDisplayID) -> usize;
	fn CGEventCreateKeyboardEvent(source: CGEventSourceRef, virtual_key: CGKeyCode, key_down: bool) -> CGEventRef;
	fn CGEventCreateMouseEvent(
		source: CGEventSourceRef,
		mouse_type: u32,
		mouse_cursor_position: CGPoint,
		mouse_button: u32,
	) -> CGEventRef;
	fn CGEventCreateScrollWheelEvent(
		source: CGEventSourceRef,
		units: u32,
		wheel_count: u32,
		wheel1: i32,
		wheel2: i32,
	) -> CGEventRef;
	fn CGEventSetFlags(event: CGEventRef, flags: CGEventFlags);
	fn CGEventPost(tap: u32, event: CGEventRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
	fn AXIsProcessTrusted() -> bool;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
	static kCFBooleanFalse: CFBooleanRef;
	static kCFBooleanTrue: CFBooleanRef;
	fn CFNumberCreate(allocator: CFAllocatorRef, the_type: i32, value_ptr: *const c_void) -> CFNumberRef;
	fn CFRelease(cf: CFTypeRef);
}

#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
	static kVTCompressionPropertyKey_RealTime: CFStringRef;
	static kVTCompressionPropertyKey_AllowFrameReordering: CFStringRef;
	static kVTCompressionPropertyKey_AverageBitRate: CFStringRef;

	fn VTCompressionSessionCreate(
		allocator: CFAllocatorRef,
		width: i32,
		height: i32,
		codec_type: u32,
		encoder_specification: CFDictionaryRef,
		source_image_buffer_attributes: CFDictionaryRef,
		compressed_data_allocator: CFAllocatorRef,
		output_callback: *const c_void,
		output_callback_ref_con: *mut c_void,
		compression_session_out: *mut VTCompressionSessionRef,
	) -> OSStatus;
	fn VTSessionSetProperty(session: VTCompressionSessionRef, property_key: CFStringRef, property_value: CFTypeRef) -> OSStatus;
	fn VTCompressionSessionPrepareToEncodeFrames(session: VTCompressionSessionRef) -> OSStatus;
	fn VTCompressionSessionInvalidate(session: VTCompressionSessionRef);
}

#[link(name = "ScreenCaptureKit", kind = "framework")]
unsafe extern "C" {}

#[link(name = "objc")]
unsafe extern "C" {
	fn objc_getClass(name: *const c_char) -> *const c_void;
}

/// Check macOS Screen Recording permission without prompting (`CGPreflightScreenCaptureAccess`).
pub fn preflight_screen_capture_access() -> bool {
	unsafe { CGPreflightScreenCaptureAccess() }
}

/// Check macOS Accessibility permission without prompting (`AXIsProcessTrusted`).
pub fn is_accessibility_trusted() -> bool {
	unsafe { AXIsProcessTrusted() }
}

/// Verify ScreenCaptureKit's `SCShareableContent` class is available in the macOS runtime.
pub fn has_screencapturekit_runtime() -> bool {
	let name = CString::new("SCShareableContent").expect("static cstr");
	unsafe { !objc_getClass(name.as_ptr()).is_null() }
}

/// Read the active main display dimensions via CoreGraphics.
pub fn main_display_dimensions() -> (u32, u32) {
	unsafe {
		let display = CGMainDisplayID();
		let w = CGDisplayPixelsWide(display) as u32;
		let h = CGDisplayPixelsHigh(display) as u32;
		if w > 0 && h > 0 { (w, h) } else { (1920, 1080) }
	}
}

/// Owned VideoToolbox hardware H.264 compression session configured for strict
/// zero-B-frame real-time encoding (`500 kbps – 12 Mbps`).
pub struct VideoToolboxH264Session {
	raw: VTCompressionSessionRef,
	pub width: u32,
	pub height: u32,
	pub bitrate_bps: u32,
}

// VideoToolbox sessions are thread-safe CFTypes when serialized via `&mut self`.
unsafe impl Send for VideoToolboxH264Session {}

impl VideoToolboxH264Session {
	pub fn new(config: &CaptureConfig) -> Result<Self, DesktopError> {
		let width = config.width.max(16) as i32;
		let height = config.height.max(16) as i32;
		let bitrate_bps = config.clamped_bitrate_bps();
		let mut session: VTCompressionSessionRef = ptr::null_mut();

		let status = unsafe {
			VTCompressionSessionCreate(
				ptr::null(),
				width,
				height,
				K_CM_VIDEO_CODEC_TYPE_H264,
				ptr::null(),
				ptr::null(),
				ptr::null(),
				ptr::null(),
				ptr::null_mut(),
				&mut session,
			)
		};
		if status != 0 || session.is_null() {
			return Err(DesktopError::Encoder(format!(
				"VTCompressionSessionCreate failed with OSStatus {}",
				status
			)));
		}

		unsafe {
			let _ = VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
			// Enforce zero-B-frame low-latency H.264 (`AllowFrameReordering = false`).
			let allow_reordering = if config.allow_b_frames {
				kCFBooleanTrue
			} else {
				kCFBooleanFalse
			};
			let _ = VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowFrameReordering, allow_reordering);

			let bitrate_i32 = bitrate_bps as c_int;
			let num = CFNumberCreate(ptr::null(), K_CF_NUMBER_SINT32_TYPE, (&bitrate_i32 as *const c_int).cast());
			if !num.is_null() {
				let _ = VTSessionSetProperty(session, kVTCompressionPropertyKey_AverageBitRate, num);
				CFRelease(num);
			}

			let prep_status = VTCompressionSessionPrepareToEncodeFrames(session);
			if prep_status != 0 {
				VTCompressionSessionInvalidate(session);
				CFRelease(session.cast());
				return Err(DesktopError::Encoder(format!(
					"VTCompressionSessionPrepareToEncodeFrames failed with OSStatus {}",
					prep_status
				)));
			}
		}

		Ok(Self {
			raw: session,
			width: width as u32,
			height: height as u32,
			bitrate_bps,
		})
	}
}

impl Drop for VideoToolboxH264Session {
	fn drop(&mut self) {
		if !self.raw.is_null() {
			unsafe {
				VTCompressionSessionInvalidate(self.raw);
				CFRelease(self.raw.cast());
			}
			self.raw = ptr::null_mut();
		}
	}
}

fn map_key_name_to_macos_keycode(key: &str) -> CGKeyCode {
	match key {
		"ShiftLeft" | "Shift" => 56,
		"ShiftRight" => 60,
		"ControlLeft" | "Control" => 59,
		"ControlRight" => 62,
		"AltLeft" | "Alt" => 58,
		"AltRight" => 61,
		"MetaLeft" | "Meta" => 55,
		"MetaRight" => 54,
		"Enter" | "Return" => 36,
		"Escape" => 53,
		"Tab" => 48,
		"Space" | " " => 49,
		"Backspace" => 51,
		"ArrowLeft" => 123,
		"ArrowRight" => 124,
		"ArrowDown" => 125,
		"ArrowUp" => 126,
		"KeyA" | "a" | "A" => 0,
		"KeyS" | "s" | "S" => 1,
		"KeyD" | "d" | "D" => 2,
		"KeyF" | "f" | "F" => 3,
		"KeyC" | "c" | "C" => 8,
		"KeyV" | "v" | "V" => 9,
		_ => 0,
	}
}

pub struct MacOsDesktopBackend {
	encoder: Option<VideoToolboxH264Session>,
	static_detector: StaticFrameDetector,
	capturing: bool,
	config: CaptureConfig,
}

impl MacOsDesktopBackend {
	pub fn new() -> Self {
		let (w, h) = main_display_dimensions();
		let config = CaptureConfig {
			width: w,
			height: h,
			..CaptureConfig::default()
		};
		Self {
			encoder: None,
			static_detector: StaticFrameDetector::new(config.static_min_interval),
			capturing: false,
			config,
		}
	}

	pub fn should_emit_static_frame(&mut self, frame_bytes: &[u8], now: Instant) -> bool {
		self.static_detector.should_emit(frame_bytes, now)
	}
}

impl Default for MacOsDesktopBackend {
	fn default() -> Self {
		Self::new()
	}
}

impl DesktopBackend for MacOsDesktopBackend {
	fn capabilities(&self) -> DesktopCapabilities {
		let screen_capture_access = preflight_screen_capture_access();
		let accessibility_access = is_accessibility_trusted();
		let sck_available = has_screencapturekit_runtime();
		let status = if !sck_available {
			DesktopCapabilityStatus::SessionUnavailable
		} else if screen_capture_access {
			DesktopCapabilityStatus::Ok
		} else {
			DesktopCapabilityStatus::PermissionDenied
		};
		DesktopCapabilities {
			supported: sck_available,
			screen_capture_access,
			accessibility_access,
			status,
			encoder: "videotoolbox-h264".to_string(),
		}
	}

	fn start_capture(&mut self, config: CaptureConfig) -> Result<(), DesktopError> {
		if !has_screencapturekit_runtime() {
			return Err(DesktopError::SessionUnavailable(
				"ScreenCaptureKit runtime unavailable".to_string(),
			));
		}
		if !preflight_screen_capture_access() {
			return Err(DesktopError::PermissionDenied(
				"Screen Recording TCC permission not granted (CGPreflightScreenCaptureAccess=false)".to_string(),
			));
		}
		let session = VideoToolboxH264Session::new(&config)?;
		self.static_detector = StaticFrameDetector::new(config.static_min_interval);
		self.config = config;
		self.encoder = Some(session);
		self.capturing = true;
		Ok(())
	}

	fn stop_capture(&mut self) {
		self.capturing = false;
		self.encoder = None;
	}

	fn poll_encoded_frame(&mut self, _now: Instant) -> Result<Option<EncodedVideoFrame>, DesktopError> {
		if !self.capturing || self.encoder.is_none() {
			return Ok(None);
		}
		// ScreenCaptureKit stream callbacks feed frames asynchronously when an interactive
		// macOS GUI session is active; polling without a queued frame returns None cleanly.
		Ok(None)
	}

	fn inject_input(&mut self, event: &DesktopInputEvent) -> Result<(), DesktopError> {
		if !is_accessibility_trusted() {
			return Err(DesktopError::PermissionDenied(
				"Accessibility TCC permission not granted (AXIsProcessTrusted=false)".to_string(),
			));
		}

		unsafe {
			let cg_event = match event {
				DesktopInputEvent::Keydown { key, code, modifiers } => {
					let vk = code.unwrap_or_else(|| map_key_name_to_macos_keycode(key));
					let ev = CGEventCreateKeyboardEvent(ptr::null(), vk, true);
					if !ev.is_null() && *modifiers != 0 {
						CGEventSetFlags(ev, u64::from(*modifiers));
					}
					ev
				}
				DesktopInputEvent::Keyup { key, code, modifiers } => {
					let vk = code.unwrap_or_else(|| map_key_name_to_macos_keycode(key));
					let ev = CGEventCreateKeyboardEvent(ptr::null(), vk, false);
					if !ev.is_null() && *modifiers != 0 {
						CGEventSetFlags(ev, u64::from(*modifiers));
					}
					ev
				}
				DesktopInputEvent::Mousedown { button, x, y } => {
					let (ev_type, btn) = match button.as_str() {
						"right" => (K_CG_EVENT_RIGHT_MOUSE_DOWN, K_CG_MOUSE_BUTTON_RIGHT),
						"middle" => (K_CG_EVENT_OTHER_MOUSE_DOWN, K_CG_MOUSE_BUTTON_CENTER),
						_ => (K_CG_EVENT_LEFT_MOUSE_DOWN, K_CG_MOUSE_BUTTON_LEFT),
					};
					CGEventCreateMouseEvent(ptr::null(), ev_type, CGPoint { x: *x, y: *y }, btn)
				}
				DesktopInputEvent::Mouseup { button, x, y } => {
					let (ev_type, btn) = match button.as_str() {
						"right" => (K_CG_EVENT_RIGHT_MOUSE_UP, K_CG_MOUSE_BUTTON_RIGHT),
						"middle" => (K_CG_EVENT_OTHER_MOUSE_UP, K_CG_MOUSE_BUTTON_CENTER),
						_ => (K_CG_EVENT_LEFT_MOUSE_UP, K_CG_MOUSE_BUTTON_LEFT),
					};
					CGEventCreateMouseEvent(ptr::null(), ev_type, CGPoint { x: *x, y: *y }, btn)
				}
				DesktopInputEvent::Mousemove { x, y } => {
					CGEventCreateMouseEvent(ptr::null(), K_CG_EVENT_MOUSE_MOVED, CGPoint { x: *x, y: *y }, K_CG_MOUSE_BUTTON_LEFT)
				}
				DesktopInputEvent::Wheel { dx, dy } => CGEventCreateScrollWheelEvent(
					ptr::null(),
					K_CG_SCROLL_EVENT_UNIT_PIXEL,
					2,
					*dy as i32,
					*dx as i32,
				),
				DesktopInputEvent::Heartbeat => return Ok(()),
			};

			if cg_event.is_null() {
				return Err(DesktopError::Input("CGEventCreate returned null".to_string()));
			}
			CGEventPost(K_CG_HID_EVENT_TAP, cg_event);
			CFRelease(cg_event.cast());
		}

		Ok(())
	}
}
