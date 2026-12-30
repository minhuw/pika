import {
	useCallback,
	useEffect,
	useRef,
	useState,
	type KeyboardEvent,
	type MouseEvent,
	type MutableRefObject,
	type ReactNode,
	type WheelEvent,
} from "react";
import { PlainInput } from "../../components/PlainField";
import { Icon, uiIcon } from "../../components/icons";
import { Badge, Button, Callout, cn } from "../../components/ui";
import type { NodeChannel } from "../channel";
import { sanitize, type BrowserInputEvent, type BrowserInspectResult, type ControlMode } from "../contract";
import {
	captureElementRegionDataUrl,
	VisualPinOverlay,
	type NormalizedPoint,
	type NormalizedRect,
} from "./VisualPinOverlay";

export interface BrowserLiveState {
	attached: boolean;
	mode: ControlMode;
	url: string;
	title: string;
	leaseActive: boolean;
	leaseHolder?: string;
	busy: boolean;
	error: string | null;
	hasFrame: boolean;
}

export interface BrowserController {
	navigate: (action: "goto" | "back" | "forward" | "reload", nextUrl?: string) => void;
	setControl: (nextMode: ControlMode, pauseRun?: boolean) => Promise<void>;
	handBackAndContinue: () => Promise<void>;
	captureFrame: (rect?: NormalizedRect) => string | null;
}

export interface BrowserInspectPinPayload {
	point: NormalizedPoint;
	result: BrowserInspectResult;
	url: string;
	title: string;
	imageDataUrl: string | null;
}

export interface BrowserTabProps {
	node: string;
	nodeName: string;
	agentId: string;
	channel?: NodeChannel;
	/** Optional opportunistic `pika-browser/1` DataChannel when Plane 2 is already open. */
	dataChannel?: RTCDataChannel;
	/** Whether an agent turn is currently running (shows Pause Run & Take Control). */
	agentRunning?: boolean;
	/** Hide the internal toolbar when hosted inside `browser-mode`'s fused 40 px top strip. */
	hideToolbar?: boolean;
	/** Whether visual point-pin inspection overlay (`VisualPinOverlay`) is active. */
	pinMode?: boolean;
	onPinModeChange?: (active: boolean) => void;
	/** Fired after clicking in `pinMode`, calling `browser.inspect`, and capturing a cropped thumbnail. */
	onInspectPin?: (pin: BrowserInspectPinPayload) => void;
	/** Fired after releasing an interactive lease via `Hand Back & Continue`. */
	onHandBackAndContinue?: () => void;
	/** Reports live browser state (url, title, lease mode, busy, etc.) to a fused studio top strip & sidebar. */
	onBrowserStateChange?: (state: BrowserLiveState) => void;
	/** Registers imperative navigation / lease control callbacks for a fused studio top strip. */
	onControllerChange?: (controller: BrowserController | null) => void;
	/** Optional mutable ref receiving the live `BrowserController`. */
	controllerRef?: MutableRefObject<BrowserController | null>;
}

interface FrameState {
	seq: number;
	mimeType: "image/jpeg" | "image/png" | "image/webp";
	data: string;
	width: number;
	height: number;
	timestamp: number;
}

function eventModifiers(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
	return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

function NavSvg({ children }: { children: ReactNode }) {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.6}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			className="shrink-0"
		>
			{children}
		</svg>
	);
}

function paddedInspectRect(point: NormalizedPoint, box?: BrowserInspectResult["box"]): NormalizedRect {
	if (box && Number.isFinite(box.width) && Number.isFinite(box.height) && box.width > 0 && box.height > 0) {
		const pad = 0.02;
		const x = Math.max(0, Math.min(1, box.x - pad));
		const y = Math.max(0, Math.min(1, box.y - pad));
		const x2 = Math.max(x, Math.min(1, box.x + box.width + pad));
		const y2 = Math.max(y, Math.min(1, box.y + box.height + pad));
		return { x, y, width: Math.max(0.01, x2 - x), height: Math.max(0.01, y2 - y) };
	}
	const half = 0.12;
	const x = Math.max(0, Math.min(1 - half * 2, point.x - half));
	const y = Math.max(0, Math.min(1 - half * 2, point.y - half));
	return { x, y, width: Math.min(half * 2, 1 - x), height: Math.min(half * 2, 1 - y) };
}

