/**
 * `pika-node join <PIKA_URL>` (RFC-004 §3.1.2):
 * Zero-trust remote node enrollment with SHA-256-pinned initial `admin` client key verification.
 */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { Identity } from "@pika/protocol/crypto";
import { CAPABILITIES, type ClientKey, fromBase64Url, toBase64Url } from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { ensureDirs, LSP_ENABLED, LSP_PLATFORM_SUPPORTED, type Paths, projectCapabilities, VERSION } from "./paths.ts";
import { CREDENTIAL, loadConfig, loadIdentity, saveConfig, upsertClient } from "./store.ts";

export const LOCAL_JOIN_TICKET_RE = /^pkt_[A-Za-z0-9_-]{16,128}$/;
export const JOIN_SIGN_PREFIX = "pika-node/1 join";
const JOIN_TICKET_RE = /^(pkt_[A-Za-z0-9_-]{16,128})\.([0-9a-fA-F]{64})$/;
const JOIN_RETRY_WINDOW_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_JOIN_REQUEST_TIMEOUT_MS = 15_000;

export interface JoinRetryInfo {
	attempt: number;
	maxAttempts: number;
	error: string;
	delayMs: number;
}

function formatFetchError(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const cause = (error as Error & { cause?: unknown }).cause;
	if (cause instanceof Error) {
		const code = (cause as NodeJS.ErrnoException).code;
		return code && !cause.message.includes(code)
			? `${error.message} (${code}: ${cause.message})`
			: `${error.message} (${cause.message})`;
	}
	if (cause !== undefined) {
		return `${error.message} (${String(cause)})`;
	}
	return error.message;
}

export interface ParsedJoinTicket {
	secret: string;
	expectedAdminHash: string;
}

/**
 * Parses and strictly validates a remote join ticket `pkt_<secret>.<64-hex-sha256>`.
 * Case-insensitive hex digest is normalized to lowercase.
 */
export function parseJoinTicket(raw: string): ParsedJoinTicket {
	const trimmed = raw.trim();
	const match = JOIN_TICKET_RE.exec(trimmed);
	if (!match?.[1] || !match[2]) {
		throw new NodeError("invalid", "invalid join ticket format; expected pkt_<secret>.<64-hex-sha256>");
	}
	return {
		secret: match[1],
		expectedAdminHash: match[2].toLowerCase(),
	};
}

/**
 * Computes `SHA-256("pika-node/1 join" || pktSecret || nodeSpkiBytes)`.
 */
export function buildJoinSigningPayload(pktSecret: string, nodeSpkiBytes: Uint8Array): Uint8Array {
	const digest = createHash("sha256").update(JOIN_SIGN_PREFIX, "utf8").update(pktSecret, "utf8").update(nodeSpkiBytes).digest();
	return new Uint8Array(digest);
}

/**
 * Signs a `pkt_` join ticket with a P-256 node identity (`ECDSA / SHA-256`), returning base64url.
 */
export async function signJoinTicket(identity: Pick<Identity, "privateKey" | "spki">, pktSecret: string): Promise<string> {
	const signingPayload = buildJoinSigningPayload(pktSecret, identity.spki);
	const signatureBuffer = await globalThis.crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		identity.privateKey,
		new Uint8Array(signingPayload),
	);
	return toBase64Url(new Uint8Array(signatureBuffer));
}

/**
 * Posts a signed join request to `/api/node/join` with per-attempt timeout and idempotent retry
 * on 5xx / transient network errors.
 */
