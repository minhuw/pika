import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { WebSocketLike } from "../nodes/socket";
import { normalizeBase } from "./base";

export interface DesktopConfig {
	origin: string;
	basePath: string;
	paired: boolean;
	clientName?: string;
	persistenceRefused?: boolean;
	storageWarning?: string;
}

export interface DesktopNotificationPayload {
	id: string;
	title: string;
	body: string;
	target: string;
}

export type DesktopLocalNodePolicy = "off" | "view" | "control";

export interface DesktopRtcHelperStatus {
	platform?: string;
	supported: boolean;
	bundleId: string;
	bundleName: string;
	appPath: string;
	binaryPath: string;
	installed: boolean;
	plistValid: boolean;
}

export interface DesktopRtcHelperInstallResult {
	ok: boolean;
	installed: boolean;
	bundleId: string;
	appPath: string;
	binaryPath: string;
	error?: string;
}

export type DesktopLocalNodeLinkState = "connecting" | "online" | "offline" | "disabled";

export interface DesktopLocalNodeStatus {
	installed?: boolean;
	running?: boolean;
	pid?: number;
	daemonVersion?: string;
	daemonBuildNumber?: number;
	bundledVersion?: string;
	bundledBuildNumber?: number;
	bundledUpdatePending?: boolean;
	linkState?: DesktopLocalNodeLinkState;
	linkUrl?: string;
	linkError?: string;
	linkSince?: number;
	nodeId?: string;
	nodeHome?: string;
	platform?: string;
	servicePath?: string;
	nodeRegistered?: boolean;
	nodePublicKey?: string;
	nodeFingerprint?: string;
	adminKeyFingerprint?: string;
	binPath?: string;
	nodePath?: string;
	serverUrl?: string;
	lingerStatus?: string;
	lingerGuidance?: string;
	stopLocalNodeOnQuit?: boolean;
	desktopPolicy?: DesktopLocalNodePolicy;
	startError?: string;
	rtcHelper?: DesktopRtcHelperStatus;
}

export interface DesktopLocalNodeActionResult {
	ok: boolean;
	error?: string;
	deferredRestart?: boolean;
	deferredReason?: string;
	activeRuns?: number;
	status?: DesktopLocalNodeStatus;
}

export interface DesktopPolicyState {
	policy: DesktopLocalNodePolicy;
	configPath: string;
	rtcHelper?: DesktopRtcHelperStatus;
}

export interface DesktopPolicyResult {
	ok: boolean;
	policy: DesktopLocalNodePolicy;
	error?: string;
	rtcHelper?: DesktopRtcHelperStatus;
}

export interface DesktopLocalNodeTrustResult {
	ok: boolean;
	serverUrl?: string;
	nodePublicKey?: string;
	nodeFingerprint?: string;
	clientFingerprint?: string;
	role?: "admin" | "member";
	error?: string;
}

export interface PickDirectoryOptions {
	defaultPath?: string;
	title?: string;
	buttonLabel?: string;
}

export interface PickDirectoryResult {
	canceled: boolean;
	path?: string;
}

export type DesktopUpdateStatus = "unsupported" | "idle" | "checking" | "up-to-date" | "downloading" | "downloaded" | "error";

export interface DesktopUpdateState {
	status: DesktopUpdateStatus;
	currentVersion: string;
	currentBuildNumber?: number;
	availableVersion?: string;
	availableBuildNumber?: number;
	releaseNotes?: string;
	pubDate?: string;
	checkedAt?: number;
	error?: string;
}

export interface DesktopUpdateRestartResult {
	ok: boolean;
	deferred?: boolean;
	activeRuns?: number;
	error?: string;
}

