import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { normalizeBasePath, safeOpenExternal } from "./security";

export interface PkcePair {
	codeVerifier: string;
	codeChallenge: string;
	state: string;
}

export function generatePkcePair(): PkcePair {
	const codeVerifier = randomBytes(32).toString("base64url");
	const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
	const state = randomBytes(16).toString("base64url");
	return { codeVerifier, codeChallenge, state };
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
	const joined = normBase === "/" ? `/${cleanRel}` : `${normBase}/${cleanRel}`;
	return `${origin.replace(/\/+$/, "")}${joined}`;
}

export function buildAuthorizeUrl(params: {
	origin: string;
	basePath: string;
	codeChallenge: string;
	redirectUri: string;
	state: string;
	clientName: string;
}): string {
	const url = new URL(joinServerPath(params.origin, params.basePath, "auth/client/authorize"));
	url.searchParams.set("response_type", "code");
	url.searchParams.set("code_challenge", params.codeChallenge);
	url.searchParams.set("code_challenge_method", "S256");
	url.searchParams.set("redirect_uri", params.redirectUri);
	url.searchParams.set("state", params.state);
	url.searchParams.set("client_name", params.clientName);
	return url.toString();
}

export type PairingOutcome =
	| { ok: true; id: string; name: string; token: string }
	| { ok: false; error: string };

interface ActivePairing {
	server: Server;
	timer: ReturnType<typeof setTimeout>;
	resolve: (result: PairingOutcome) => void;
	settled: boolean;
	cancelAbort: () => void;
}

const CANCELLED_HTML =
	"<!doctype html><html><body style='font-family:system-ui,sans-serif;padding:2rem'><h1>Pairing cancelled</h1><p>This pairing request was cancelled or timed out. You may close this tab.</p></body></html>";

export class PkcePairingController {
	private active: ActivePairing | null = null;

