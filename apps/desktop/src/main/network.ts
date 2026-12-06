import type { Session, WebContents } from "electron";
import WebSocket from "ws";
import { IPC_CHANNELS, type WsBridgeEvent } from "../shared/ipc";
import { isAuthorizedPikaUrl } from "./security";
import type { TokenStore } from "./tokenStore";

function hasHeader(headers: Record<string, string[]>, name: string): boolean {
	const lower = name.toLowerCase();
	return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function deleteHeaderCaseInsensitive(headers: Record<string, string>, name: string): void {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) {
			delete headers[key];
		}
	}
}

export function setupNetworkAuth(session: Session, tokenStore: TokenStore, devOrigin?: string | null): void {
	const allowedCorsOrigin = devOrigin || "app://pika";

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
		if (!target.origin) {
			callback({ responseHeaders: details.responseHeaders });
			return;
		}
		let reqUrl: URL;
		try {
			reqUrl = new URL(details.url);
		} catch {
			callback({ responseHeaders: details.responseHeaders });
			return;
		}
		if (reqUrl.username || reqUrl.password || reqUrl.origin !== target.origin) {
			callback({ responseHeaders: details.responseHeaders });
			return;
		}

		const responseHeaders = { ...(details.responseHeaders ?? {}) };
		if (!hasHeader(responseHeaders, "access-control-allow-origin")) {
			responseHeaders["Access-Control-Allow-Origin"] = [allowedCorsOrigin];
		}
		if (!hasHeader(responseHeaders, "access-control-allow-methods")) {
			responseHeaders["Access-Control-Allow-Methods"] = ["GET, POST, PUT, PATCH, DELETE, OPTIONS"];
		}
		if (!hasHeader(responseHeaders, "access-control-allow-headers")) {
			responseHeaders["Access-Control-Allow-Headers"] = ["Authorization, Content-Type, Accept, X-Pika-Req-Id"];
		}
		if (!hasHeader(responseHeaders, "vary")) {
			responseHeaders.Vary = ["Origin"];
		}

		if (details.method === "OPTIONS") {
			callback({
				statusLine: "HTTP/1.1 204 No Content",
				responseHeaders,
			});
			return;
		}

		callback({ responseHeaders });
	});
}

interface BridgedSocket {
	ws: WebSocket;
	sender: WebContents;
}

export class WebSocketBridge {
	private readonly sockets = new Map<string, BridgedSocket>();

	constructor(
		private readonly tokenStore: TokenStore,
		private readonly onRevoked: (code: number, reason: string) => void,
	) {}

	get size(): number {
		return this.sockets.size;
	}

	open(id: string, url: string, sender: WebContents): void {
		const existing = this.sockets.get(id);
		if (existing) {
			this.sockets.delete(id);
			try {
				existing.ws.terminate();
			} catch {
				// Ignore terminate errors.
			}
		}

		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			this.emitEvent(sender, { id, kind: "error", message: "Invalid WebSocket URL" });
			this.emitEvent(sender, { id, kind: "close", code: 1006, reason: "Invalid URL", wasClean: false });
			return;
		}
		if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
			this.emitEvent(sender, { id, kind: "error", message: "Disallowed WebSocket protocol" });
			this.emitEvent(sender, { id, kind: "close", code: 1006, reason: "Disallowed protocol", wasClean: false });
			return;
		}

		const target = this.tokenStore.getServerConfig();
		if (!isAuthorizedPikaUrl(url, target)) {
			this.emitEvent(sender, { id, kind: "error", message: "Disallowed WebSocket target" });
			this.emitEvent(sender, { id, kind: "close", code: 1006, reason: "Disallowed WebSocket target", wasClean: false });
			return;
		}

		const token = this.tokenStore.getToken();
		const headers: Record<string, string> = {};
		if (token) {
			headers.Authorization = `Bearer ${token}`;
		} else {
			// For AuthMode::None with insecure nodes enabled, align Origin with server origin.
			headers.Origin = target.origin;
		}

		const ws = new WebSocket(url, { headers, followRedirects: false });
		this.sockets.set(id, { ws, sender });

		ws.on("open", () => {
			if (this.sockets.get(id)?.ws !== ws) return;
			this.emitEvent(sender, { id, kind: "open" });
		});

		ws.on("message", (data, isBinary) => {
			if (this.sockets.get(id)?.ws !== ws) return;
			const text = isBinary ? "" : typeof data === "string" ? data : data.toString("utf8");
			this.emitEvent(sender, { id, kind: "message", data: text });
		});

		ws.on("error", (err) => {
			if (this.sockets.get(id)?.ws !== ws) return;
			this.emitEvent(sender, { id, kind: "error", message: err.message });
		});

		ws.on("close", (code, reasonBuf) => {
			if (this.sockets.get(id)?.ws !== ws) return;
			this.sockets.delete(id);
			const reason = reasonBuf ? reasonBuf.toString("utf8") : "";
			this.emitEvent(sender, {
				id,
				kind: "close",
				code,
				reason,
				wasClean: code === 1000,
			});
			if (code === 4401) {
				this.onRevoked(code, reason);
			}
		});
	}

	send(id: string, data: string): void {
		const entry = this.sockets.get(id);
		if (!entry) return;
		if (entry.ws.readyState === WebSocket.OPEN) {
			entry.ws.send(data);
		}
	}

	close(id: string, code?: number, reason?: string): void {
		const entry = this.sockets.get(id);
		if (!entry) return;
		if (entry.ws.readyState === WebSocket.CLOSED) {
			this.sockets.delete(id);
			this.emitEvent(entry.sender, {
				id,
				kind: "close",
				code: code ?? 1005,
				reason: reason ?? "",
				wasClean: code === 1000,
			});
			return;
		}
		if (entry.ws.readyState === WebSocket.CLOSING) {
			return;
		}
		try {
			if (entry.ws.readyState === WebSocket.CONNECTING) {
				entry.ws.terminate();
			} else if (entry.ws.readyState === WebSocket.OPEN) {
				if (typeof code === "number") {
					entry.ws.close(code, reason ?? "");
				} else {
					entry.ws.close();
				}
			}
		} catch {
			try {
				entry.ws.terminate();
			} catch {
				// Ignore terminate errors.
			}
			const stateAfter: number = entry.ws.readyState;
			if (stateAfter === WebSocket.CLOSED && this.sockets.get(id)?.ws === entry.ws) {
				this.sockets.delete(id);
				this.emitEvent(entry.sender, {
					id,
					kind: "close",
					code: 1006,
					reason: "",
					wasClean: false,
				});
			}
		}
	}

	closeAll(code = 1000, reason = "session ended"): void {
		for (const id of [...this.sockets.keys()]) {
			this.close(id, code, reason);
		}
	}

	private emitEvent(sender: WebContents, event: WsBridgeEvent): void {
		if (sender.isDestroyed()) return;
		sender.send(IPC_CHANNELS.wsEvent, event);
	}
}
