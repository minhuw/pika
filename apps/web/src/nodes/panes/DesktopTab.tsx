import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type KeyboardEvent,
	type MouseEvent,
	type MutableRefObject,
} from "react";
import { PlainInput } from "../../components/PlainField";
import { Icon, uiIcon } from "../../components/icons";
import { Badge, Button, Callout, cn } from "../../components/ui";
import type { IceServersResponse } from "../../lib/types";
import type { NodeChannel } from "../channel";
import type { ClientRole, ControlMode } from "../contract";
import { RtcSession, type RtcSessionSnapshot, type RtcTransportKind } from "../rtc";
import {
	captureElementRegionDataUrl,
	VisualPinOverlay,
	type NormalizedRect,
} from "./VisualPinOverlay";

const NOOP_SUBSCRIBE = () => () => {};
const IDLE_RTC_SNAPSHOT: RtcSessionSnapshot = {
	state: "opening",
	transport: "unknown",
	desktopMode: "view_only",
	leaseActive: false,
};

export interface DesktopLiveState {
	state: RtcSessionSnapshot["state"];
	transport: RtcTransportKind;
	desktopMode: ControlMode;
	desktopCapability?: RtcSessionSnapshot["desktopCapability"];
	leaseActive: boolean;
	leaseHolder?: string;
	canControl: boolean;
	interactive: boolean;
	busy: boolean;
	error: string | null;
}

export interface DesktopController {
	setControl: (mode: ControlMode, pauseRun?: boolean) => Promise<void>;
	handBackAndContinue: () => Promise<void>;
	sendClipboard: (text: string) => Promise<void>;
	captureFrame: (rect?: NormalizedRect) => string | null;
}

export interface DesktopSnapshotCapturePayload {
	node: string;
	nodeName: string;
	displayId?: string;
	rect: NormalizedRect;
	kind: "crop" | "full";
	imageDataUrl: string | null;
	timestamp: number;
}

export interface DesktopTabProps {
	node: string;
	nodeName: string;
	channel?: NodeChannel;
	clientRole?: ClientRole;
	displayId?: string;
	mintIceServers: () => Promise<IceServersResponse>;
	/** Optional injectable factory for unit tests. */
	createPeerConnection?: (config: RTCConfiguration) => RTCPeerConnection;
	/** Hide the internal toolbar when hosted inside `desktop-mode`'s fused 40 px top strip. */
	hideToolbar?: boolean;
	/** Whether visual region-crop / full-frame snapshot overlay (`VisualPinOverlay`) is active. */
	snapshotMode?: boolean;
	onSnapshotModeChange?: (active: boolean) => void;
	/** Fired when user drags a crop rect or clicks for full frame in `snapshotMode`. */
	onCaptureSnapshot?: (payload: DesktopSnapshotCapturePayload) => void;
	/** Fired after releasing an interactive lease via `Hand Back & Continue`. */
	onHandBackAndContinue?: () => void;
	/** Reports live WebRTC & lease state to a fused studio top strip / sidebar. */
	onDesktopStateChange?: (state: DesktopLiveState) => void;
	/** Registers imperative lease / clipboard / capture callbacks for a fused studio top strip. */
	onControllerChange?: (controller: DesktopController | null) => void;
	/** Optional mutable ref receiving the live `DesktopController`. */
	controllerRef?: MutableRefObject<DesktopController | null>;
}

/** Shared live WebRTC transport badge (`P2P` vs `TURN Relay`) used by `DesktopTab` and `ShellTab`. */
export function RtcTransportBadge({ transport }: { transport: RtcTransportKind }) {
	if (transport === "p2p") {
		return (
			<Badge variant="green" data-rtc-transport="p2p" title="Direct peer-to-peer WebRTC transport ($0 relay egress)">
				P2P
			</Badge>
		);
	}
	if (transport === "relay") {
		return (
			<Badge variant="neutral" data-rtc-transport="relay" title="Cloudflare TURN Relay fallback ($0.05/GB egress)">
				TURN Relay
			</Badge>
		);
	}
	return (
		<Badge variant="neutral" data-rtc-transport="unknown">
			Connecting…
		</Badge>
	);
}