	async startPairing(params: {
		origin: string;
		basePath: string;
		clientName: string;
		openExternal: (url: string) => Promise<void> | void;
		timeoutMs?: number;
	}): Promise<PairingOutcome> {
		this.cancel();
		(globalThis as Record<string, unknown>).__lastExternalUrl = null;

		const { codeVerifier, codeChallenge, state } = generatePkcePair();
		const timeoutMs = params.timeoutMs ?? 5 * 60_000;

		return new Promise<PairingOutcome>((resolve) => {
			let settled = false;
			let cancelled = false;
			let responseArrived = false;
			let redirectUri = "";
			let exchanging = false;
			const exchangeAbort = new AbortController();

			const finish = (outcome: PairingOutcome) => {
				if (settled) return;
				settled = true;
				if (this.active?.server === server) {
					this.active.settled = true;
					this.active = null;
				}
				clearTimeout(timer);
				(globalThis as Record<string, unknown>).__pikaLoopbackPort = 0;
			(globalThis as Record<string, unknown>).__lastExternalUrl = null;
				try {
					server.close();
					server.closeIdleConnections?.();
				} catch {
					// Ignore close errors.
				}
				resolve(outcome);
			};

			const server = createServer(async (req, res) => {
				if (settled || cancelled) {
					if (!res.headersSent && !res.writableEnded) {
						res.writeHead(410, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Pairing no longer active.");
					}
					return;
				}
				try {
					if (req.method !== "GET") {
						res.writeHead(405, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Method Not Allowed");
						return;
					}
					let reqUrl: URL;
					try {
						reqUrl = new URL(req.url ?? "/", redirectUri || "http://127.0.0.1");
					} catch {
						if (!res.headersSent && !res.writableEnded) {
							res.writeHead(400, {
								"content-type": "text/plain; charset=utf-8",
								"cache-control": "no-store",
								connection: "close",
							});
							res.end("Bad Request");
						}
						return;
					}
					if (reqUrl.pathname !== "/callback") {
						res.writeHead(404, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Not Found");
						return;
					}
					const code = reqUrl.searchParams.get("code");
					const cbState = reqUrl.searchParams.get("state");
					if (!verifyStateEqual(cbState, state)) {
						res.writeHead(400, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Invalid state parameter.");
						return;
					}
					if (!code) {
						const errParam = reqUrl.searchParams.get("error") ?? "missing_code";
						res.writeHead(400, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end(`Authorization failed: ${errParam}`);
						finish({ ok: false, error: `Authorization failed: ${errParam}` });
						return;
					}
					if (exchanging) {
						res.writeHead(409, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Authorization already in progress.");
						return;
					}
					exchanging = true;

					const tokenUrl = joinServerPath(params.origin, params.basePath, "api/v1/auth/clients/token");
					const tokenResp = await fetch(tokenUrl, {
						method: "POST",
						headers: {
							"content-type": "application/json",
							accept: "application/json",
						},
						body: JSON.stringify({
							code,
							code_verifier: codeVerifier,
							redirect_uri: redirectUri,
						}),
						signal: exchangeAbort.signal,
					});
					responseArrived = true;
					const body = (await tokenResp.json().catch(() => undefined)) as
						| { id?: unknown; name?: unknown; token?: unknown; error?: unknown }
						| undefined;

					if (settled || cancelled) {
						if (tokenResp.ok && typeof body?.token === "string" && body.token.startsWith("pko_")) {
							void revokeSelfToken(params.origin, params.basePath, body.token);
						}
						if (!res.headersSent && !res.writableEnded) {
							res.writeHead(409, {
								"content-type": "text/html; charset=utf-8",
								"cache-control": "no-store",
								connection: "close",
							});
							res.end(CANCELLED_HTML);
						}
						return;
					}

					if (!tokenResp.ok || typeof body?.token !== "string" || !body.token.startsWith("pko_")) {
						const errMsg = typeof body?.error === "string" ? body.error : `Token exchange failed (${tokenResp.status})`;
						res.writeHead(400, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Pairing failed. You may close this tab.");
						finish({ ok: false, error: errMsg });
						return;
					}

					res.writeHead(200, {
						"content-type": "text/html; charset=utf-8",
						"cache-control": "no-store",
						connection: "close",
					});
					res.end(
						"<!doctype html><html><body style='font-family:system-ui,sans-serif;padding:2rem'><h1>Paired</h1><p>Paired — you may close this tab.</p></body></html>",
					);
					finish({
						ok: true,
						id: typeof body.id === "string" ? body.id : "",
						name: typeof body.name === "string" ? body.name : params.clientName,
						token: body.token,
					});
				} catch (err) {
					if (settled || cancelled) {
						if (!res.headersSent && !res.writableEnded) {
							res.writeHead(409, {
								"content-type": "text/html; charset=utf-8",
								"cache-control": "no-store",
								connection: "close",
							});
							res.end(CANCELLED_HTML);
						}
						return;
					}
					if (!res.headersSent && !res.writableEnded) {
						res.writeHead(500, {
							"content-type": "text/plain; charset=utf-8",
							"cache-control": "no-store",
							connection: "close",
						});
						res.end("Internal pairing error.");
					}
					finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
				}
			});

			server.on("clientError", (_err, socket) => {
				if (socket.writable) {
					socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
				}
			});

			const timer = setTimeout(() => {
				cancelled = true;
				if (!responseArrived) {
					exchangeAbort.abort();
				}
				finish({ ok: false, error: "Pairing timed out waiting for browser callback." });
			}, timeoutMs);

			this.active = {
				server,
				timer,
				resolve,
				settled: false,
				cancelAbort: () => {
					cancelled = true;
					if (!responseArrived) {
						exchangeAbort.abort();
					}
				},
			};

			server.on("error", (err) => {
				finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
			});

			server.listen(0, "127.0.0.1", () => {
				void (async () => {
					try {
						if (settled || cancelled) return;
						const addr = server.address() as AddressInfo | null;
						if (!addr) {
							finish({ ok: false, error: "Failed to bind loopback callback port." });
							return;
						}
						const port = addr.port;
						(globalThis as Record<string, unknown>).__pikaLoopbackPort = port;
						redirectUri = `http://127.0.0.1:${port}/callback`;

						const authUrl = buildAuthorizeUrl({
							origin: params.origin,
							basePath: params.basePath,
							codeChallenge,
							redirectUri,
							state,
							clientName: params.clientName,
						});
						(globalThis as Record<string, unknown>).__lastExternalUrl = authUrl;

						const opened = await safeOpenExternal(authUrl, {
							openExternal: params.openExternal,
							logPath: process.env.PIKA_DESKTOP_TEST_OPEN_EXTERNAL_LOG,
							disableOpenExternal: process.env.PIKA_DESKTOP_DISABLE_OPEN_EXTERNAL === "1",
							allowConfiguredHttpOrigin: params.origin,
						});
						if (!opened && !settled && !cancelled) {
							finish({ ok: false, error: "Refused to open invalid authorization URL." });
						}
					} catch (err) {
						if (!settled && !cancelled) {
							finish({
								ok: false,
								error: err instanceof Error ? err.message : String(err),
							});
						}
					}
				})();
			});
		});
	}

	cancel(): void {
		if (!this.active) return;
		const current = this.active;
		this.active = null;
		if (!current.settled) {
			current.settled = true;
			current.cancelAbort();
			clearTimeout(current.timer);
			(globalThis as Record<string, unknown>).__pikaLoopbackPort = 0;
			(globalThis as Record<string, unknown>).__lastExternalUrl = null;
			try {
				current.server.close();
				current.server.closeIdleConnections?.();
			} catch {
				// Ignore close errors.
			}
			current.resolve({ ok: false, error: "Pairing cancelled." });
		}
	}
}

export async function probeServerAuthMode(
	origin: string,
	basePath: string,
): Promise<"none" | "proxy" | "password" | "unknown"> {
	if (!origin) return "unknown";
	try {
		const meUrl = joinServerPath(origin, basePath, "api/v1/me");
		const resp = await fetch(meUrl, {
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
		const url = joinServerPath(origin, basePath, "api/v1/auth/clients/self");
		await fetch(url, {
			method: "DELETE",
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
			},
			signal: AbortSignal.timeout(5_000),
		});
	} catch {
		// Best-effort server-side revocation; local token is always cleared.
	}
}
