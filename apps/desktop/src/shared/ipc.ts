export type DesktopPlatform = "darwin" | "linux" | "win32";

export interface DesktopConfig {
	origin: string;
	basePath: string;
	paired: boolean;
	clientName?: string;
	persistenceRefused?: boolean;
	storageWarning?: string;
}

export interface DesktopConfigResult {
	ok: boolean;
	error?: string;
	config?: DesktopConfig;
}

export interface DesktopNotificationPayload {
	id: string;
	title: string;
	body: string;
	route: string;
}

export interface WebSocketLike {
	readonly readyState: number;
	readonly CONNECTING?: number;
	readonly OPEN?: number;
	readonly CLOSING?: number;
	readonly CLOSED?: number;
	send(text: string): void;
	close(code?: number, reason?: string): void;
	addEventListener?: (type: string, listener: (event: unknown) => void) => void;
	removeEventListener?: (type: string, listener: (event: unknown) => void) => void;
	onopen: ((event: Event) => void) | null;
	onmessage: ((event: MessageEvent) => void) | null;
	onclose: ((event: CloseEvent) => void) | null;
	onerror: ((event: Event) => void) | null;
}

export type WsBridgeEvent =
	| { id: string; kind: "open" }
	| { id: string; kind: "message"; data: string }
	| { id: string; kind: "error"; message?: string }
	| { id: string; kind: "close"; code: number; reason: string; wasClean: boolean };

export const IPC_CHANNELS = {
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
	navigate: "pika:desktop:navigate",
	toggleWorkspace: "pika:desktop:toggle-workspace",
	wsOpen: "pika:desktop:ws-open",
	wsSend: "pika:desktop:ws-send",
	wsClose: "pika:desktop:ws-close",
	wsEvent: "pika:desktop:ws-event",
} as const;
