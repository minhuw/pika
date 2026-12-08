import { type Dispatch, type MutableRefObject, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CodeEditorSelection } from "../../nodes/CodeEditor";
import type { ModeActivityMap } from "../../nodes/chrome/ModeArcSwitcher";
import type { NodesSnapshot, NodeView } from "../../nodes/client";
import { type AgentImage, sanitize } from "../../nodes/contract";
import { baseName } from "../../nodes/files";
import type { BrowserController, BrowserInspectPinPayload, BrowserLiveState } from "../../nodes/panes/BrowserTab";
import type { DesktopController, DesktopLiveState, DesktopSnapshotCapturePayload } from "../../nodes/panes/DesktopTab";
import type { BrowserConsoleError, BrowserPageItem, BrowserPinnedElement } from "../../nodes/workspace/BrowserModeSidebar";
import type { DesktopSidebarDisplay, DesktopSidebarSnapshot } from "../../nodes/workspace/DesktopModeSidebar";
import type { MajorMode } from "../../nodes/workspace/majorMode";
import type { ReviewComment } from "../../nodes/workspace/reviewComments";
import type { SurfaceContextChip } from "../../nodes/workspace/surfaceContext";
import type { AgentThreadActions } from "../../nodes/workspace/WorkspaceView";
import type { WorkspaceShellStore } from "./store";

export const INITIAL_BROWSER_LIVE_STATE: BrowserLiveState = {
	attached: false,
	mode: "view_only",
	url: "",
	title: "",
	leaseActive: false,
	busy: false,
	error: null,
	hasFrame: false,
};

export const INITIAL_DESKTOP_LIVE_STATE: DesktopLiveState = {
	state: "opening",
	transport: "unknown",
	desktopMode: "view_only",
	leaseActive: false,
	canControl: false,
	interactive: false,
	busy: false,
	error: null,
};

export const DEFAULT_DESKTOP_DISPLAYS: readonly DesktopSidebarDisplay[] = [{ id: "primary", label: "Display 1", active: true }];

const PINNED_KINDS_BY_MODE: Partial<Record<MajorMode, ReadonlySet<SurfaceContextChip["kind"]>>> = {
	code: new Set(["code-selection", "writing-range", "compile-error"]),
	writing: new Set(["code-selection", "writing-range", "compile-error"]),
	browser: new Set(["browser-pin", "compile-error"]),
	desktop: new Set(["desktop-frame"]),
};

function mimeFromDataUrl(dataUrl: string): string {
	const match = /^data:([^;,]+);base64,/i.exec(dataUrl);
	return match?.[1]?.trim().toLowerCase() || "image/jpeg";
}