export interface PikaDesktopBridge {
	readonly platform: "darwin" | "linux" | "win32";
	getConfig(): Promise<DesktopConfig>;
	onConfigChange(listener: (config: DesktopConfig) => void): () => void;
	setServerUrl(url: string): Promise<{ ok: boolean; error?: string; config?: DesktopConfig }>;
	startPairing(serverUrl?: string, clientName?: string): Promise<{ ok: boolean; error?: string; config?: DesktopConfig }>;
	cancelPairing(): Promise<void>;
	signOut(): Promise<DesktopConfig>;
	createWebSocket(url: string): WebSocketLike;
	setBadgeCount(count: number): void;
	notify(payload: DesktopNotificationPayload): void;
	closeNotification(id: string): void;
	openExternal(url: string): Promise<void>;
	pickDirectory?(options?: PickDirectoryOptions): Promise<PickDirectoryResult>;
	onNavigate(listener: (route: string) => void): () => void;
	onToggleWorkspace(listener: () => void): () => void;
	localNode?: {
		getStatus(): Promise<DesktopLocalNodeStatus>;
		start?(): Promise<DesktopLocalNodeActionResult>;
		stop?(): Promise<DesktopLocalNodeActionResult>;
		installService?(options?: { dryRun?: boolean }): Promise<DesktopLocalNodeActionResult>;
		getStopOnQuit?(): Promise<boolean>;
		setStopOnQuit?(enabled: boolean): Promise<boolean>;
		getLingerStatus?(): Promise<{ status: string; guidance?: string }>;
		getDesktopPolicy?(): Promise<DesktopPolicyState>;
		setDesktopPolicy?(policy: DesktopLocalNodePolicy, options?: { confirmed?: boolean }): Promise<DesktopPolicyResult>;
		getRtcHelperStatus?(): Promise<DesktopRtcHelperStatus>;
		installRtcHelper?(): Promise<DesktopRtcHelperInstallResult>;
		trustClientKey?(publicKey: string, label?: string): Promise<DesktopLocalNodeTrustResult>;
	};
	updater?: {
		getState(): Promise<DesktopUpdateState>;
		check(): Promise<DesktopUpdateState>;
		restart(): Promise<DesktopUpdateRestartResult>;
		onStatus(listener: (state: DesktopUpdateState) => void): () => void;
	};
}

declare global {
	interface Window {
		electronAPI?: PikaDesktopBridge;
	}
}

export function getDesktopBridge(): PikaDesktopBridge | undefined {
	return typeof window !== "undefined" ? window.electronAPI : undefined;
}

/**
 * Open the native OS directory picker via the Electron desktop bridge.
 * Returns the selected absolute path, or `null` when unavailable or canceled.
 */
export async function pickDesktopDirectory(options?: PickDirectoryOptions): Promise<string | null> {
	const bridge = getDesktopBridge();
	if (!bridge?.pickDirectory) return null;
	const result = await bridge.pickDirectory(options);
	if (!result || result.canceled) return null;
	const picked = typeof result.path === "string" ? result.path.trim() : "";
	return picked || null;
}

export function parseApiBaseMeta(
	doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): { origin: string; basePath: string } | undefined {
	const raw = doc?.querySelector('meta[name="pika-api-base"]')?.getAttribute("content")?.trim();
	if (!raw) return undefined;
	try {
		const fallbackOrigin =
			typeof window !== "undefined" && /^https?:$/i.test(window.location.protocol) ? window.location.href : "http://localhost";
		const parsed = new URL(raw, fallbackOrigin);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return { origin: parsed.origin, basePath: normalizeBase(parsed.pathname) };
	} catch {
		return undefined;
	}
}

export function setStorageBaseMeta(
	basePath: string,
	doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
	if (!doc?.head) return;
	const normalized = normalizeBase(basePath);
	let meta = doc.querySelector<HTMLMetaElement>('meta[name="pika-storage-base"]');
	if (!meta) {
		meta = doc.createElement("meta");
		meta.name = "pika-storage-base";
		doc.head.appendChild(meta);
	}
	meta.content = normalized;
}

export function setApiBaseMeta(
	origin: string,
	basePath = "/",
	doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
	if (!doc?.head) return;
	const trimmed = origin.trim();
	let meta = doc.querySelector<HTMLMetaElement>('meta[name="pika-api-base"]');
	if (!trimmed) {
		meta?.remove();
		return;
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		meta?.remove();
		return;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		meta?.remove();
		return;
	}
	const normalized = normalizeBase(basePath);
	const content = normalized === "/" ? parsed.origin : `${parsed.origin}${normalized}`;
	if (!meta) {
		meta = doc.createElement("meta");
		meta.name = "pika-api-base";
		doc.head.appendChild(meta);
	}
	meta.content = content;
}

