import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { errorMessage } from "./rtcHelper";
import { normalizeBasePath, openExternalWithEnv } from "./security";

const HTML_CT = "text/html; charset=utf-8";
const LOCAL_JOIN_TICKET_RE = /^pkt_[A-Za-z0-9_-]{16,128}$/;
const htmlPage = (title: string, msg: string) =>
	`<!doctype html><html><body style='font-family:system-ui,sans-serif;padding:2rem'><h1>${title}</h1><p>${msg}</p></body></html>`;
const CANCELLED_HTML = htmlPage("Pairing cancelled", "This pairing request was cancelled or timed out. You may close this tab.");
const PAIRED_HTML = htmlPage("Paired", "Paired — you may close this tab.");

function sendLoopbackResponse(res: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
	if (res.headersSent || res.writableEnded) return;
	res.writeHead(status, { "content-type": contentType, "cache-control": "no-store", connection: "close" });
	res.end(body);
}

function closeLoopbackServer(server: Server): void {
	(globalThis as Record<string, unknown>).__pikaLoopbackPort = 0;
	(globalThis as Record<string, unknown>).__lastExternalUrl = null;
	try {
		server.close();
		server.closeIdleConnections?.();
	} catch {
		// Ignore close errors.
	}
}

export interface PkcePair {
	codeVerifier: string;
	codeChallenge: string;
	state: string;
}

export function generatePkcePair(): PkcePair {
	const codeVerifier = randomBytes(32).toString("base64url");
	return {
		codeVerifier,
		codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
		state: randomBytes(16).toString("base64url"),
	};
}

