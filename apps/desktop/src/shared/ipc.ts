export type DesktopPlatform = "darwin" | "linux" | "win32";
export type LocalNodeServicePlatform = "darwin" | "linux" | "win32" | "container";
export type LingerStatus = "enabled" | "disabled" | "unknown" | "not_applicable";
export type DesktopPolicy = "off" | "view" | "control";

export function isValidDesktopPolicy(value: unknown): value is DesktopPolicy {
	return value === "off" || value === "view" || value === "control";
}

const MAX_DIALOG_LABEL_LENGTH = 120;
const MAX_DIALOG_PATH_LENGTH = 4096;
const CONTROL_CHAR_TEST_RE = /[\u0000-\u001f\u007f]/;
const DIALOG_CONTROL_CHAR_STRIP_RE = /[\u0000-\u001f\u007f]/g;

export interface PickDirectoryOptions {
	defaultPath?: string;
	title?: string;
	buttonLabel?: string;
}

export interface PickDirectoryResult {
	canceled: boolean;
	path?: string;
}

export function sanitizeDialogLabel(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = value.replace(DIALOG_CONTROL_CHAR_STRIP_RE, "").trim().slice(0, MAX_DIALOG_LABEL_LENGTH).trim();
	return cleaned.length > 0 ? cleaned : undefined;
}

export function sanitizePickDirectoryOptions(value: unknown): PickDirectoryOptions {
	if (!value || typeof value !== "object") return {};
	const raw = value as Record<string, unknown>;
	const defaultPath = typeof raw.defaultPath === "string" ? raw.defaultPath.trim() : "";
	const title = sanitizeDialogLabel(raw.title);
	const buttonLabel = sanitizeDialogLabel(raw.buttonLabel);
	return {
		...(defaultPath.length > 0 && defaultPath.length <= MAX_DIALOG_PATH_LENGTH && !CONTROL_CHAR_TEST_RE.test(defaultPath)
			? { defaultPath }
			: {}),
		...(title ? { title } : {}),
		...(buttonLabel ? { buttonLabel } : {}),
	};
}

export function sanitizeClientLabel(value: unknown, fallback = "pika Desktop"): string {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim().slice(0, 64);
	return trimmed.length > 0 ? trimmed : fallback;
}

export interface DesktopConfig {
	origin: string;
	basePath: string;
	paired: boolean;
	clientName?: string;
	persistenceRefused?: boolean;
	storageWarning?: string;
}

export interface LocalNodeBootstrapSummary {
	ok: boolean;
	nodeId?: string;
	nodeName?: string;
	adminKeyFingerprint?: string;
	serviceStarted?: boolean;
	serviceError?: string;
	error?: string;
}

export interface DesktopConfigResult {
	ok: boolean;
	error?: string;
	config?: DesktopConfig;
	localNodeBootstrap?: LocalNodeBootstrapSummary;
}

export interface DesktopNotificationPayload {
	id: string;
	title: string;
	body: string;
	target: string;
}

export function isNotificationId(value: unknown): value is string {
	return typeof value === "string" && value.length <= 512 && value.trim() !== "" && !CONTROL_CHAR_TEST_RE.test(value);
}

function isNotificationTarget(value: unknown): boolean {
	if (typeof value !== "string" || value.length > 4096) return false;
	const match = /^\/workspace\?attention=(.+)$/.exec(value) ?? /^\/workspace\/([^/]+)\/agent:([^/]+)\?alert=1$/.exec(value);
	if (!match || match[1] === "." || match[1] === "..") return false;
	try {
		return match.slice(1).every((part) => {
			const id = decodeURIComponent(part);
			return id.trim() !== "" && !CONTROL_CHAR_TEST_RE.test(id) && encodeURIComponent(id) === part;
		});
	} catch (error) {
		if (error instanceof URIError) return false;
		throw error;
	}
}

export function isDesktopNotificationPayload(value: unknown): value is DesktopNotificationPayload {
	if (!value || typeof value !== "object") return false;
	const { id, title, body, target } = value as Partial<DesktopNotificationPayload>;
	return (
		isNotificationId(id) &&
		typeof title === "string" &&
		title.length <= 256 &&
		title.trim() !== "" &&
		!CONTROL_CHAR_TEST_RE.test(title) &&
		typeof body === "string" &&
		body.length <= 1024 &&
		!CONTROL_CHAR_TEST_RE.test(body) &&
		isNotificationTarget(target)
	);
}

export interface LocalNodeLingerInfo {
	status: LingerStatus;
	guidance?: string;
}

export interface LocalNodeServiceSpec {
	platform: LocalNodeServicePlatform;
	targetPath?: string;
	content: string;
	commands: string[];
	lingerStatus: LingerStatus;
	lingerGuidance?: string;
}

export interface RtcHelperStatus {
	platform: NodeJS.Platform;
	supported: boolean;
	bundleId: string;
	bundleName: string;
	appPath: string;
	binaryPath: string;
	installed: boolean;
	plistValid: boolean;
}