function shortUrlLabel(rawUrl: string): string {
	const clean = rawUrl.trim().replace(/^https?:\/\//i, "");
	return clean.endsWith("/") && clean.indexOf("/") === clean.length - 1 ? clean.slice(0, -1) : clean || rawUrl.trim();
}

function buildChipImage(imageDataUrl: string | null | undefined, name: string) {
	return imageDataUrl ? { image: { mimeType: mimeFromDataUrl(imageDataUrl), data: imageDataUrl, name } } : {};
}

function buildBrowserPinChip(
	id: string,
	selector: string,
	opts: {
		url?: string;
		text?: string;
		box?: { x: number; y: number; width: number; height: number };
		imageDataUrl?: string | null;
	},
): SurfaceContextChip {
	return {
		id: `browser-pin:${id}`,
		kind: "browser-pin",
		label: `Pin · ${selector}`,
		...(opts.url ? { url: opts.url } : {}),
		selector,
		...(opts.text ? { snippet: opts.text } : {}),
		...(opts.box ? { box: opts.box } : {}),
		...buildChipImage(opts.imageDataUrl, `${selector}.jpg`),
		dismissible: true,
	};
}

function buildDesktopSnapshotChip(
	id: string,
	label: string,
	opts: { rect?: { x: number; y: number; width: number; height: number }; imageDataUrl?: string | null },
): SurfaceContextChip {
	return {
		id: `desktop-frame:${id}`,
		kind: "desktop-frame",
		label,
		...(opts.rect ? { box: opts.rect } : {}),
		...buildChipImage(opts.imageDataUrl, `${id}.jpg`),
		dismissible: true,
	};
}

/**
 * Manages studio surface-mode state across Code/Writing, Browser, and Desktop modes:
 * code selection & review comments, browser inspect pins & console errors, desktop displays & snapshots,
 * surface context chips for the Companion pane, and top-strip mode activity indicators.
 */
export function useSurfaceModes(params: {
	shell: WorkspaceShellStore;
	snapshot: NodesSnapshot;
	ready: NodeView | undefined;
	majorMode: MajorMode;
	companionOpen: boolean;
	changedFileCount: number;
	resolvedBoundAgentId: string | undefined;
	boundAgentRunning: boolean;
	agentActions: AgentThreadActions | undefined;
}) {
	const { shell, snapshot, ready, majorMode, companionOpen, changedFileCount, resolvedBoundAgentId, boundAgentRunning, agentActions } =
		params;

	const [codeSelection, setCodeSelection] = useState<CodeEditorSelection | null>(null);
	const [pinnedSurfaceChips, setPinnedSurfaceChips] = useState<SurfaceContextChip[]>([]);
	const [dismissedAutoChipKeys, setDismissedAutoChipKeys] = useState<ReadonlySet<string>>(() => new Set());
	const [reviewComments, setReviewComments] = useState<ReviewComment[]>([]);
	const [sendingReviewComments, setSendingReviewComments] = useState(false);

	const [browserLiveState, setBrowserLiveState] = useState<BrowserLiveState>(INITIAL_BROWSER_LIVE_STATE);
	const [browserPinMode, setBrowserPinMode] = useState(false);
	const [browserRecentPages, setBrowserRecentPages] = useState<BrowserPageItem[]>([]);
	const [browserPinnedElements, setBrowserPinnedElements] = useState<BrowserPinnedElement[]>([]);
	const [browserEventErrors, setBrowserEventErrors] = useState<BrowserConsoleError[]>([]);
	const browserPinImagesRef = useRef(new Map<string, string>());
	const browserControllerRef = useRef<BrowserController | null>(null);

	const [desktopNodeId, setDesktopNodeId] = useState<string | undefined>(undefined);
	const [desktopDisplayId, setDesktopDisplayId] = useState<string>("primary");
	const [desktopLiveState, setDesktopLiveState] = useState<DesktopLiveState>(INITIAL_DESKTOP_LIVE_STATE);
	const [desktopSnapshotMode, setDesktopSnapshotMode] = useState(false);
	const [desktopSnapshots, setDesktopSnapshots] = useState<DesktopSidebarSnapshot[]>([]);
	const desktopSnapshotImagesRef = useRef(new Map<string, string>());
	const desktopControllerRef = useRef<DesktopController | null>(null);

	// Track visited browser pages in `browser-mode` for `BrowserModeSidebar`.
	useEffect(() => {
		const url = browserLiveState.url.trim();
		if (!url) return;
		const title = browserLiveState.title.trim() || undefined;
		setBrowserRecentPages((prev) => {
			const filtered = prev.filter((item) => item.url !== url).map((item) => ({ ...item, active: false }));
			return [{ url, ...(title ? { title } : {}), active: true, visitedAt: Date.now() }, ...filtered].slice(0, 20);
		});
	}, [browserLiveState.url, browserLiveState.title]);

	const pushBrowserConsoleError = useCallback((rawMessage: string, source?: string, line?: number) => {
		setBrowserEventErrors((prev) =>
			[
				{
					id: `bc-${Date.now()}-${prev.length}`,
					message: sanitize(rawMessage),
					...(source ? { source: sanitize(source) } : {}),
					...(line !== undefined ? { line } : {}),
					timestamp: Date.now(),
				},
				...prev,
			].slice(0, 50),
		);
	}, []);

	const sendToBoundAgent = useCallback(
		async (message: string, images?: AgentImage[]) => {
			if (!message.trim()) return;
			if (majorMode !== "agent" && !companionOpen) {
				shell.setLayout({ companionOpen: true });
			}
			if (!ready || !resolvedBoundAgentId || !agentActions) return;
			try {
				await agentActions.command(resolvedBoundAgentId, {
					type: boundAgentRunning ? "follow_up" : "prompt",
					message,
					...(images && images.length > 0 ? { images } : {}),
				});
			} catch (error) {
				shell.reportActionError(error);
				throw error;
			}
		},
		[agentActions, boundAgentRunning, companionOpen, majorMode, ready, resolvedBoundAgentId, shell],
	);

	const handleSendReviewComments = useCallback(
		async (prompt: string) => {
			if (!prompt.trim() || sendingReviewComments) return;
			setSendingReviewComments(true);
			try {
				await sendToBoundAgent(prompt);
				setReviewComments([]);
			} finally {
				setSendingReviewComments(false);
			}
		},
		[sendToBoundAgent, sendingReviewComments],
	);

	const pinSurfaceChip = useCallback(
		(chip: SurfaceContextChip) => {
			setPinnedSurfaceChips((prev) => [...prev.filter((item) => item.id !== chip.id), chip]);
			if (!companionOpen) shell.setLayout({ companionOpen: true });
		},
		[companionOpen, shell],
	);

	const handleBrowserInspectPin = useCallback(
		(payload: BrowserInspectPinPayload) => {
			const selector =
				payload.result.selector?.trim() ||
				(payload.result.tagName
					? payload.result.tagName.toLowerCase()
					: `point(${payload.point.x.toFixed(2)},${payload.point.y.toFixed(2)})`);
			const pinId = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
			const pin: BrowserPinnedElement = {
				id: pinId,
				selector,
				...(payload.result.text ? { text: payload.result.text } : {}),
				...(payload.result.tagName ? { tagName: payload.result.tagName } : {}),
				...(payload.result.ariaLabel ? { ariaLabel: payload.result.ariaLabel } : {}),
				...(payload.result.box ? { box: payload.result.box } : {}),
			};
			if (payload.imageDataUrl) browserPinImagesRef.current.set(pinId, payload.imageDataUrl);
			setBrowserPinnedElements((prev) => [pin, ...prev].slice(0, 30));
			pinSurfaceChip(
				buildBrowserPinChip(pinId, selector, {
					url: payload.url,
					text: payload.result.text,
					box: payload.result.box,
					imageDataUrl: payload.imageDataUrl,
				}),
			);
		},
		[pinSurfaceChip],
	);

	const handleSelectBrowserPin = useCallback(
		(pin: BrowserPinnedElement) => {
			pinSurfaceChip(
				buildBrowserPinChip(pin.id, pin.selector, {
					url: browserLiveState.url,
					text: pin.text,
					box: pin.box,
					imageDataUrl: browserPinImagesRef.current.get(pin.id),
				}),
			);
		},
		[browserLiveState.url, pinSurfaceChip],
	);

	const removeCapturedItem = useCallback(
		<T extends { id: string }>(
			imagesRef: MutableRefObject<Map<string, string>>,
			setItems: Dispatch<SetStateAction<T[]>>,
			chipPrefix: string,
			id: string,
		) => {
			imagesRef.current.delete(id);
			setItems((prev) => prev.filter((item) => item.id !== id));
			setPinnedSurfaceChips((prev) => prev.filter((item) => item.id !== `${chipPrefix}:${id}`));
		},
		[],
	);

	const handleRemoveBrowserPin = useCallback(
		(id: string) => removeCapturedItem(browserPinImagesRef, setBrowserPinnedElements, "browser-pin", id),
		[removeCapturedItem],
	);

	const handleBrowserHandBackAndContinue = useCallback(() => {
		void sendToBoundAgent("Handed browser control back — please continue.");
	}, [sendToBoundAgent]);

	const handleBrowserAskError = useCallback(
		(err: BrowserConsoleError) => {
			const loc = err.source ? (err.line !== undefined ? `${err.source}:${err.line}` : err.source) : undefined;
			const detail = loc ? `${err.message} (${loc})` : err.message;
			if (ready && resolvedBoundAgentId && agentActions) {
				void sendToBoundAgent(`Please investigate this browser console error:\n\n${detail}`);
				return;
			}
			pinSurfaceChip({
				id: `browser-error:${err.id ?? err.message}`,
				kind: "compile-error",
				label: `Console · ${err.message}`,
				...(err.source ? { file: err.source } : {}),
				...(err.line !== undefined ? { startLine: err.line } : {}),
				snippet: detail,
				dismissible: true,
			});
		},
		[agentActions, pinSurfaceChip, ready, resolvedBoundAgentId, sendToBoundAgent],
	);

	const handleDesktopCaptureSnapshot = useCallback(
		(payload: DesktopSnapshotCapturePayload) => {
			const snapId = `snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
			const label = payload.kind === "crop" ? `Desktop crop (${payload.rect.x.toFixed(2)},${payload.rect.y.toFixed(2)})` : "Desktop frame";
			const snapshotItem: DesktopSidebarSnapshot = { id: snapId, label, timestamp: payload.timestamp, rect: payload.rect };
			if (payload.imageDataUrl) desktopSnapshotImagesRef.current.set(snapId, payload.imageDataUrl);
			setDesktopSnapshots((prev) => [snapshotItem, ...prev].slice(0, 30));
			pinSurfaceChip(buildDesktopSnapshotChip(snapId, label, { rect: payload.rect, imageDataUrl: payload.imageDataUrl }));
		},
		[pinSurfaceChip],
	);

	const handleSelectDesktopSnapshot = useCallback(
		(snap: DesktopSidebarSnapshot) => {
			pinSurfaceChip(
				buildDesktopSnapshotChip(snap.id, snap.label, {
					rect: snap.rect,
					imageDataUrl: desktopSnapshotImagesRef.current.get(snap.id),
				}),
			);
		},
		[pinSurfaceChip],
	);

	const handleRemoveDesktopSnapshot = useCallback(
		(id: string) => removeCapturedItem(desktopSnapshotImagesRef, setDesktopSnapshots, "desktop-frame", id),
		[removeCapturedItem],
	);

	const handleDesktopHandBackAndContinue = useCallback(() => {
		void sendToBoundAgent("Handed desktop control back — please continue.");
	}, [sendToBoundAgent]);

	const activeDesktopNodeId = desktopNodeId ?? ready?.info.id ?? snapshot.nodes[0]?.info.id;
	const activeDesktopNodeView = activeDesktopNodeId ? snapshot.nodes.find((item) => item.info.id === activeDesktopNodeId) : undefined;
	const activeDesktopNodeName = activeDesktopNodeView?.info.name ?? ready?.info.name ?? "Desktop";
	const activeDesktopDisplay = DEFAULT_DESKTOP_DISPLAYS.find((item) => item.id === desktopDisplayId) ?? DEFAULT_DESKTOP_DISPLAYS[0]!;

	const browserConsoleErrors = useMemo(() => {
		const out: BrowserConsoleError[] = [...browserEventErrors];
		if (browserLiveState.error) {
			out.unshift({ id: "browser-stream-error", message: browserLiveState.error });
		}
		return out;
	}, [browserEventErrors, browserLiveState.error]);

	const activeSurfaceChips: readonly SurfaceContextChip[] = useMemo(() => {
		const chips: SurfaceContextChip[] = [];
		const kinds = PINNED_KINDS_BY_MODE[majorMode];
		if (!kinds) return chips;
		if ((majorMode === "code" || majorMode === "writing") && codeSelection) {
			const label =
				codeSelection.endLine > codeSelection.startLine
					? `${baseName(codeSelection.path)}:L${codeSelection.startLine}-${codeSelection.endLine}`
					: `${baseName(codeSelection.path)}:L${codeSelection.startLine}`;
			chips.push({
				id: "code-selection",
				kind: "code-selection",
				label,
				file: codeSelection.path,
				startLine: codeSelection.startLine,
				endLine: codeSelection.endLine,
				snippet: codeSelection.snippet,
				dismissible: true,
			});
		} else if (majorMode === "browser") {
			const url = browserLiveState.url.trim();
			const autoId = url ? `browser-url:${url}` : "";
			if (url && !dismissedAutoChipKeys.has(autoId)) {
				chips.push({ id: autoId, kind: "browser-url", label: shortUrlLabel(url), url, dismissible: true });
			}
		} else if (majorMode === "desktop" && activeDesktopNodeId) {
			const autoId = `desktop-display:${activeDesktopNodeId}:${activeDesktopDisplay.id}`;
			if (!dismissedAutoChipKeys.has(autoId)) {
				chips.push({
					id: autoId,
					kind: "desktop-display",
					label: `${activeDesktopNodeName} · ${activeDesktopDisplay.label}`,
					dismissible: true,
				});
			}
		}
		for (const chip of pinnedSurfaceChips) {
			if (kinds.has(chip.kind)) chips.push(chip);
		}
		return chips;
	}, [
		activeDesktopDisplay.id,
		activeDesktopDisplay.label,
		activeDesktopNodeId,
		activeDesktopNodeName,
		browserLiveState.url,
		codeSelection,
		dismissedAutoChipKeys,
		majorMode,
		pinnedSurfaceChips,
	]);

	const dismissSurfaceChip = useCallback((id: string) => {
		if (id === "code-selection") {
			setCodeSelection(null);
			return;
		}
		if (id.startsWith("browser-url:") || id.startsWith("desktop-display:")) {
			setDismissedAutoChipKeys((current) => {
				const next = new Set(current);
				next.add(id);
				return next;
			});
			return;
		}
		setPinnedSurfaceChips((current) => current.filter((chip) => chip.id !== id));
	}, []);

	const modeActivity: ModeActivityMap = useMemo(
		() => ({
			code: { active: changedFileCount > 0, tone: "warn" },
			browser: { active: browserLiveState.attached || browserLiveState.leaseActive, tone: "accent" },
			desktop: { active: desktopLiveState.state === "connected", tone: "ok" },
		}),
		[browserLiveState.attached, browserLiveState.leaseActive, changedFileCount, desktopLiveState.state],
	);

	return {
		codeSelection,
		setCodeSelection,
		reviewComments,
		setReviewComments,
		sendingReviewComments,
		handleSendReviewComments,
		browserLiveState,
		setBrowserLiveState,
		browserPinMode,
		setBrowserPinMode,
		browserRecentPages,
		browserPinnedElements,
		browserConsoleErrors,
		browserControllerRef,
		pushBrowserConsoleError,
		handleBrowserInspectPin,
		handleSelectBrowserPin,
		handleRemoveBrowserPin,
		handleBrowserHandBackAndContinue,
		handleBrowserAskError,
		desktopNodeId,
		setDesktopNodeId,
		desktopDisplayId,
		setDesktopDisplayId,
		desktopLiveState,
		setDesktopLiveState,
		desktopSnapshotMode,
		setDesktopSnapshotMode,
		desktopSnapshots,
		desktopControllerRef,
		handleDesktopCaptureSnapshot,
		handleSelectDesktopSnapshot,
		handleRemoveDesktopSnapshot,
		handleDesktopHandBackAndContinue,
		activeDesktopNodeId,
		activeDesktopNodeName,
		activeDesktopDisplay,
		activeSurfaceChips,
		dismissSurfaceChip,
		modeActivity,
	};
}
