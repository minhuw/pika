use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::desktop::{create_desktop_backend, platform_name};
use crate::ipc::{HelperCommand, HelperEvent};
use crate::limits::{DEFAULT_ZERO_SESSION_EXIT_MS, MAX_ZERO_SESSION_EXIT_MS};
use crate::session::{SessionHandle, SessionInput, default_open_config, ensure_crypto_provider_installed, spawn_session};

#[derive(Debug, Clone)]
pub struct RuntimeConfig {
	pub idle_exit_ms: u64,
}

impl Default for RuntimeConfig {
	fn default() -> Self {
		Self {
			idle_exit_ms: DEFAULT_ZERO_SESSION_EXIT_MS,
		}
	}
}

impl RuntimeConfig {
	pub fn new(idle_exit_ms: u64) -> Self {
		Self {
			idle_exit_ms: idle_exit_ms.clamp(50, MAX_ZERO_SESSION_EXIT_MS),
		}
	}
}

async fn write_event<W: AsyncWrite + Unpin>(writer: &mut W, event: &HelperEvent) -> std::io::Result<()> {
	let mut line = serde_json::to_string(event).unwrap_or_else(|_| {
		r#"{"type":"error","code":"serialize_error","message":"failed to serialize event"}"#.to_string()
	});
	line.push('\n');
	writer.write_all(line.as_bytes()).await?;
	writer.flush().await
}

/// Drive the newline-framed JSON stdin/stdout IPC loop until explicit `shutdown`,
/// stdin EOF, or automatic `<= 5 s` clean exit after active sessions reach `0`.
pub async fn run_stdio_loop<R, W>(mut reader: R, mut writer: W, config: RuntimeConfig) -> std::io::Result<String>
where
	R: AsyncBufRead + Unpin,
	W: AsyncWrite + Unpin,
{
	ensure_crypto_provider_installed();

	let capabilities = create_desktop_backend().capabilities();
	write_event(
		&mut writer,
		&HelperEvent::HelperReady {
			version: env!("CARGO_PKG_VERSION").to_string(),
			platform: platform_name().to_string(),
			desktop_capabilities: capabilities,
		},
	)
	.await?;

	let (event_tx, mut event_rx) = mpsc::unbounded_channel::<HelperEvent>();
	let (closed_tx, mut closed_rx) = mpsc::unbounded_channel::<String>();

	let mut sessions: HashMap<String, SessionHandle> = HashMap::new();
	let mut had_any_session = false;
	let idle_exit_delay = Duration::from_millis(config.idle_exit_ms.min(MAX_ZERO_SESSION_EXIT_MS));
	let mut zero_session_deadline: Option<tokio::time::Instant> = None;

	let mut line_buf = String::new();
	let exit_reason: String;

	loop {
		let current_deadline = zero_session_deadline;
		let exit_timer = async move {
			if let Some(deadline) = current_deadline {
				tokio::time::sleep_until(deadline).await;
			} else {
				std::future::pending::<()>().await;
			}
		};
		tokio::pin!(exit_timer);

		tokio::select! {
			_ = &mut exit_timer => {
				if sessions.is_empty() {
					exit_reason = "zero_active_sessions".to_string();
					break;
				}
				zero_session_deadline = None;
			}
			Some(ev) = event_rx.recv() => {
				write_event(&mut writer, &ev).await?;
			}
			Some(closed_id) = closed_rx.recv() => {
				sessions.remove(&closed_id);
				if had_any_session && sessions.is_empty() {
					zero_session_deadline = Some(tokio::time::Instant::now() + idle_exit_delay);
				}
			}
			read_res = reader.read_line(&mut line_buf) => {
				match read_res {
					Ok(0) => {
						exit_reason = "stdin_eof".to_string();
						break;
					}
					Ok(_) => {
						let trimmed = line_buf.trim();
						if trimmed.is_empty() {
							line_buf.clear();
							continue;
						}
						let parsed: Result<HelperCommand, _> = serde_json::from_str(trimmed);
						line_buf.clear();
						match parsed {
							Ok(HelperCommand::Shutdown) => {
								exit_reason = "shutdown".to_string();
								break;
							}
							Ok(cmd) => {
								dispatch_command(
									cmd,
									&mut sessions,
									&mut had_any_session,
									&mut zero_session_deadline,
									&event_tx,
									&closed_tx,
								)
								.await;
							}
							Err(e) => {
								write_event(
									&mut writer,
									&HelperEvent::Error {
										rtc_id: None,
										code: "invalid_command".to_string(),
										message: e.to_string(),
									},
								)
								.await?;
							}
						}
					}
					Err(e) => return Err(e),
				}
			}
		}
	}

	// Cleanly close any remaining sessions before emitting helper.exiting.
	for (_id, handle) in sessions.drain() {
		let _ = handle.tx.send(SessionInput::Close {
			reason: exit_reason.clone(),
		});
	}

	// Drain any queued events briefly before shutting down.
	while let Ok(ev) = event_rx.try_recv() {
		write_event(&mut writer, &ev).await?;
	}

	write_event(
		&mut writer,
		&HelperEvent::HelperExiting {
			reason: exit_reason.clone(),
		},
	)
	.await?;

	Ok(exit_reason)
}