/**
 * RFC-005 Phase 1 & Workspace v2 `browser-mode` viewport:
 * Zero-display CDP `BrowserTab` over Plane 1 `NodeSocket` (`<= 12 fps`) with opportunistic `pika-browser/1`
 * DataChannel upgrade, `Human Browser Lease` takeover, `Hand Back & Continue`, and visual DOM pinning via
 * `VisualPinOverlay` + `browser.inspect`. Always opens in `view_only` mode (`0` pointer/keyboard forwarding
 * until explicit Take Control).
 */
export function BrowserTab({
	nodeName,
	agentId,
	channel,
	dataChannel,
	agentRunning = false,
	hideToolbar = false,
	pinMode = false,
	onPinModeChange,
	onInspectPin,
	onHandBackAndContinue,
	onBrowserStateChange,
	onControllerChange,
	controllerRef,
}: BrowserTabProps) {
	const [mode, setMode] = useState<ControlMode>("view_only");
	const [attached, setAttached] = useState(false);
	const [url, setUrl] = useState("");
	const [urlDraft, setUrlDraft] = useState("");
	const [title, setTitle] = useState("");
	const [frame, setFrame] = useState<FrameState | null>(null);
	const [leaseActive, setLeaseActive] = useState(false);
	const [leaseHolder, setLeaseHolder] = useState<string | undefined>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const imgRef = useRef<HTMLImageElement>(null);
	const modeRef = useRef<ControlMode>(mode);
	modeRef.current = mode;
	const busyRef = useRef(busy);
	busyRef.current = busy;
	const urlRef = useRef(url);
	urlRef.current = url;
	const titleRef = useRef(title);
	titleRef.current = title;
	const frameRef = useRef(frame);
	frameRef.current = frame;
	const onHandBackRef = useRef(onHandBackAndContinue);
	onHandBackRef.current = onHandBackAndContinue;
	const onInspectPinRef = useRef(onInspectPin);
	onInspectPinRef.current = onInspectPin;
	const onPinModeChangeRef = useRef(onPinModeChange);
	onPinModeChangeRef.current = onPinModeChange;
	const onBrowserStateChangeRef = useRef(onBrowserStateChange);
	onBrowserStateChangeRef.current = onBrowserStateChange;

	const sendAck = useCallback(
		(frameSeq: number) => {
			if (dataChannel && dataChannel.readyState === "open") {
				try {
					dataChannel.send(JSON.stringify({ type: "browser.ack", agentId, frameSeq }));
					return;
				} catch {
					// Fall back to Plane 1 ack.
				}
			}
			void channel?.notify({ type: "browser.ack", agentId, frameSeq }).catch(() => {});
		},
		[agentId, channel, dataChannel],
	);

	const sendInput = useCallback(
		(event: BrowserInputEvent) => {
			if (modeRef.current !== "interactive" || !channel) return;
			if (dataChannel && dataChannel.readyState === "open") {
				try {
					dataChannel.send(JSON.stringify({ type: "browser.input", agentId, event }));
					return;
				} catch {
					// Fall back to Plane 1 input.
				}
			}
			void channel.notify({ type: "browser.input", agentId, event }).catch(() => {});
		},
		[agentId, channel, dataChannel],
	);

	// Attach on mount, detach on unmount. Always starts in view_only.
	useEffect(() => {
		if (!channel) return;
		let cancelled = false;
		setError(null);
		setMode("view_only");
		channel
			.request("browser.attach", { agentId, maxWidth: 1280, maxHeight: 800, quality: 75 })
			.then((res) => {
				if (cancelled) return;
				setAttached(res.attached);
				setMode(res.mode ?? "view_only");
				setLeaseActive(Boolean(res.leaseActive));
				if (res.url) {
					setUrl(sanitize(res.url));
					setUrlDraft(sanitize(res.url));
				}
				if (res.title) setTitle(sanitize(res.title));
			})
			.catch((cause: unknown) => {
				if (cancelled) return;
				setError(cause instanceof Error ? cause.message : String(cause));
			});

		const offEvents = channel.onEvent((event) => {
			if (event.type === "browser.frame" && event.agentId === agentId) {
				setFrame({
					seq: event.frameSeq,
					mimeType: event.mimeType,
					data: event.data,
					width: event.width,
					height: event.height,
					timestamp: event.timestamp,
				});
				if (event.url) {
					const cleanUrl = sanitize(event.url);
					setUrl(cleanUrl);
					setUrlDraft((prev) => (prev === "" ? cleanUrl : prev));
				}
				if (event.title) setTitle(sanitize(event.title));
				sendAck(event.frameSeq);
			} else if (event.type === "browser.lease_state" && event.agentId === agentId) {
				setMode(event.mode);
				setLeaseActive(event.active);
				setLeaseHolder(event.holderLabel ? sanitize(event.holderLabel) : undefined);
			}
		});

		return () => {
			cancelled = true;
			offEvents();
			void channel.request("browser.detach", { agentId }).catch(() => {});
		};
	}, [agentId, channel, sendAck]);

	// Opportunistic `pika-browser/1` DataChannel frame receiver.
	useEffect(() => {
		if (!dataChannel) return;
		const onMessage = (msg: MessageEvent) => {
			if (typeof msg.data !== "string") return;
			try {
				const parsed = JSON.parse(msg.data) as Record<string, unknown>;
				if (
					parsed.type === "browser.frame" &&
					parsed.agentId === agentId &&
					typeof parsed.frameSeq === "number" &&
					typeof parsed.data === "string" &&
					typeof parsed.width === "number" &&
					typeof parsed.height === "number"
				) {
					setFrame({
						seq: parsed.frameSeq,
						mimeType: (parsed.mimeType as FrameState["mimeType"]) ?? "image/jpeg",
						data: parsed.data,
						width: parsed.width,
						height: parsed.height,
						timestamp: typeof parsed.timestamp === "number" ? parsed.timestamp : Date.now(),
					});
					sendAck(parsed.frameSeq);
				}
			} catch {
				// Ignore malformed DataChannel frame.
			}
		};
		dataChannel.addEventListener("message", onMessage);
		return () => dataChannel.removeEventListener("message", onMessage);
	}, [agentId, dataChannel, sendAck]);

	const setControl = useCallback(
		async (nextMode: ControlMode, pauseRun = false) => {
			if (!channel || busyRef.current) return;
			setBusy(true);
			setError(null);
			try {
				const res = await channel.request("browser.control", {
					agentId,
					mode: nextMode,
					...(pauseRun ? { pauseRun: true } : {}),
				});
				setMode(res.mode);
				setLeaseActive(res.mode === "interactive");
				setLeaseHolder(res.leaseHolder);
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				setBusy(false);
			}
		},
		[agentId, channel],
	);

	const handBackAndContinue = useCallback(async () => {
		if (!channel || busyRef.current) return;
		setBusy(true);
		setError(null);
		try {
			const res = await channel.request("browser.control", {
				agentId,
				mode: "view_only",
			});
			setMode(res.mode);
			setLeaseActive(res.mode === "interactive");
			setLeaseHolder(res.leaseHolder);
			if (res.mode === "view_only") {
				onHandBackRef.current?.();
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setBusy(false);
		}
	}, [agentId, channel]);

	const navigateUrl = useCallback(
		(action: "goto" | "back" | "forward" | "reload", nextUrl?: string) => {
			if (modeRef.current !== "interactive") return;
			sendInput({ kind: "navigate", action, ...(nextUrl ? { url: nextUrl } : {}) });
		},
		[sendInput],
	);

	const captureFrame = useCallback((rect?: NormalizedRect): string | null => {
		const captured = captureElementRegionDataUrl(imgRef.current, rect, {
			mimeType: "image/jpeg",
			quality: 0.85,
			maxDimension: 960,
		});
		if (captured) return captured;
		const currentFrame = frameRef.current;
		return currentFrame ? `data:${currentFrame.mimeType};base64,${currentFrame.data}` : null;
	}, []);

	// Expose live state to fused top strip / sidebar host.
	const hasFrame = frame !== null;
	useEffect(() => {
		onBrowserStateChangeRef.current?.({
			attached,
			mode,
			url,
			title,
			leaseActive,
			...(leaseHolder ? { leaseHolder } : {}),
			busy,
			error,
			hasFrame,
		});
	}, [attached, busy, error, hasFrame, leaseActive, leaseHolder, mode, title, url]);

	// Register imperative controller callbacks for fused top strip controls.
	useEffect(() => {
		const controller: BrowserController = {
			navigate: navigateUrl,
			setControl,
			handBackAndContinue,
			captureFrame,
		};
		if (controllerRef) controllerRef.current = controller;
		onControllerChange?.(controller);
		return () => {
			if (controllerRef && controllerRef.current === controller) controllerRef.current = null;
			onControllerChange?.(null);
		};
	}, [captureFrame, controllerRef, handBackAndContinue, navigateUrl, onControllerChange, setControl]);

	const handlePinPoint = useCallback(
		async (point: NormalizedPoint) => {
			if (!channel) {
				onPinModeChangeRef.current?.(false);
				return;
			}
			setError(null);
			try {
				const result = await channel.request("browser.inspect", {
					agentId,
					x: point.x,
					y: point.y,
				});
				const cropRect = paddedInspectRect(point, result.box);
				const imageDataUrl = captureFrame(cropRect);
				onInspectPinRef.current?.({
					point,
					result,
					url: urlRef.current,
					title: titleRef.current,
					imageDataUrl,
				});
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
			} finally {
				onPinModeChangeRef.current?.(false);
			}
		},
		[agentId, captureFrame, channel],
	);

	const toRemoteCoords = (event: MouseEvent<HTMLDivElement>): { x: number; y: number } | undefined => {
		const img = imgRef.current;
		if (!img || !frame) return undefined;
		const rect = img.getBoundingClientRect();
		if (rect.width <= 0 || rect.height <= 0) return undefined;
		const x = Math.max(0, Math.min(frame.width, Math.round(((event.clientX - rect.left) / rect.width) * frame.width)));
		const y = Math.max(0, Math.min(frame.height, Math.round(((event.clientY - rect.top) / rect.height) * frame.height)));
		return { x, y };
	};

	const mouseButton = (button: number): "left" | "middle" | "right" => (button === 1 ? "middle" : button === 2 ? "right" : "left");

	const handlePointer = (action: "move" | "down" | "up" | "click", event: MouseEvent<HTMLDivElement>) => {
		if (mode !== "interactive" || pinMode) return;
		const coords = toRemoteCoords(event);
		if (!coords) return;
		sendInput({
			kind: "mouse",
			action,
			x: coords.x,
			y: coords.y,
			button: mouseButton(event.button),
			clickCount: event.detail || 1,
			modifiers: eventModifiers(event),
		});
	};

	const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
		if (mode !== "interactive" || pinMode) return;
		const coords = toRemoteCoords(event);
		if (!coords) return;
		sendInput({
			kind: "wheel",
			x: coords.x,
			y: coords.y,
			deltaX: event.deltaX,
			deltaY: event.deltaY,
			modifiers: eventModifiers(event),
		});
	};

	const handleKey = (action: "down" | "up", event: KeyboardEvent<HTMLDivElement>) => {
		if (mode !== "interactive" || pinMode) return;
		event.preventDefault();
		sendInput({
			kind: "key",
			action,
			key: event.key,
			code: event.code,
			...(action === "down" && event.key.length === 1 ? { text: event.key } : {}),
			modifiers: eventModifiers(event),
		});
	};

	const interactive = mode === "interactive";

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-page text-ink" data-browser-tab={agentId} data-control-mode={mode}>
			{!hideToolbar && (
				<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-sidebar/70 px-3 py-1.5 text-meta">
					<Icon name="globe" {...uiIcon(14)} className="shrink-0 text-muted" />
					<span className="max-w-[180px] truncate font-medium" title={title || url || "Browser"}>
						{title || "Agent Browser"}
					</span>
					<Badge variant={interactive ? "yellow" : "neutral"} data-browser-mode-badge="">
						{interactive ? "Interactive Lease" : "View Only"}
					</Badge>
					{dataChannel?.readyState === "open" && <Badge variant="green">pika-browser/1</Badge>}
					<form
						className="flex min-w-[160px] flex-1 items-center gap-1"
						onSubmit={(event) => {
							event.preventDefault();
							if (interactive && urlDraft.trim()) navigateUrl("goto", urlDraft.trim());
						}}
					>
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="px-1.5"
							disabled={!interactive}
							onClick={() => navigateUrl("back")}
							aria-label="Back"
						>
							<NavSvg>
								<path d="M19 12H5M11 18l-6-6 6-6" />
							</NavSvg>
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="px-1.5"
							disabled={!interactive}
							onClick={() => navigateUrl("forward")}
							aria-label="Forward"
						>
							<NavSvg>
								<path d="M5 12h14M13 6l6 6-6 6" />
							</NavSvg>
						</Button>
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="px-1.5"
							disabled={!interactive}
							onClick={() => navigateUrl("reload")}
							aria-label="Reload"
						>
							<NavSvg>
								<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
								<path d="M21 3v5h-5" />
							</NavSvg>
						</Button>
						<PlainInput
							type="url"
							value={urlDraft || url}
							readOnly={!interactive}
							onChange={(event) => setUrlDraft(event.target.value)}
							placeholder="about:blank"
							aria-label="Browser URL"
							className="h-6 min-w-0 flex-1 rounded-xs border border-line bg-page px-2 font-mono text-meta text-ink outline-none focus:border-blue-glyph"
							data-browser-url=""
						/>
					</form>
					<div className="flex shrink-0 items-center gap-1.5">
						{!interactive ? (
							<>
								<Button
									type="button"
									variant="secondary"
									size="sm"
									className="px-2"
									disabled={!channel || busy}
									onClick={() => void setControl("interactive", false)}
									data-browser-take-control=""
								>
									Take Control
								</Button>
								<Button
									type="button"
									variant="default"
									size="sm"
									className="px-2"
									disabled={!channel || busy}
									onClick={() => void setControl("interactive", true)}
									title={agentRunning ? "Pause active agent turn and acquire Human Browser Lease" : "Pause run and take control"}
									data-browser-pause-take-control=""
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
								disabled={!channel || busy}
								onClick={() => void setControl("view_only", false)}
								data-browser-hand-back=""
							>
								Hand Back to Agent
							</Button>
						)}
					</div>
				</header>
			)}

			{interactive && !hideToolbar && (
				<div className="shrink-0 border-b border-yellow-glyph/30 bg-yellow-glyph/10 px-3 py-1 text-meta text-ink" data-browser-lease-banner="">
					Human Browser Lease active: all agent_browser observation and mutations are paused so credentials and 2FA codes stay out of transcripts.
				</div>
			)}

			{!interactive && leaseActive && leaseHolder && (
				<div className="shrink-0 border-b border-line bg-soft px-3 py-1 text-meta text-muted">
					Interactive lease currently held by {leaseHolder}.
				</div>
			)}

			{error && (
				<div className="shrink-0 p-3">
					<Callout tone="red" title="Browser stream error">
						{error}
					</Callout>
				</div>
			)}

			<div
				tabIndex={interactive ? 0 : -1}
				className={cn(
					"relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-soft/60 p-3 outline-none",
					interactive && "ring-1 ring-inset ring-yellow-glyph/40",
				)}
				onMouseDown={(e) => handlePointer("down", e)}
				onMouseUp={(e) => handlePointer("up", e)}
				onClick={(e) => handlePointer("click", e)}
				onWheel={handleWheel}
				onKeyDown={(e) => handleKey("down", e)}
				onKeyUp={(e) => handleKey("up", e)}
				data-browser-viewport=""
			>
				{frame ? (
					<div className="relative inline-flex max-h-full max-w-full">
						<img
							ref={imgRef}
							src={`data:${frame.mimeType};base64,${frame.data}`}
							alt={title ? `Browser view: ${title}` : "Agent browser screencast"}
							className="max-h-full max-w-full rounded-xs border border-line bg-page shadow-sm select-none"
							draggable={false}
							data-browser-frame={frame.seq}
						/>
						<VisualPinOverlay
							active={pinMode}
							mode="point"
							onPinPoint={(point) => void handlePinPoint(point)}
							onCancel={() => onPinModeChange?.(false)}
							ariaLabel="Pin browser element"
						/>
					</div>
				) : (
					<>
						<div className="text-center text-ui text-muted" data-browser-waiting="">
							{!channel
								? `Connect to ${nodeName} to view the agent browser.`
								: attached
									? "Waiting for screencast frames from agent-browser…"
									: "Attaching to agent-browser CDP session…"}
						</div>
						<VisualPinOverlay
							active={pinMode}
							mode="point"
							onPinPoint={(point) => void handlePinPoint(point)}
							onCancel={() => onPinModeChange?.(false)}
							ariaLabel="Pin browser element"
						/>
					</>
				)}
			</div>
		</div>
	);
}
