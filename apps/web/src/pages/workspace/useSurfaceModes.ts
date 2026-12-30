import {
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { isPhoneViewport } from "../../lib/phone";
import type { CodeEditorSelection } from "../../nodes/CodeEditor";
import type { ModeActivityMap } from "../../nodes/chrome/ModeArcSwitcher";
import type { NodesSnapshot, NodeView } from "../../nodes/client";
import { type AgentImage, sanitize } from "../../nodes/contract";
import type { NodeFiles } from "../../nodes/files";
import { createMemoryMessageDrafts, type DraftPlace, useMessageDrafts } from "../../nodes/message-drafts";
import type { BrowserController, BrowserInspectPinPayload, BrowserLiveState } from "../../nodes/panes/BrowserTab";
import type { DesktopController, DesktopLiveState, DesktopSnapshotCapturePayload } from "../../nodes/panes/DesktopTab";
import type { BrowserConsoleError, BrowserPageItem, BrowserPinnedElement } from "../../nodes/workspace/BrowserModeSidebar";
import type { DesktopSidebarDisplay, DesktopSidebarSnapshot } from "../../nodes/workspace/DesktopModeSidebar";
import { fileChip, liveFileChip } from "../../nodes/workspace/fileReview";
import type { MajorMode, ShellDomain } from "../../nodes/workspace/majorMode";
import type { ReviewComment } from "../../nodes/workspace/reviewComments";
import {
	buildCodeSelectionChip,
	type CodeContextSelection,
	focusActiveChatComposer,
	type SurfaceContextChip,
} from "../../nodes/workspace/surfaceContext";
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

const NO_PLACE: DraftPlace = { node: "", conversation: "" };

export const MAX_BROWSER_PINS = 30;
export const MAX_DESKTOP_SNAPSHOTS = 30;
export const MAX_PINNED_SURFACE_CHIPS = 24;
export const MAX_DISMISSED_AUTO_CHIPS = 100;

function pruneMapByKeys(map: Map<string, string>, keepIds: ReadonlySet<string>): void {
	if (map.size === 0) return;
	for (const key of map.keys()) {
		if (!keepIds.has(key)) map.delete(key);
	}
}

function capInsertionOrderMap(map: Map<string, string>, maxSize: number): void {
	while (map.size > maxSize) {
		const oldest = map.keys().next().value;
		if (oldest === undefined) break;
		map.delete(oldest);
	}
}

const PINNED_KINDS_BY_MODE: Partial<Record<MajorMode, ReadonlySet<SurfaceContextChip["kind"]>>> = {
	agent: new Set(["code-selection", "writing-range", "compile-error", "browser-pin", "desktop-frame", "document-selection"]),
	code: new Set(["code-selection", "writing-range", "compile-error"]),
	writing: new Set(["code-selection", "writing-range", "compile-error"]),
	browser: new Set(["browser-pin", "compile-error"]),
	desktop: new Set(["desktop-frame"]),
};

const PINNED_KINDS_IN_DOCUMENTS: ReadonlySet<SurfaceContextChip["kind"]> = new Set(["document-selection"]);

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
	files?: NodeFiles | undefined;
	draft?: boolean;
	snapshot: NodesSnapshot;
	ready: NodeView | undefined;
	domain: ShellDomain;
	majorMode: MajorMode;
	companionOpen: boolean;
	changedFileCount: number;
	resolvedBoundAgentId: string | undefined;
	boundAgentRunning: boolean;
	agentActions: AgentThreadActions | undefined;
	/** The conversation of the composer that is shown. What is pinned belongs to its draft. */
	draftPlace?: DraftPlace | undefined;
}) {
	const {
		shell,
		snapshot,
		ready,
		domain,
		majorMode,
		companionOpen,
		changedFileCount,
		resolvedBoundAgentId,
		boundAgentRunning,
		agentActions,
	} = params;

	const [codeSelection, setCodeSelection] = useState<CodeEditorSelection | null>(null);
	const [documentSelection, setDocumentSelection] = useState<SurfaceContextChip | null>(null);
	const kept = useMessageDrafts();
	const [memory] = useState(createMemoryMessageDrafts);
	// The last one stays while its node is away: a selection can still be added to the composer then.
	const [place, setPlace] = useState<DraftPlace | undefined>(params.draftPlace);
	const next = params.draftPlace;
	if (next && (next.node !== place?.node || next.conversation !== place.conversation)) setPlace(next);
	const drafts = place && kept ? kept : memory;
	const draftPlace = place ?? NO_PLACE;
	const pinnedSurfaceChips = useSyncExternalStore(drafts.subscribe, () => drafts.chips(draftPlace));
	// A chip can be pinned in the same moment in which another agent is chosen, by a function of the render before.
	const draftPlaceRef = useRef(draftPlace);
	useLayoutEffect(() => {
		draftPlaceRef.current = draftPlace;
	}, [draftPlace]);
	const dropPinned = useCallback((...ids: string[]) => drafts.dropChips(draftPlaceRef.current, new Set(ids)), [drafts]);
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
	const readyNodeId = ready?.info.id;
	const prevReadyNodeIdRef = useRef<string | undefined>(readyNodeId);

	// Release cached base64 preview images on unmount so closed views never retain megabytes of screenshots.
	useEffect(() => {
		const pinImages = browserPinImagesRef.current;
		const desktopImages = desktopSnapshotImagesRef.current;
		return () => {
			pinImages.clear();
			desktopImages.clear();
		};
	}, []);

	// Clear node-scoped image caches and surface pins when switching to a different connected node.
	useEffect(() => {
		const prev = prevReadyNodeIdRef.current;
		prevReadyNodeIdRef.current = readyNodeId;
		if (prev && readyNodeId && prev !== readyNodeId) {
			browserPinImagesRef.current.clear();
			desktopSnapshotImagesRef.current.clear();
			setBrowserPinnedElements([]);
			setDesktopSnapshots([]);
		}
	}, [readyNodeId]);

	// Keep ref-backed screenshot maps strictly synchronized with the bounded sidebar lists.
	useEffect(() => {
		if (browserPinImagesRef.current.size === 0) return;
		pruneMapByKeys(browserPinImagesRef.current, new Set(browserPinnedElements.map((item) => item.id)));
	}, [browserPinnedElements]);

	useEffect(() => {
		if (desktopSnapshotImagesRef.current.size === 0) return;
		pruneMapByKeys(desktopSnapshotImagesRef.current, new Set(desktopSnapshots.map((item) => item.id)));
	}, [desktopSnapshots]);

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
			if (domain === "documents" || majorMode !== "agent") {
				if (isPhoneViewport()) shell.setPhoneSheet("agent");
				else if (!companionOpen) shell.setLayout({ companionOpen: true });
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
		[agentActions, boundAgentRunning, companionOpen, domain, majorMode, ready, resolvedBoundAgentId, shell],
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
		(chip: SurfaceContextChip, at: DraftPlace = draftPlaceRef.current) => {
			drafts.pinChip(at, chip, MAX_PINNED_SURFACE_CHIPS);
			if (domain === "documents" || majorMode !== "agent") {
				if (isPhoneViewport()) shell.setPhoneSheet("agent");
				else if (!companionOpen) shell.setLayout({ companionOpen: true });
			}
		},
		[companionOpen, domain, drafts, majorMode, shell],
	);

	const reviewAgent = !params.draft && ready?.agents?.find((agent) => agent.agentId === resolvedBoundAgentId);
	const addCodeSelectionToChat = useCallback(
		(selection: CodeContextSelection) => {
			const target = reviewAgent ? { agentId: reviewAgent.agentId, sessionId: reviewAgent.sessionId } : undefined;
			if (!params.files?.fileReview) {
				pinSurfaceChip(buildCodeSelectionChip(selection));
				focusActiveChatComposer();
				return;
			}
			// The copy is of this agent, also when another one is chosen before it is ready.
			const at = draftPlaceRef.current;
			void fileChip(params.files, selection, target).then((chip) => {
				pinSurfaceChip(chip, at);
				focusActiveChatComposer();
			}, shell.reportActionError);
		},
		[pinSurfaceChip, params.files, reviewAgent, shell],
	);

	const consumeSurfaceChips = useCallback(
		(consumed: readonly SurfaceContextChip[]) => {
			if (consumed.length > 0) dropPinned(...consumed.map((chip) => chip.id));
		},
		[dropPinned],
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
			if (payload.imageDataUrl) {
				browserPinImagesRef.current.set(pinId, payload.imageDataUrl);
				capInsertionOrderMap(browserPinImagesRef.current, MAX_BROWSER_PINS);
			}
			setBrowserPinnedElements((prev) => {
				const next = [pin, ...prev];
				if (next.length > MAX_BROWSER_PINS) {
					for (let i = MAX_BROWSER_PINS; i < next.length; i++) {
						browserPinImagesRef.current.delete(next[i]!.id);
					}
					return next.slice(0, MAX_BROWSER_PINS);
				}
				return next;
			});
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
			dropPinned(`${chipPrefix}:${id}`);
		},
		[dropPinned],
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
			if (payload.imageDataUrl) {
				desktopSnapshotImagesRef.current.set(snapId, payload.imageDataUrl);
				capInsertionOrderMap(desktopSnapshotImagesRef.current, MAX_DESKTOP_SNAPSHOTS);
			}
			setDesktopSnapshots((prev) => {
				const next = [snapshotItem, ...prev];
				if (next.length > MAX_DESKTOP_SNAPSHOTS) {
					for (let i = MAX_DESKTOP_SNAPSHOTS; i < next.length; i++) {
						desktopSnapshotImagesRef.current.delete(next[i]!.id);
					}
					return next.slice(0, MAX_DESKTOP_SNAPSHOTS);
				}
				return next;
			});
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
		const kinds = domain === "documents" ? PINNED_KINDS_IN_DOCUMENTS : PINNED_KINDS_BY_MODE[majorMode];
		if (!kinds) return chips;
		if (domain === "documents") {
			if (documentSelection && !pinnedSurfaceChips.some((chip) => chip.id === documentSelection.id)) chips.push(documentSelection);
		} else if ((majorMode === "code" || majorMode === "writing") && codeSelection) {
			const alreadyPinned = pinnedSurfaceChips.some(
				(chip) =>
					chip.kind === "code-selection" &&
					(chip.file === codeSelection.path || chip.reviewOf === codeSelection.path) &&
					chip.startLine === codeSelection.startLine &&
					chip.endLine === codeSelection.endLine,
			);
			if (!alreadyPinned) {
				const target = reviewAgent ? { agentId: reviewAgent.agentId, sessionId: reviewAgent.sessionId } : undefined;
				chips.push(liveFileChip(params.files, codeSelection, target, shell.reportActionError));
			}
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
		params.files,
		reviewAgent,
		shell,
		dismissedAutoChipKeys,
		documentSelection,
		domain,
		majorMode,
		pinnedSurfaceChips,
	]);

	const dismissSurfaceChip = useCallback(
		(id: string) => {
			if (id === "code-selection") {
				setCodeSelection(null);
				return;
			}
			if (id === documentSelection?.id) setDocumentSelection(null);
			if (id.startsWith("browser-url:") || id.startsWith("desktop-display:")) {
				setDismissedAutoChipKeys((current) => {
					if (current.has(id)) return current;
					const next = new Set(current);
					next.add(id);
					while (next.size > MAX_DISMISSED_AUTO_CHIPS) {
						const oldest = next.values().next().value;
						if (oldest === undefined) break;
						next.delete(oldest);
					}
					return next;
				});
				return;
			}
			dropPinned(id);
		},
		[documentSelection?.id, dropPinned],
	);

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
		setDocumentSelection,
		pinSurfaceChip,
		addCodeSelectionToChat,
		consumeSurfaceChips,
		dismissSurfaceChip,
		modeActivity,
	};
}