export interface RtcHelperInstallResult {
	ok: boolean;
	installed: boolean;
	bundleId: string;
	appPath: string;
	binaryPath: string;
	error?: string;
}

export type LocalNodeLinkState = "connecting" | "online" | "offline" | "disabled";

export interface LocalNodeStatus {
	installed: boolean;
	running: boolean;
	pid?: number;
	daemonVersion?: string;
	daemonBuildNumber?: number;
	bundledVersion?: string;
	bundledBuildNumber?: number;
	bundledUpdatePending?: boolean;
	linkState?: LocalNodeLinkState;
	linkUrl?: string;
	linkError?: string;
	linkSince?: number;
	nodeHome: string;
	platform: LocalNodeServicePlatform;
	servicePath?: string;
	lingerStatus: LingerStatus;
	lingerGuidance?: string;
	stopLocalNodeOnQuit: boolean;
	desktopPolicy: DesktopPolicy;
	serverUrl?: string;
	nodeRegistered: boolean;
	nodePublicKey?: string;
	nodeFingerprint?: string;
	adminKeyFingerprint?: string;
	binPath?: string;
	nodePath?: string;
	startError?: string;
	rtcHelper: RtcHelperStatus;
}

export interface LocalNodeActionResult {
	ok: boolean;
	error?: string;
	deferredRestart?: boolean;
	deferredReason?: string;
	activeRuns?: number;
	status: LocalNodeStatus;
	spec?: LocalNodeServiceSpec;
}

export interface DesktopPolicyState {
	policy: DesktopPolicy;
	configPath: string;
	rtcHelper: RtcHelperStatus;
}

export interface DesktopPolicySetOptions {
	confirmed: boolean;
}

export interface DesktopPolicyResult {
	ok: boolean;
	policy: DesktopPolicy;
	error?: string;
	rtcHelper: RtcHelperStatus;
}

export interface LocalNodeAdminBootstrapResult {
	ok: boolean;
	fingerprint?: string;
	publicKey?: string;
	label?: string;
	clientsPath: string;
	error?: string;
}

export interface LocalNodeClientTrustResult {
	ok: boolean;
	serverUrl?: string;
	nodePublicKey?: string;
	nodeFingerprint?: string;
	clientFingerprint?: string;
	role?: "admin" | "member";
	clientsPath: string;
	error?: string;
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

export type WsBridgeEvent =
	| { id: string; kind: "open" }
	| { id: string; kind: "message"; data: string; bytes?: number }
	| { id: string; kind: "error"; message?: string }
	| { id: string; kind: "close"; code: number; reason: string; wasClean: boolean };

export const IPC_CHANNELS = {
	getDevOrigin: "pika:desktop:get-dev-origin",
	getConfig: "pika:desktop:get-config",
	configChanged: "pika:desktop:config-changed",
	setServerUrl: "pika:desktop:set-server-url",
	startPairing: "pika:desktop:start-pairing",
	cancelPairing: "pika:desktop:cancel-pairing",
	signOut: "pika:desktop:sign-out",
	setBadgeCount: "pika:desktop:set-badge-count",
	notify: "pika:desktop:notify",
	closeNotification: "pika:desktop:close-notification",
	openExternal: "pika:desktop:open-external",
	pickDirectory: "pika:dialog:pickDirectory",
	navigate: "pika:desktop:navigate",
	toggleWorkspace: "pika:desktop:toggle-workspace",
	wsConnectPort: "pika:desktop:ws-connect-port",
	wsPort: "pika:desktop:ws-port",
	wsOpen: "pika:desktop:ws-open",
	wsSend: "pika:desktop:ws-send",
	wsClose: "pika:desktop:ws-close",
	wsEvent: "pika:desktop:ws-event",
	localNodeGetStatus: "pika:desktop:local-node:get-status",
	localNodeInstallService: "pika:desktop:local-node:install-service",
	localNodeStart: "pika:desktop:local-node:start",
	localNodeStop: "pika:desktop:local-node:stop",
	localNodeGetStopOnQuit: "pika:desktop:local-node:get-stop-on-quit",
	localNodeSetStopOnQuit: "pika:desktop:local-node:set-stop-on-quit",
	localNodeGetLingerStatus: "pika:desktop:local-node:get-linger-status",
	localNodeGetDesktopPolicy: "pika:desktop:local-node:get-desktop-policy",
	localNodeSetDesktopPolicy: "pika:desktop:local-node:set-desktop-policy",
	localNodeBootstrapAdminKey: "pika:desktop:local-node:bootstrap-admin-key",
	localNodeTrustClientKey: "pika:desktop:local-node:trust-client-key",
	localNodeGetRtcHelperStatus: "pika:desktop:local-node:get-rtc-helper-status",
	localNodeInstallRtcHelper: "pika:desktop:local-node:install-rtc-helper",
	updaterGetState: "pika:desktop:updater:get-state",
	updaterCheck: "pika:desktop:updater:check",
	updaterRestart: "pika:desktop:updater:restart",
	updateStatus: "pika:desktop:updater:status",
} as const;