export function syncDesktopMeta(
	config: DesktopConfig,
	doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
	setStorageBaseMeta(config.basePath, doc);
	setApiBaseMeta(config.paired ? config.origin : "", config.basePath, doc);
}

export function desktopConfigChanged(prev: DesktopConfig | undefined, next: DesktopConfig): boolean {
	return Boolean(prev && (prev.origin !== next.origin || prev.basePath !== next.basePath || prev.paired !== next.paired));
}

export interface DesktopState {
	bridge?: PikaDesktopBridge;
	config?: DesktopConfig;
	loading: boolean;
	setConfig: (next: DesktopConfig) => void;
	markUnpaired: () => void;
}

export const DesktopContext = createContext<DesktopState>({
	loading: false,
	setConfig: () => {},
	markUnpaired: () => {},
});

export interface LocalNodeLinkIssue {
	tone: "yellow" | "red";
	title: string;
	detail: string;
}

function normalizeServerBaseUrl(raw: string | undefined, basePath?: string): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		const path = basePath !== undefined ? normalizeBase(basePath) : parsed.pathname;
		const cleanPath = path.replace(/\/+$/, "");
		return cleanPath && cleanPath !== "/" ? `${parsed.origin}${cleanPath}` : parsed.origin;
	} catch {
		return undefined;
	}
}

function parseMajorMinor(version: string | undefined): [number, number] | undefined {
	const match = version?.trim().match(/^v?(\d+)\.(\d+)/);
	return match ? [Number(match[1]), Number(match[2])] : undefined;
}

/** Formats actionable local-node connection diagnostics when the daemon is running but cannot connect to the server. */
export function describeLocalNodeLinkIssue(
	status:
		| Pick<DesktopLocalNodeStatus, "running" | "daemonVersion" | "serverUrl" | "linkState" | "linkUrl" | "linkError">
		| null
		| undefined,
	context: { serverVersion?: string; currentOrigin?: string; currentBasePath?: string } = {},
): LocalNodeLinkIssue | null {
	if (!status?.running) return null;
	const registeredServer = normalizeServerBaseUrl(status.serverUrl);
	const currentServer = normalizeServerBaseUrl(context.currentOrigin, context.currentBasePath);
	if (registeredServer && currentServer && registeredServer !== currentServer) {
		return {
			tone: "yellow",
			title: "Local pika-node is registered to a different server",
			detail: `Local daemon is configured for ${registeredServer}, while this app is connected to ${currentServer}.`,
		};
	}
	if (status.linkState === "online") return null;
	if (status.linkState === "disabled") {
		return {
			tone: "yellow",
			title: "Local pika-node is not enrolled with a server",
			detail: "Pair this machine from Settings → Machines or run pika-node join to connect it.",
		};
	}
	const err = status.linkError?.trim();
	if (!err) return null;
	if (/\b(4401|401|403)\b|revoked/i.test(err)) {
		return {
			tone: "red",
			title: "Local pika-node authentication rejected",
			detail: `${err}. This machine's credential may have been revoked or rotated — re-enroll it from Settings → Machines.`,
		};
	}
	const daemonMM = parseMajorMinor(status.daemonVersion);
	const serverMM = parseMajorMinor(context.serverVersion);
	if (/\b404\b/i.test(err) && daemonMM && serverMM && (daemonMM[0] !== serverMM[0] || daemonMM[1] !== serverMM[1])) {
		return {
			tone: "yellow",
			title: "Local pika-node and server versions do not match",
			detail: `Local daemon v${status.daemonVersion} received ${err}${status.linkUrl ? ` from ${status.linkUrl}` : ""}, while this server reports v${context.serverVersion}. Upgrade the server and local node to matching versions.`,
		};
	}
	if (/\b4410\b|replaced by a newer connection/i.test(err)) {
		return {
			tone: "yellow",
			title: "Another pika-node is using this credential",
			detail: `${err}. Stop the duplicate daemon or re-enroll one of the machines.`,
		};
	}
	return {
		tone: "yellow",
		title: "Local pika-node cannot reach the server",
		detail: `${err}${status.linkUrl ? ` (${status.linkUrl})` : ""}`,
	};
}

