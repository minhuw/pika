import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent } from "react";
import { Icon } from "../../components/icons";
import { BUTTON, Callout, cx, Pill } from "../../components/ui";
import type { IceServersResponse } from "../../lib/types";
import type { NodeChannel } from "../channel";
import type { ClientRole } from "../contract";
import { RtcSession, type RtcSessionSnapshot, type RtcTransportKind } from "../rtc";

const NOOP_SUBSCRIBE = () => () => {};
const IDLE_RTC_SNAPSHOT: RtcSessionSnapshot = {
	state: "opening",
	transport: "unknown",
	desktopMode: "view_only",
	leaseActive: false,
};

export interface DesktopTabProps {
	node: string;
	nodeName: string;
	channel?: NodeChannel;
	clientRole?: ClientRole;
	displayId?: string;
	mintIceServers: () => Promise<IceServersResponse>;
	/** Optional injectable factory for unit tests. */
	createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
}

/** Shared live WebRTC transport badge (`P2P` vs `TURN Relay`) used by `DesktopTab` and `ShellTab`. */
export function RtcTransportBadge({ transport }: { transport: RtcTransportKind }) {
	if (transport === "p2p") {
		return (
			<Pill tone="green" data-rtc-transport="p2p" title="Direct peer-to-peer WebRTC transport ($0 relay egress)">
				P2P
			</Pill>
		);
	}
	if (transport === "relay") {
		return (
			<Pill tone="yellow" data-rtc-transport="relay" title="Cloudflare TURN Relay fallback ($0.05/GB egress)">
				TURN Relay
			</Pill>
		);
	}
	return (
		<Pill tone="neutral" data-rtc-transport="unknown">
			Connecting…
		</Pill>
	);
}

/**
 * RFC-005 Phase 3: Opt-in Remote Desktop (`DesktopTab`).
 * - Renders incoming H.264 `MediaStreamTrack` in `<video>`
 * - Defaults to `view_only`
 * - `admin`-only Take Control / Pause Run & Take Control / Hand Back to Agent (`rtc.control` `Human Input Lease`)
 * - Forwards keyboard & pointer events over `desktop-input/1` ONLY in `interactive` mode
 * - Explicit paste / Send Clipboard (`rtc.clipboard`), never passive clipboard sync
 * - Live `P2P` / `TURN Relay` candidate badge
 */