/**
 * RFC-005 Phase 3 & Workspace v2 `desktop-mode` viewport:
 * - Renders incoming H.264 `MediaStreamTrack` in `<video>`
 * - Defaults to `view_only`
 * - `admin`-only Take Control / Pause Run & Take Control / Hand Back & Continue (`rtc.control` `Human Input Lease`)
 * - Forwards keyboard & pointer events over `desktop-input/1` ONLY in `interactive` mode
 * - Explicit paste / Send Clipboard (`rtc.clipboard`), never passive clipboard sync
 * - On-demand full-frame or crop-region visual snapshot via `VisualPinOverlay` (`mode="region"`)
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
	hideToolbar = false,
	snapshotMode = false,
	onSnapshotModeChange,
	onCaptureSnapshot,
	onHandBackAndContinue,
	onDesktopStateChange,
	onControllerChange,
	controllerRef,
}: DesktopTabProps) {
	const [session, setSession] = useState<RtcSession | null>(null);
	const [clipboardText, setClipboardText] = useState("");
	const [clipboardStatus, setClipboardStatus] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const videoRef = useRef<HTMLVideoElement>(null);
	const busyRef = useRef(busy);
	busyRef.current = busy;
	const onHandBackRef = useRef(onHandBackAndContinue);
	onHandBackRef.current = onHandBackAndContinue;
	const onCaptureSnapshotRef = useRef(onCaptureSnapshot);
	onCaptureSnapshotRef.current = onCaptureSnapshot;
	const onSnapshotModeChangeRef = useRef(onSnapshotModeChange);
	onSnapshotModeChangeRef.current = onSnapshotModeChange;
	const onDesktopStateChangeRef = useRef(onDesktopStateChange);
	onDesktopStateChangeRef.current = onDesktopStateChange;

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
	const canControlRef = useRef(canControl);
	canControlRef.current = canControl;
	const interactiveRef = useRef(interactive);
	interactiveRef.current = interactive;

	const setControl = useCallback(
		async (mode: ControlMode, pauseRun = false) => {
			if (!session || !canControlRef.current || busyRef.current) return;
			setBusy(true);
			setActionError(null);
			try {
				await session.setControl(mode, { ...(pauseRun ? { pauseRun: true } : {}), ...(displayId ? { displayId } : {}) });
			} catch (cause) {
				setActionError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setBusy(false);
			}
		},
		[displayId, session],
	);

	const handBackAndContinue = useCallback(async () => {
		if (!session || !canControlRef.current || busyRef.current) return;
		setBusy(true);
		setActionError(null);
		try {
			await session.setControl("view_only", { ...(displayId ? { displayId } : {}) });
			onHandBackRef.current?.();
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	}, [displayId, session]);

	const sendClipboardText = useCallback(
		async (text: string) => {
			if (!session || !interactiveRef.current || !text) return;
			setBusy(true);
			setActionError(null);
			setClipboardStatus(null);
			try {
				await session.sendClipboard(text);
				setClipboardStatus("Sent to remote clipboard");
			} catch (cause) {
				setActionError(cause instanceof Error ? cause.message : String(cause));
				throw cause;
			} finally {
				setBusy(false);
			}
		},
		[session],
	);

	const sendClipboard = async () => {
		if (!clipboardText) return;
		try {
			await sendClipboardText(clipboardText);
			setClipboardText("");
		} catch {
			// Action error already recorded.
		}
	};

	const captureFrame = useCallback((rect?: NormalizedRect): string | null => {
		return captureElementRegionDataUrl(videoRef.current, rect, {
			mimeType: "image/jpeg",
			quality: 0.85,
			maxDimension: 1280,
		});
	}, []);

	// Expose live state to fused top strip & DesktopModeSidebar host.
	useEffect(() => {
		onDesktopStateChangeRef.current?.({
			state: snapshot.state,
			transport: snapshot.transport,
			desktopMode: snapshot.desktopMode,
			...(snapshot.desktopCapability ? { desktopCapability: snapshot.desktopCapability } : {}),
			leaseActive: snapshot.leaseActive,
			...(snapshot.leaseHolder ? { leaseHolder: snapshot.leaseHolder } : {}),
			canControl,
			interactive,
			busy,
			error: actionError ?? snapshot.error ?? null,
		});
	}, [
		actionError,
		busy,
		canControl,
		interactive,
		snapshot.desktopCapability,
		snapshot.desktopMode,
		snapshot.error,
		snapshot.leaseActive,
		snapshot.leaseHolder,
		snapshot.state,
		snapshot.transport,
	]);

	// Register imperative controller callbacks for fused top strip controls.
	useEffect(() => {
		const controller: DesktopController = {
			setControl,
			handBackAndContinue,
			sendClipboard: sendClipboardText,
			captureFrame,
		};
		if (controllerRef) controllerRef.current = controller;
		onControllerChange?.(controller);
		return () => {
			if (controllerRef && controllerRef.current === controller) controllerRef.current = null;
			onControllerChange?.(null);
		};
	}, [captureFrame, controllerRef, handBackAndContinue, onControllerChange, sendClipboardText, setControl]);

	const handleSelectRegion = useCallback(
		(rect: NormalizedRect, kind: "crop" | "full") => {
			const imageDataUrl = captureFrame(kind === "crop" ? rect : undefined);
			onCaptureSnapshotRef.current?.({
				node,
				nodeName,
				...(displayId ? { displayId } : {}),
				rect,
				kind,
				imageDataUrl,
				timestamp: Date.now(),
			});
			onSnapshotModeChangeRef.current?.(false);
		},
		[captureFrame, displayId, node, nodeName],
	);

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
		if (!session || !interactive || snapshotMode) return;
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
		if (!session || !interactive || snapshotMode) return;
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
			{!hideToolbar && (
				<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sidebar/70 px-3 py-1.5 text-meta">
					<Icon name="device" {...uiIcon(14)} className="shrink-0 text-muted" />
					<span className="font-medium">{nodeName} Desktop</span>
					<RtcTransportBadge transport={snapshot.transport} />
					<Badge variant={interactive ? "yellow" : "neutral"} data-desktop-mode-badge="">
						{interactive ? "Interactive Lease" : "View Only"}
					</Badge>
					<div className="ml-auto flex flex-wrap items-center gap-1.5">
						{isAdmin ? (
							!interactive ? (
								<>
									<Button
										type="button"
										variant="secondary"
										size="sm"
										className="px-2"
										disabled={!canControl || snapshot.state !== "connected" || busy}
										onClick={() => void setControl("interactive", false)}
										data-desktop-take-control=""
									>
										Take Control
									</Button>
									<Button
										type="button"
										variant="default"
										size="sm"
										className="px-2"
										disabled={!canControl || snapshot.state !== "connected" || busy}
										onClick={() => void setControl("interactive", true)}
										data-desktop-pause-take-control=""
									>
										Pause Run &amp; Take Control
									</Button>
								</>
							) : (
								<Button
									type="button"
									variant="default"
									size="sm"
									className="px-2"
									disabled={busy}
									onClick={() => void setControl("view_only", false)}
									data-desktop-hand-back=""
								>
									Hand Back to Agent
								</Button>
							)
						) : (
							<span className="text-meta text-subtle" data-desktop-admin-only="">
								Admin role required for interactive control
							</span>
						)}
					</div>
				</header>
			)}

			{interactive && !hideToolbar && (
				<div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-yellow-glyph/30 bg-yellow-glyph/10 px-3 py-1.5 text-meta" data-desktop-lease-banner="">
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
						<PlainInput
							type="text"
							value={clipboardText}
							onChange={(event) => setClipboardText(event.target.value)}
							placeholder="Paste text to send explicitly…"
							aria-label="Send clipboard text"
							className="h-6 w-48 rounded-xs border border-line-strong bg-page px-2 text-meta text-ink outline-none focus:border-blue-glyph"
							data-desktop-clipboard-input=""
						/>
						<Button
							type="submit"
							variant="secondary"
							size="xs"
							disabled={busy || !clipboardText}
							data-desktop-send-clipboard=""
						>
							Send Clipboard
						</Button>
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
				className={cn(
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
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-page/60 text-ui text-muted" data-desktop-status="">
						{!channel
							? `Connect to ${nodeName} to open Remote Desktop.`
							: snapshot.state === "opening" || snapshot.state === "connecting"
								? "Negotiating E2E-authenticated WebRTC desktop stream…"
								: `Session ${snapshot.state}`}
					</div>
				)}
				<VisualPinOverlay
					active={snapshotMode}
					mode="region"
					onSelectRegion={handleSelectRegion}
					onCancel={() => onSnapshotModeChange?.(false)}
					ariaLabel="Capture desktop snapshot or crop region"
				/>
			</div>
		</div>
	);
}
