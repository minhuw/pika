import type { Session, WebContents } from "electron";
import WebSocket from "ws";
import { IPC_CHANNELS, type WsBridgeEvent } from "../shared/ipc";
import { isAuthorizedPikaUrl } from "./security";
import type { TokenStore } from "./tokenStore";

const hasHeader = (headers: Record<string, string[]>, name: string): boolean => {
	const lower = name.toLowerCase();
	return Object.keys(headers).some((k) => k.toLowerCase() === lower);
};

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) delete headers[key];
	}
}

export function setupNetworkAuth(session: Session, tokenStore: TokenStore, devOrigin?: string | null): void {
	const allowedCorsOrigin = devOrigin || "app://pika";
	const defaultCorsHeaders: ReadonlyArray<[string, string[]]> = [
		["Access-Control-Allow-Origin", [allowedCorsOrigin]],
		["Access-Control-Allow-Methods", ["GET, POST, PUT, PATCH, DELETE, OPTIONS"]],
		["Access-Control-Allow-Headers", ["Authorization, Content-Type, Accept, X-Pika-Req-Id"]],
		["Vary", ["Origin"]],
	];

	session.webRequest.onBeforeSendHeaders((details, callback) => {
		const token = tokenStore.getToken();
		const target = tokenStore.getServerConfig();
		if (token && target.origin && isAuthorizedPikaUrl(details.url, target)) {
			const headers = { ...details.requestHeaders };
			deleteHeaderCaseInsensitive(headers, "authorization");
			headers.Authorization = `Bearer ${token}`;
			callback({ requestHeaders: headers });
			return;
		}
		callback({ requestHeaders: details.requestHeaders });
	});

	session.webRequest.onHeadersReceived((details, callback) => {
		const target = tokenStore.getServerConfig();
		if (!target.origin) return callback({ responseHeaders: details.responseHeaders });
		let reqUrl: URL;
		try {
			reqUrl = new URL(details.url);
		} catch {
			return callback({ responseHeaders: details.responseHeaders });
		}
		if (reqUrl.username || reqUrl.password || reqUrl.origin !== target.origin) {
			return callback({ responseHeaders: details.responseHeaders });
		}
		const responseHeaders = { ...(details.responseHeaders ?? {}) };
		for (const [name, value] of defaultCorsHeaders) {
			if (!hasHeader(responseHeaders, name)) responseHeaders[name] = value;
		}
		callback(details.method === "OPTIONS" ? { statusLine: "HTTP/1.1 204 No Content", responseHeaders } : { responseHeaders });
	});
}

function terminateQuietly(ws: WebSocket): void {
	try {
		ws.terminate();
	} catch {
		// Ignore terminate errors.
	}
}

export class WebSocketBridge {
	private readonly sockets = new Map<string, { ws: WebSocket; sender: WebContents }>();

	constructor(
		private readonly tokenStore: TokenStore,
		private readonly onRevoked: (code: number, reason: string) => void,
	) {}

	get size(): number {
		return this.sockets.size;
	}

	private failOpen(sender: WebContents, id: string, message: string, reason: string): void {
		this.emitEvent(sender, { id, kind: "error", message });
		this.emitEvent(sender, { id, kind: "close", code: 1006, reason, wasClean: false });
	}

	open(id: string, url: string, sender: WebContents): void {
		const existing = this.sockets.get(id);
		if (existing) {
			this.sockets.delete(id);
			terminateQuietly(existing.ws);
		}
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return this.failOpen(sender, id, "Invalid WebSocket URL", "Invalid URL");
		}
		if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
			return this.failOpen(sender, id, "Disallowed WebSocket protocol", "Disallowed protocol");
		}
		const target = this.tokenStore.getServerConfig();
		if (!isAuthorizedPikaUrl(url, target)) {
			return this.failOpen(sender, id, "Disallowed WebSocket target", "Disallowed WebSocket target");
		}

		const token = this.tokenStore.getToken();
		// For AuthMode::None with insecure nodes enabled, align Origin with server origin.
		const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : { Origin: target.origin };
		const ws = new WebSocket(url, { headers, followRedirects: false });
		this.sockets.set(id, { ws, sender });
		const isCurrent = () => this.sockets.get(id)?.ws === ws;

		ws.on("open", () => {
			if (isCurrent()) this.emitEvent(sender, { id, kind: "open" });
		});
		ws.on("message", (data, isBinary) => {
			if (!isCurrent()) return;
			this.emitEvent(sender, { id, kind: "message", data: isBinary ? "" : typeof data === "string" ? data : data.toString("utf8") });
		});
		ws.on("error", (err) => {
			if (isCurrent()) this.emitEvent(sender, { id, kind: "error", message: err.message });
		});
		ws.on("close", (code, reasonBuf) => {
			if (!isCurrent()) return;
			this.sockets.delete(id);
			const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
			this.emitEvent(sender, { id, kind: "close", code, reason, wasClean: code === 1000 });
			if (code === 4401) this.onRevoked(code, reason);
		});
	}

	send(id: string, data: string): void {
		const entry = this.sockets.get(id);
		if (entry?.ws.readyState === WebSocket.OPEN) entry.ws.send(data);
	}

	close(id: string, code?: number, reason?: string): void {
		const entry = this.sockets.get(id);
		if (!entry) return;
		const { ws, sender } = entry;
		if (ws.readyState === WebSocket.CLOSED) {
			this.sockets.delete(id);
			this.emitEvent(sender, { id, kind: "close", code: code ?? 1005, reason: reason ?? "", wasClean: code === 1000 });
			return;
		}
		if (ws.readyState === WebSocket.CLOSING) return;
		try {
			if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
			else if (typeof code === "number") ws.close(code, reason ?? "");
			else ws.close();
		} catch {
			terminateQuietly(ws);
			if ((ws.readyState as number) === WebSocket.CLOSED && this.sockets.get(id)?.ws === ws) {
				this.sockets.delete(id);
				this.emitEvent(sender, { id, kind: "close", code: 1006, reason: "", wasClean: false });
			}
		}
	}

	closeAll(code = 1000, reason = "session ended"): void {
		for (const id of [...this.sockets.keys()]) this.close(id, code, reason);
	}

	private emitEvent(sender: WebContents, event: WsBridgeEvent): void {
		if (!sender.isDestroyed()) sender.send(IPC_CHANNELS.wsEvent, event);
	}
}