export function useDesktop(): DesktopState {
	return useContext(DesktopContext);
}

export type DesktopUpdateRestartErrorKind = "deferred" | "error";

export interface DesktopUpdaterHookState {
	supported: boolean;
	state?: DesktopUpdateState;
	checking: boolean;
	restarting: boolean;
	restartError?: string;
	restartErrorKind?: DesktopUpdateRestartErrorKind;
	check: () => Promise<DesktopUpdateState | undefined>;
	restart: () => Promise<DesktopUpdateRestartResult | undefined>;
	clearRestartError: () => void;
}

export function useDesktopUpdater(): DesktopUpdaterHookState {
	const desktop = useDesktop();
	const updater = desktop.bridge?.updater;
	const [state, setState] = useState<DesktopUpdateState | undefined>(undefined);
	const [checking, setChecking] = useState(false);
	const [restarting, setRestarting] = useState(false);
	const [restartError, setRestartError] = useState<string | undefined>(undefined);
	const [restartErrorKind, setRestartErrorKind] = useState<DesktopUpdateRestartErrorKind | undefined>(undefined);
	const stateSeqRef = useRef(0);

	useEffect(() => {
		if (!updater) {
			setState(undefined);
			setRestartError(undefined);
			setRestartErrorKind(undefined);
			return;
		}
		let active = true;
		let receivedEvent = false;
		const initialSeq = ++stateSeqRef.current;

		// Subscribe BEFORE invoking getState() so a live push arriving first is never overwritten.
		const unsub = updater.onStatus((next) => {
			if (!active) return;
			receivedEvent = true;
			stateSeqRef.current++;
			setState(next);
			if (next.status !== "downloaded") {
				setRestartError(undefined);
				setRestartErrorKind(undefined);
			}
		});
		void updater
			.getState()
			.then((initial) => {
				if (active && !receivedEvent && stateSeqRef.current === initialSeq && initial) {
					setState(initial);
				}
			})
			.catch(() => {
				// Ignore transient bridge errors; status events will update if available.
			});
		return () => {
			active = false;
			unsub();
		};
	}, [updater]);

	const check = useCallback(async () => {
		if (!updater) return undefined;
		setChecking(true);
		setRestartError(undefined);
		setRestartErrorKind(undefined);
		const callSeq = ++stateSeqRef.current;
		try {
			const next = await updater.check();
			if (next && stateSeqRef.current === callSeq) setState(next);
			return next;
		} catch (cause) {
			const msg = cause instanceof Error ? cause.message : String(cause);
			if (stateSeqRef.current === callSeq) {
				setState((prev) => ({
					status: "error",
					currentVersion: prev?.currentVersion ?? "",
					...(prev?.currentBuildNumber !== undefined ? { currentBuildNumber: prev.currentBuildNumber } : {}),
					error: msg,
				}));
			}
			return undefined;
		} finally {
			setChecking(false);
		}
	}, [updater]);

	const restart = useCallback(async () => {
		if (!updater) return undefined;
		setRestarting(true);
		setRestartError(undefined);
		setRestartErrorKind(undefined);
		try {
			const res = await updater.restart();
			if (!res.ok) {
				setRestartError(res.error ?? "Could not restart to install update.");
				setRestartErrorKind(res.deferred ? "deferred" : "error");
			}
			return res;
		} catch (cause) {
			const msg = cause instanceof Error ? cause.message : String(cause);
			setRestartError(msg);
			setRestartErrorKind("error");
			return { ok: false, error: msg };
		} finally {
			setRestarting(false);
		}
	}, [updater]);

	const clearRestartError = useCallback(() => {
		setRestartError(undefined);
		setRestartErrorKind(undefined);
	}, []);

	return {
		supported: Boolean(updater && state?.status !== "unsupported"),
		...(state ? { state } : {}),
		checking,
		restarting,
		...(restartError ? { restartError } : {}),
		...(restartErrorKind ? { restartErrorKind } : {}),
		check,
		restart,
		clearRestartError,
	};
}
