/**
 * `pika-node join <PIKA_URL>` (RFC-004 §3.1.2):
 * Zero-trust remote node enrollment with SHA-256-pinned initial `admin` client key verification.
 */
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { type ClientKey, fromBase64Url, toBase64Url } from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { ensureDirs, type Paths } from "./paths.ts";
import { CREDENTIAL, loadConfig, loadIdentity, saveConfig, upsertClient } from "./store.ts";

const JOIN_TICKET_RE = /^(pkt_[A-Za-z0-9_-]{16,128})\.([0-9a-fA-F]{64})$/;
const JOIN_SIGN_PREFIX = "pika-node/1 join";
const JOIN_RETRY_WINDOW_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 500;
const DEFAULT_MAX_RETRIES = 3;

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

export interface JoinOptions {
	paths: Paths;
	serverUrl: string;
	ticket: string;
	nodeName?: string;
	fetchFn?: typeof fetch;
	retryDelayMs?: number;
	maxRetries?: number;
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
	fingerprint?: unknown;
}

interface RawJoinResponse {
	nodeId?: unknown;
	nodeName?: unknown;
	credential?: unknown;
	adminClient?: RawJoinAdminClient;
	node?: { id?: unknown; name?: unknown };
	error?: unknown;
	message?: unknown;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

	const signingPayload = buildJoinSigningPayload(parsed.secret, identity.spki);
	const signatureBuffer = await globalThis.crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		identity.privateKey,
		new Uint8Array(signingPayload),
	);
	const signature = toBase64Url(new Uint8Array(signatureBuffer));

	const requestBody = JSON.stringify({
		ticket: parsed.secret,
		nodePublicKey: toBase64Url(identity.spki),
		signature,
		host: hostname(),
		...(options.nodeName ? { name: options.nodeName } : {}),
	});

	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
	const deadline = Date.now() + JOIN_RETRY_WINDOW_MS;
	const endpoint = `${baseUrl}/api/v1/nodes/join`;

	let response: Response | undefined;
	let lastError: unknown;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			const candidate = await fetchFn(endpoint, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: requestBody,
			});
			if (candidate.status >= 500 && candidate.status < 600) {
				lastError = new NodeError("io", `join request failed with HTTP ${candidate.status}`);
				if (attempt < maxRetries && Date.now() + retryDelayMs <= deadline) {
					await sleep(retryDelayMs);
					continue;
				}
				throw lastError;
			}
			response = candidate;
			break;
		} catch (error) {
			if (error instanceof NodeError && error.code !== "io") {
				throw error;
			}
			lastError = error;
			if (attempt < maxRetries && Date.now() + retryDelayMs <= deadline) {
				await sleep(retryDelayMs);
				continue;
			}
			if (error instanceof NodeError) throw error;
			throw new NodeError("io", `join request failed: ${(error as Error).message}`);
		}
	}

	if (!response) {
		throw lastError instanceof NodeError
			? lastError
			: new NodeError("io", `join request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
	}

	let rawData: RawJoinResponse;
	try {
		rawData = (await response.json()) as RawJoinResponse;
	} catch {
		if (!response.ok) {
			throw new NodeError(httpErrorCode(response.status), `join request rejected with HTTP ${response.status}`);
		}
		throw new NodeError("invalid", "join response was not valid JSON");
	}

	if (!response.ok) {
		const message =
			typeof rawData.message === "string"
				? rawData.message
				: typeof rawData.error === "string"
					? rawData.error
					: `join request rejected with HTTP ${response.status}`;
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
	if (typeof rawAdmin.fingerprint === "string" && rawAdmin.fingerprint.toLowerCase() !== computedHash) {
		throw new NodeError("permission_denied", "adminClient fingerprint does not match its publicKey; enrollment aborted");
	}

	const nodeId =
		typeof rawData.nodeId === "string" && rawData.nodeId.length > 0
			? rawData.nodeId
			: typeof rawData.node?.id === "string" && rawData.node.id.length > 0
				? rawData.node.id
				: "";
	if (!nodeId) {
		throw new NodeError("invalid", "join response missing nodeId");
	}

	const nodeName =
		typeof rawData.nodeName === "string" && rawData.nodeName.length > 0
			? rawData.nodeName
			: typeof rawData.node?.name === "string" && rawData.node.name.length > 0
				? rawData.node.name
				: (options.nodeName ?? hostname());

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