async fn dispatch_command(
	cmd: HelperCommand,
	sessions: &mut HashMap<String, SessionHandle>,
	had_any_session: &mut bool,
	zero_session_deadline: &mut Option<tokio::time::Instant>,
	event_tx: &mpsc::UnboundedSender<HelperEvent>,
	closed_tx: &mpsc::UnboundedSender<String>,
) {
	match cmd {
		HelperCommand::SessionOpen {
			rtc_id,
			role,
			ice_servers,
			max_relay_bitrate_bps,
			idle_timeout_sec,
			desktop,
			client_role,
		} => {
			if sessions.contains_key(&rtc_id) {
				let _ = event_tx.send(HelperEvent::Error {
					rtc_id: Some(rtc_id),
					code: "session_exists".to_string(),
					message: "session with this rtcId already exists".to_string(),
				});
				return;
			}
			let open_cfg = default_open_config(
				rtc_id.clone(),
				role,
				ice_servers,
				max_relay_bitrate_bps,
				idle_timeout_sec,
				desktop,
				client_role,
			);
			match spawn_session(open_cfg, event_tx.clone(), closed_tx.clone(), None).await {
				Ok(spawned) => {
					*had_any_session = true;
					*zero_session_deadline = None;
					sessions.insert(rtc_id, spawned.handle);
				}
				Err(msg) => {
					let _ = event_tx.send(HelperEvent::Error {
						rtc_id: Some(rtc_id),
						code: "session_open_failed".to_string(),
						message: msg,
					});
				}
			}
		}
		HelperCommand::RtcOffer {
			rtc_id,
			sdp,
			dtls_sha256,
		} => {
			send_to_session(sessions, event_tx, &rtc_id, SessionInput::Offer { sdp, dtls_sha256 });
		}
		HelperCommand::RtcAnswer {
			rtc_id,
			sdp,
			dtls_sha256,
		} => {
			send_to_session(sessions, event_tx, &rtc_id, SessionInput::Answer { sdp, dtls_sha256 });
		}
		HelperCommand::RtcIce { rtc_id, candidate, .. } => {
			send_to_session(sessions, event_tx, &rtc_id, SessionInput::Ice { candidate });
		}
		HelperCommand::ChannelSend {
			rtc_id,
			channel,
			data_base64,
			binary,
		} => match BASE64.decode(data_base64.as_bytes()) {
			Ok(data) => {
				send_to_session(
					sessions,
					event_tx,
					&rtc_id,
					SessionInput::ChannelSend { channel, data, binary },
				);
			}
			Err(e) => {
				let _ = event_tx.send(HelperEvent::Error {
					rtc_id: Some(rtc_id),
					code: "invalid_base64".to_string(),
					message: e.to_string(),
				});
			}
		},
		HelperCommand::DesktopControl {
			rtc_id,
			mode,
			lease_active,
		} => {
			send_to_session(
				sessions,
				event_tx,
				&rtc_id,
				SessionInput::DesktopControl { mode, lease_active },
			);
		}
		HelperCommand::SessionSuspend { rtc_id, reason } => {
			send_to_session(sessions, event_tx, &rtc_id, SessionInput::Suspend { reason });
		}
		HelperCommand::SessionResume { rtc_id } => {
			send_to_session(sessions, event_tx, &rtc_id, SessionInput::Resume);
		}
		HelperCommand::SessionClose { rtc_id, reason } => {
			send_to_session(
				sessions,
				event_tx,
				&rtc_id,
				SessionInput::Close {
					reason: reason.unwrap_or_else(|| "client_closed".to_string()),
				},
			);
		}
		HelperCommand::StatsQuery { rtc_id } => {
			send_to_session(sessions, event_tx, &rtc_id, SessionInput::StatsQuery);
		}
		HelperCommand::Shutdown => {}
	}
}

fn send_to_session(
	sessions: &HashMap<String, SessionHandle>,
	event_tx: &mpsc::UnboundedSender<HelperEvent>,
	rtc_id: &str,
	input: SessionInput,
) {
	if let Some(handle) = sessions.get(rtc_id) {
		let _ = handle.tx.send(input);
	} else {
		let _ = event_tx.send(HelperEvent::Error {
			rtc_id: Some(rtc_id.to_string()),
			code: "unknown_session".to_string(),
			message: format!("no active RTC session '{}'", rtc_id),
		});
	}
}