export async function postJoinRequest(options: {
	endpoint: string;
	body: string;
	fetchFn?: typeof fetch;
	retryDelayMs?: number;
	maxRetries?: number;
	requestTimeoutMs?: number;
	retryWindowMs?: number;
	onRetry?: (info: JoinRetryInfo) => void;
	headers?: Record<string, string>;
}): Promise<Response> {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
	const requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_JOIN_REQUEST_TIMEOUT_MS);
	const retryWindowMs = Math.max(1, options.retryWindowMs ?? JOIN_RETRY_WINDOW_MS);
	const maxAttempts = maxRetries + 1;
	const deadline = Date.now() + retryWindowMs;
	const headers = { "content-type": "application/json", ...options.headers };

	let lastError: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		const remainingMs = deadline - Date.now();
		if (remainingMs <= 0) {
			break;
		}
		const attemptTimeoutMs = Math.max(1, Math.min(requestTimeoutMs, remainingMs));
		const controller = new AbortController();
		const timer = setTimeout(() => {
			controller.abort(new NodeError("io", `join request timed out after ${attemptTimeoutMs}ms (${options.endpoint})`));
		}, attemptTimeoutMs);
		timer.unref?.();

		try {
			const candidate = await fetchFn(options.endpoint, {
				method: "POST",
				headers,
				body: options.body,
				signal: controller.signal,
			});
			clearTimeout(timer);
			if (candidate.status >= 500 && candidate.status < 600) {
				const statusError = new NodeError("io", `join request failed with HTTP ${candidate.status}`);
				lastError = statusError;
				if (attempt < maxRetries && Date.now() + retryDelayMs < deadline) {
					options.onRetry?.({
						attempt: attempt + 1,
						maxAttempts,
						error: statusError.message,
						delayMs: retryDelayMs,
					});
					await sleep(retryDelayMs);
					continue;
				}
				throw statusError;
			}
			return candidate;
		} catch (error) {
			clearTimeout(timer);
			if (error instanceof NodeError && error.code !== "io") {
				throw error;
			}
			const normalized = controller.signal.aborted
				? controller.signal.reason instanceof NodeError
					? controller.signal.reason
					: new NodeError("io", `join request timed out after ${attemptTimeoutMs}ms (${options.endpoint})`)
				: error instanceof NodeError
					? error
					: new NodeError("io", `join request failed: ${formatFetchError(error)}`);
			lastError = normalized;
			if (attempt < maxRetries && Date.now() + retryDelayMs < deadline) {
				options.onRetry?.({
					attempt: attempt + 1,
					maxAttempts,
					error: normalized.message,
					delayMs: retryDelayMs,
				});
				await sleep(retryDelayMs);
				continue;
			}
			throw normalized;
		}
	}

	throw lastError instanceof NodeError
		? lastError
		: new NodeError("io", `join request failed: ${formatFetchError(lastError)}`);
}

export interface JoinOptions {
	paths: Paths;
	serverUrl: string;
	ticket: string;
	nodeName?: string;
	fetchFn?: typeof fetch;
	retryDelayMs?: number;
	maxRetries?: number;
	requestTimeoutMs?: number;
	retryWindowMs?: number;
	onRetry?: (info: JoinRetryInfo) => void;
	/** Optional test override for LSP capability projection (still gated by POSIX platform support). */
	enableLsp?: boolean;
}

export interface JoinResult {
	nodeId: string;
	nodeName: string;
	credential: string;
	adminClient?: ClientKey;
}

interface RawJoinAdminClient {
	publicKey?: unknown;
	label?: unknown;
}

interface RawJoinResponse {
	nodeId?: unknown;
	name?: unknown;
	credential?: unknown;
	adminClient?: RawJoinAdminClient;
	error?: unknown;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readJsonWithTimeout<T>(response: Response, timeoutMs: number, endpoint: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			response.json() as Promise<T>,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					void response.body?.cancel?.().catch(() => {});
					reject(new NodeError("io", `join response body timed out after ${timeoutMs}ms (${endpoint})`));
				}, timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function validateServerUrl(raw: string): string {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new NodeError("invalid", "serverUrl must be a valid http(s) URL");
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new NodeError("invalid", "serverUrl must use http:// or https://");
	}
	return raw.replace(/\/+$/, "");
}

function httpErrorCode(status: number): string {
	if (status === 401) return "permission_denied";
	if (status === 403) return "forbidden";
	if (status === 404) return "not_found";
	if (status === 409) return "conflict";
	if (status >= 400 && status < 500) return "invalid";
	return "io";
}

/**
 * Enrolls this node with `serverUrl` using a SHA-256-pinned `pkt_` join ticket.
 * Verifies the returned `adminClient.publicKey` SHA-256 digest against the ticket pin
 * BEFORE writing anything to `clients.json` or `config.json`.
 */
