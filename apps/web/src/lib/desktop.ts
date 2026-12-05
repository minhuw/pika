import { createContext, useContext } from "react";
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
	route: string;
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

export interface DesktopLocalNodeStatus {
	installed?: boolean;
	running?: boolean;
	pid?: number;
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
}

declare global {
	interface Window {
		electronAPI?: PikaDesktopBridge;
	}
}

export function getDesktopBridge(): PikaDesktopBridge | undefined {
	return typeof window !== "undefined" ? window.electronAPI : undefined;
}

export function parseApiBaseMeta(doc: Document | undefined = typeof document !== "undefined" ? document : undefined): { origin: string; basePath: string } | undefined {
	const raw = doc?.querySelector('meta[name="pika-api-base"]')?.getAttribute("content")?.trim();
	if (!raw) return undefined;
	try {
		const fallbackOrigin = typeof window !== "undefined" && /^https?:$/i.test(window.location.protocol) ? window.location.href : "http://localhost";
		const parsed = new URL(raw, fallbackOrigin);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return { origin: parsed.origin, basePath: normalizeBase(parsed.pathname) };
	} catch {
		return undefined;
	}
}

export function setStorageBaseMeta(basePath: string, doc: Document | undefined = typeof document !== "undefined" ? document : undefined): void {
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

export function useDesktop(): DesktopState {
	return useContext(DesktopContext);
}