export function DesktopTab({
	node,
	nodeName,
	channel,
	clientRole = "member",
	displayId,
	mintIceServers,
	createPeerConnection,
}: DesktopTabProps) {
	const [session, setSession] = useState<RtcSession | null>(null);
	const [clipboardText, setClipboardText] = useState("");
	const [clipboardStatus, setClipboardStatus] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const videoRef = useRef<HTMLVideoElement>(null);

	useEffect(() => {
		if (!channel) {
			setSession(null);
			return;
		}
		const rtc = new RtcSession({
			channel,
			mintIceServers,
			targets: [{ kind: "desktop", ...(displayId ? { id: displayId } : {}) }],
			desktopMode: "view_only",
			...(createPeerConnection ? { createPeerConnection } : {}),
		});
		const offTrack = rtc.onTrack((stream) => {
			if (videoRef.current) {
				videoRef.current.srcObject = stream;
			}
		});
		setSession(rtc);
		void rtc.start();
		return () => {
			offTrack();
			rtc.close("tab_closed");
		};
	}, [channel, createPeerConnection, displayId, mintIceServers]);

	const snapshot = useSyncExternalStore(
		session ? session.subscribe : NOOP_SUBSCRIBE,
		session ? session.getSnapshot : () => IDLE_RTC_SNAPSHOT,
	);

	const isAdmin = clientRole === "admin";
	const canControl = isAdmin && snapshot.desktopCapability !== "off" && snapshot.desktopCapability !== "view";
	const interactive = isAdmin && snapshot.desktopMode === "interactive" && snapshot.state === "connected";

	const setControl = async (mode: "view_only" | "interactive", pauseRun = false) => {
		if (!session || !canControl || busy) return;
		setBusy(true);
		setActionError(null);
		try {
			await session.setControl(mode, { ...(pauseRun ? { pauseRun: true } : {}), ...(displayId ? { displayId } : {}) });
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const sendClipboard = async () => {
		if (!session || !interactive || !clipboardText) return;
		setBusy(true);
		setActionError(null);
		setClipboardStatus(null);
		try {
			await session.sendClipboard(clipboardText);
			setClipboardStatus("Sent to remote clipboard");
			setClipboardText("");
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	};

	const toVideoCoords = (event: MouseEvent<HTMLDivElement>): { x: number; y: number } | undefined => {
		const video = videoRef.current;
		if (!video) return undefined;
		const rect = video.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return undefined;
		const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
		const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
		return { x, y };
	};

	const handlePointer = (action: "move" | "down" | "up", event: MouseEvent<HTMLDivElement>) => {
		if (!session || !interactive) return;
		const coords = toVideoCoords(event);
		if (!coords) return;
		session.sendDesktopInput({
			kind: "mouse",
			action,
			x: coords.x,
			y: coords.y,
			button: event.button === 1 ? "middle" : event.button === 2 ? "right" : "left",
		});
	};

	const handleKey = (action: "down" | "up", event: KeyboardEvent<HTMLDivElement>) => {
		if (!session || !interactive) return;
		event.preventDefault();
		session.sendDesktopInput({
			kind: "key",
			action,
			key: event.key,
			code: event.code,
			altKey: event.altKey,
			ctrlKey: event.ctrlKey,
			metaKey: event.metaKey,
			shiftKey: event.shiftKey,
		});
	};

	return (
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink"
			data-desktop-tab={node}
			data-control-mode={snapshot.desktopMode}
			data-rtc-state={snapshot.state}
		>
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sidebar/70 px-3 py-1.5 text-[12px]">
				<Icon name="device" size={14} className="shrink-0 text-muted" />
				<span className="font-medium">{nodeName} Desktop</span>
				<RtcTransportBadge transport={snapshot.transport} />
				<Pill tone={interactive ? "yellow" : "neutral"} data-desktop-mode-badge="">
					{interactive ? "Interactive Lease" : "View Only"}
				</Pill>
				<div className="ml-auto flex flex-wrap items-center gap-1.5">
					{isAdmin ? (
						!interactive ? (
							<>
								<button
									type="button"
									disabled={!canControl || snapshot.state !== "connected" || busy}
									onClick={() => void setControl("interactive", false)}
									className={cx(BUTTON.secondary, "h-7 px-2 text-[12px]")}
									data-desktop-take-control=""
								>
									Take Control
								</button>
								<button
									type="button"
									disabled={!canControl || snapshot.state !== "connected" || busy}
									onClick={() => void setControl("interactive", true)}
									className={cx(BUTTON.primary, "h-7 px-2 text-[12px]")}
									data-desktop-pause-take-control=""
								>
									Pause Run &amp; Take Control
								</button>
							</>
						) : (
							<button
								type="button"
								disabled={busy}
								onClick={() => void setControl("view_only", false)}
								className={cx(BUTTON.primary, "h-7 px-2 text-[12px]")}
								data-desktop-hand-back=""
							>
								Hand Back to Agent
							</button>
						)
					) : (
						<span className="text-[11.5px] text-subtle" data-desktop-admin-only="">
							Admin role required for interactive control
						</span>
					)}
				</div>
			</header>

			{interactive && (
				<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-yellow-glyph/30 bg-yellow-glyph/10 px-3 py-1.5 text-[11.5px]" data-desktop-lease-banner="">
					<span className="text-ink">
						Human Input Lease active: agent_desktop observation and actions are paused.
					</span>
					<form
						className="ml-auto flex items-center gap-1.5"
						onSubmit={(event) => {
							event.preventDefault();
							void sendClipboard();
						}}
					>
						<input
							type="text"
							value={clipboardText}
							onChange={(event) => setClipboardText(event.target.value)}
							placeholder="Paste text to send explicitly…"
							aria-label="Send clipboard text"
							className="h-6 w-48 rounded-[3px] border border-line-strong bg-page px-2 text-[11.5px] text-ink outline-none focus:border-accent"
							data-desktop-clipboard-input=""
						/>
						<button
							type="submit"
							disabled={busy || !clipboardText}
							className={cx(BUTTON.secondary, "h-6 px-2 text-[11.5px]")}
							data-desktop-send-clipboard=""
						>
							Send Clipboard
						</button>
					</form>
					{clipboardStatus && <span className="text-green">{clipboardStatus}</span>}
				</div>
			)}

			{snapshot.desktopCapability === "off" && (
				<div className="shrink-0 p-3">
					<Callout tone="yellow" title="Remote Desktop is disabled on this node">
						Enable it locally on {nodeName} with <code className="code-chip">pika-node config set desktop view</code> or{" "}
						<code className="code-chip">control</code>.
					</Callout>
				</div>
			)}

			{snapshot.state === "suspended" && (
				<div className="shrink-0 p-3" data-desktop-suspended="">
					<Callout tone="yellow" title="Desktop session suspended">
						{snapshot.suspendedReason ?? "Plane 1 authorization interrupted. Input and media halted immediately."}
					</Callout>
				</div>
			)}

			{(snapshot.error || actionError) && (
				<div className="shrink-0 p-3">
					<Callout tone="red" title="Desktop stream error">
						{actionError ?? snapshot.error}
					</Callout>
				</div>
			)}

			<div
				tabIndex={interactive ? 0 : -1}
				className={cx(
					"relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black/90 outline-none",
					interactive && "ring-2 ring-inset ring-yellow-glyph/60",
				)}
				onMouseDown={(e) => handlePointer("down", e)}
				onMouseUp={(e) => handlePointer("up", e)}
				onMouseMove={(e) => handlePointer("move", e)}
				onKeyDown={(e) => handleKey("down", e)}
				onKeyUp={(e) => handleKey("up", e)}
				data-desktop-viewport=""
			>
				<video
					ref={videoRef}
					autoPlay
					playsInline
					muted
					className="h-full w-full object-contain"
					data-desktop-video=""
				/>
				{snapshot.state !== "connected" && (
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-page/60 text-[13px] text-muted" data-desktop-status="">
						{!channel
							? `Connect to ${nodeName} to open Remote Desktop.`
							: snapshot.state === "opening" || snapshot.state === "connecting"
								? "Negotiating E2E-authenticated WebRTC desktop stream…"
								: `Session ${snapshot.state}`}
					</div>
				)}
			</div>
		</div>
	);
}