export function verifyStateEqual(actual: string | null | undefined, expected: string): boolean {
	if (!actual || !expected) return false;
	const a = Buffer.from(actual, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

export function joinServerPath(origin: string, basePath: string, relPath: string): string {
	const normBase = normalizeBasePath(basePath);
	const cleanRel = relPath.replace(/^\/+/, "");
	return `${origin.replace(/\/+$/, "")}${normBase === "/" ? `/${cleanRel}` : `${normBase}/${cleanRel}`}`;
}

interface TokenExchangeBody {
	id?: unknown;
	name?: unknown;
	token?: unknown;
	localJoinTicket?: unknown;
	local_join_ticket?: unknown;
	error?: unknown;
}

export function parseTokenExchangeResponse(
	status: number,
	ok: boolean,
	body: TokenExchangeBody | undefined,
	fallbackClientName: string,
): PairingOutcome {
	if (!ok || typeof body?.token !== "string" || !body.token.startsWith("pko_")) {
		return { ok: false, error: typeof body?.error === "string" ? body.error : `Token exchange failed (${status})` };
	}
	const rawTicket =
		typeof body.localJoinTicket === "string"
			? body.localJoinTicket.trim()
			: typeof body.local_join_ticket === "string"
				? body.local_join_ticket.trim()
				: "";
	const localJoinTicket = LOCAL_JOIN_TICKET_RE.test(rawTicket) ? rawTicket : undefined;
	return {
		ok: true,
		id: typeof body.id === "string" ? body.id : "",
		name: typeof body.name === "string" ? body.name : fallbackClientName,
		token: body.token,
		...(localJoinTicket ? { localJoinTicket } : {}),
	};
}

export function buildAuthorizeUrl(params: {
	origin: string;
	basePath: string;
	codeChallenge: string;
	redirectUri: string;
	state: string;
	clientName: string;
	localJoinTicket?: boolean;
}): string {
	const url = new URL(joinServerPath(params.origin, params.basePath, "auth/client/authorize"));
	const entries: Record<string, string> = {
		response_type: "code",
		code_challenge: params.codeChallenge,
		code_challenge_method: "S256",
		redirect_uri: params.redirectUri,
		state: params.state,
		client_name: params.clientName,
		...(params.localJoinTicket ? { local_join_ticket: "1" } : {}),
	};
	for (const [k, v] of Object.entries(entries)) url.searchParams.set(k, v);
	return url.toString();
}

export type PairingOutcome =
	| { ok: true; id: string; name: string; token: string; localJoinTicket?: string }
	| { ok: false; error: string };

interface ActivePairing {
	server: Server;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: PairingOutcome) => void;
	settled: boolean;
	cancelAbort: () => void;
}

export class PkcePairingController {
	private active: ActivePairing | null = null;

	async startPairing(params: {
		origin: string;
		basePath: string;
		clientName: string;
		openExternal: (url: string) => Promise<void> | void;
		timeoutMs?: number;
		requestLocalJoinTicket?: boolean;
	}): Promise<PairingOutcome> {
		this.cancel();
		(globalThis as Record<string, unknown>).__lastExternalUrl = null;
		const { codeVerifier, codeChallenge, state } = generatePkcePair();

		return new Promise<PairingOutcome>((resolve) => {
			let settled = false;
			let cancelled = false;
			let responseArrived = false;
			let redirectUri = "";
			let exchanging = false;
			const exchangeAbort = new AbortController();

			const abortIfPending = () => {
				cancelled = true;
				if (!responseArrived) exchangeAbort.abort();
			};
			const finish = (outcome: PairingOutcome) => {
				if (settled) return;
				settled = true;
				if (this.active?.server === server) {
					this.active.settled = true;
					this.active = null;
				}
				clearTimeout(timer);
				closeLoopbackServer(server);
				resolve(outcome);
			};

			const server = createServer(async (req, res) => {
				if (settled || cancelled) return sendLoopbackResponse(res, 410, "Pairing no longer active.");
				try {
					if (req.method !== "GET") return sendLoopbackResponse(res, 405, "Method Not Allowed");
					let reqUrl: URL;
					try {
						reqUrl = new URL(req.url ?? "/", redirectUri || "http://127.0.0.1");
					} catch {
						return sendLoopbackResponse(res, 400, "Bad Request");
					}
					if (reqUrl.pathname !== "/callback") return sendLoopbackResponse(res, 404, "Not Found");
					const code = reqUrl.searchParams.get("code");
					if (!verifyStateEqual(reqUrl.searchParams.get("state"), state)) {
						return sendLoopbackResponse(res, 400, "Invalid state parameter.");
					}
					if (!code) {
						const msg = `Authorization failed: ${reqUrl.searchParams.get("error") ?? "missing_code"}`;
						sendLoopbackResponse(res, 400, msg);
						return finish({ ok: false, error: msg });
					}
					if (exchanging) return sendLoopbackResponse(res, 409, "Authorization already in progress.");
					exchanging = true;

					const tokenResp = await fetch(joinServerPath(params.origin, params.basePath, "api/v1/auth/clients/token"), {
						method: "POST",
						headers: { "content-type": "application/json", accept: "application/json" },
						body: JSON.stringify({ code, code_verifier: codeVerifier, redirect_uri: redirectUri }),
						signal: exchangeAbort.signal,
					});
					responseArrived = true;
					const body = (await tokenResp.json().catch(() => undefined)) as TokenExchangeBody | undefined;

					if (settled || cancelled) {
						if (tokenResp.ok && typeof body?.token === "string" && body.token.startsWith("pko_")) {
							void revokeSelfToken(params.origin, params.basePath, body.token);
						}
						return sendLoopbackResponse(res, 409, CANCELLED_HTML, HTML_CT);
					}

					const outcome = parseTokenExchangeResponse(tokenResp.status, tokenResp.ok, body, params.clientName);
					if (!outcome.ok) {
						sendLoopbackResponse(res, 400, "Pairing failed. You may close this tab.");
						return finish(outcome);
					}
					sendLoopbackResponse(res, 200, PAIRED_HTML, HTML_CT);
					finish(outcome);
				} catch (err) {
					if (settled || cancelled) return sendLoopbackResponse(res, 409, CANCELLED_HTML, HTML_CT);
					sendLoopbackResponse(res, 500, "Internal pairing error.");
					finish({ ok: false, error: errorMessage(err) });
				}
			});

			server.on("clientError", (_err, socket) => {
				if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
			});
			server.on("error", (err) => finish({ ok: false, error: errorMessage(err) }));

			const timer = setTimeout(() => {
				abortIfPending();
				finish({ ok: false, error: "Pairing timed out waiting for browser callback." });
			}, params.timeoutMs ?? 5 * 60_000);

			this.active = { server, timer, resolve, settled: false, cancelAbort: abortIfPending };

			server.listen(0, "127.0.0.1", () => {
				void (async () => {
					try {
						if (settled || cancelled) return;
						const addr = server.address() as AddressInfo | null;
						if (!addr) return finish({ ok: false, error: "Failed to bind loopback callback port." });
						(globalThis as Record<string, unknown>).__pikaLoopbackPort = addr.port;
						redirectUri = `http://127.0.0.1:${addr.port}/callback`;
						const authUrl = buildAuthorizeUrl({
							origin: params.origin,
							basePath: params.basePath,
							codeChallenge,
							redirectUri,
							state,
							clientName: params.clientName,
							...(params.requestLocalJoinTicket ? { localJoinTicket: true } : {}),
						});
						(globalThis as Record<string, unknown>).__lastExternalUrl = authUrl;
						if (!(await openExternalWithEnv(authUrl, params.openExternal, params.origin)) && !settled && !cancelled) {
							finish({ ok: false, error: "Refused to open invalid authorization URL." });
						}
					} catch (err) {
						if (!settled && !cancelled) finish({ ok: false, error: errorMessage(err) });
					}
				})();
			});
		});
	}

	cancel(): void {
		const current = this.active;
		if (!current) return;
		this.active = null;
		if (!current.settled) {
			current.settled = true;
			current.cancelAbort();
			clearTimeout(current.timer);
			closeLoopbackServer(current.server);
			current.resolve({ ok: false, error: "Pairing cancelled." });
		}
	}
}

export async function probeServerAuthMode(origin: string, basePath: string): Promise<"none" | "proxy" | "password" | "unknown"> {
	if (!origin) return "unknown";
	try {
		const resp = await fetch(joinServerPath(origin, basePath, "api/v1/me"), {
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(1_500),
		});
		if (!resp.ok) return "unknown";
		const data = (await resp.json().catch(() => undefined)) as
			| { authenticated?: boolean; passwordRequired?: boolean; authMode?: string }
			| undefined;
		if (!data) return "unknown";
		if (data.authMode === "none") return "none";
		if (data.authMode === "proxy") return data.authenticated ? "proxy" : "password";
		if (data.passwordRequired === false && data.authenticated === true) return "none";
		return "password";
	} catch {
		return "unknown";
	}
}

export async function revokeSelfToken(origin: string, basePath: string, token: string): Promise<void> {
	if (!origin || !token) return;
	try {
		await fetch(joinServerPath(origin, basePath, "api/v1/auth/clients/self"), {
			method: "DELETE",
			headers: { authorization: `Bearer ${token}`, accept: "application/json" },
			signal: AbortSignal.timeout(5_000),
		});
	} catch {
		// Best-effort server-side revocation; local token is always cleared.
	}
}