export async function joinNode(options: JoinOptions): Promise<JoinResult> {
	const baseUrl = validateServerUrl(options.serverUrl);
	const parsed = parseJoinTicket(options.ticket);

	ensureDirs(options.paths);
	const identity = await loadIdentity(options.paths);

	const signature = await signJoinTicket(identity, parsed.secret);

	const requestBody = JSON.stringify({
		ticket: parsed.secret,
		nodePublicKey: toBase64Url(identity.spki),
		signature,
		host: hostname(),
		...(options.nodeName ? { name: options.nodeName } : {}),
		capabilities: projectCapabilities(CAPABILITIES, (options.enableLsp ?? LSP_ENABLED) && LSP_PLATFORM_SUPPORTED),
		os: process.platform,
		arch: process.arch,
		version: VERSION,
	});

	const requestTimeoutMs = Math.max(1, options.requestTimeoutMs ?? DEFAULT_JOIN_REQUEST_TIMEOUT_MS);
	const endpoint = `${baseUrl}/api/node/join`;
	const response = await postJoinRequest({
		endpoint,
		body: requestBody,
		fetchFn: options.fetchFn,
		retryDelayMs: options.retryDelayMs,
		maxRetries: options.maxRetries,
		requestTimeoutMs,
		retryWindowMs: options.retryWindowMs,
		onRetry: options.onRetry,
	});

	let rawData: RawJoinResponse;
	try {
		rawData = await readJsonWithTimeout<RawJoinResponse>(response, requestTimeoutMs, endpoint);
	} catch (error) {
		if (error instanceof NodeError) throw error;
		if (!response.ok) {
			throw new NodeError(httpErrorCode(response.status), `join request rejected with HTTP ${response.status}`);
		}
		throw new NodeError("invalid", "join response was not valid JSON");
	}

	if (!response.ok) {
		const message =
			typeof rawData.error === "string" ? rawData.error : `join request rejected with HTTP ${response.status}`;
		throw new NodeError(httpErrorCode(response.status), message);
	}

	const credential = typeof rawData.credential === "string" ? rawData.credential : "";
	if (!CREDENTIAL.test(credential)) {
		throw new NodeError("invalid", "join response contained an invalid pkn_ credential");
	}

	// CRITICAL SECURITY CHECK (RFC-004 §3.1.2):
	// Verify adminClient.publicKey against the local SHA-256 pin before writing clients.json or config.json.
	const rawAdmin = rawData.adminClient;
	if (!rawAdmin || typeof rawAdmin !== "object" || typeof rawAdmin.publicKey !== "string" || rawAdmin.publicKey.length === 0) {
		throw new NodeError("permission_denied", "join response missing required adminClient publicKey; enrollment aborted");
	}

	const adminSpki = fromBase64Url(rawAdmin.publicKey);
	if (!adminSpki || adminSpki.length === 0) {
		throw new NodeError("permission_denied", "join response adminClient publicKey is not valid base64url; enrollment aborted");
	}

	const computedHash = createHash("sha256").update(adminSpki).digest("hex");
	if (computedHash !== parsed.expectedAdminHash) {
		throw new NodeError(
			"permission_denied",
			`adminClient publicKey hash mismatch (expected ${parsed.expectedAdminHash}, got ${computedHash}); enrollment aborted`,
		);
	}

	const nodeId = typeof rawData.nodeId === "string" && rawData.nodeId.length > 0 ? rawData.nodeId : "";
	if (!nodeId) {
		throw new NodeError("invalid", "join response missing nodeId");
	}

	const nodeName =
		typeof rawData.name === "string" && rawData.name.length > 0 ? rawData.name : (options.nodeName ?? hostname());

	const adminClient: ClientKey = {
		fingerprint: computedHash,
		publicKey: rawAdmin.publicKey,
		label: typeof rawAdmin.label === "string" && rawAdmin.label.trim().length > 0 ? rawAdmin.label.trim() : "Admin",
		addedAt: Date.now(),
		role: "admin",
	};

	// Persist ONLY after full cryptographic verification succeeds.
	upsertClient(options.paths, adminClient);
	const config = loadConfig(options.paths);
	config.server = { url: baseUrl, credential };
	saveConfig(options.paths, config);

	return {
		nodeId,
		nodeName,
		credential,
		adminClient,
	};
}
