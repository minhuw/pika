import { CLOUD_CONV_PROTO_VERSION, type Env, WORKER_VERSION } from "./types.ts";

export const HMAC_DOMAIN = "pika-cloud-conv/v1";
export const HMAC_MAX_SKEW_MS = 300_000;

export const HEADER_PROTO = "X-Pika-Cloud-Conv-Proto";
export const HEADER_KEY_ID = "X-Pika-Cloud-Conv-Key-Id";
export const HEADER_TIMESTAMP = "X-Pika-Cloud-Conv-Timestamp";
export const HEADER_TOKEN = "X-Pika-Cloud-Conv-Token";
export const HEADER_SCOPE = "X-Pika-Cloud-Conv-Scope";
export const HEADER_CONV_ID = "X-Pika-Cloud-Conv-Id";

export type HmacDirection = "c2e" | "e2c";
export type HmacKeyId = "primary" | "next";

const encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
	return encoder.encode(value).byteLength;
}

export function bytesToHex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i++) {
		out += bytes[i]!.toString(16).padStart(2, "0");
	}
	return out;
}

export function hexToBytes(hex: string): Uint8Array | null {
	if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
	const out = new Uint8Array(hex.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
	const data = typeof input === "string" ? encoder.encode(input) : input;
	const digest = await crypto.subtle.digest("SHA-256", data);
	return bytesToHex(new Uint8Array(digest));
}

/**
 * Normalizes `PIKA_BASE_PATH` identically to Rust `crates/pika-backend/src/ui.rs::normalize_base`:
 * `"/"` or `""` -> `""`, `"/pika/"` -> `"/pika"`, `"pika/"` -> `"/pika"`.
 */
export function normalizeBasePath(base: string | undefined): string {
	const trimmed = (base ?? "").trim().replace(/\/+$/, "");
	if (trimmed === "" || trimmed === "/") return "";
	return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * Normalizes a relative path identically to Rust `crates/pika-backend/src/routing.rs::normalize_path`:
 * trims trailing `/` while preserving `"/"` for root.
 */
export function normalizeRelPath(path: string): string {
	const trimmed = path.replace(/\/+$/, "");
	return trimmed === "" ? "/" : trimmed;
}

export function validateCloudUid(uid: string): boolean {
	if (!uid || uid.length > 128) return false;
	if (uid.includes("%") || uid.includes("/") || uid.includes("\\")) return false;
	if (/[\x00-\x1f\x7f-\x9f]/.test(uid)) return false;
	if (uid === "." || uid === "..") return false;
	return true;
}

export function validateConversationId(convId: string): boolean {
	return /^cc_[A-Za-z0-9_-]{4,64}$/.test(convId);
}

/**
 * Builds the canonical Edge Service Binding URL:
 * `https://pika-edge.internal${normBase}/u/${encodeURIComponent(uid)}${relPath}`
 */
export function buildEdgeInternalUrl(
	basePath: string | undefined,
	uid: string,
	relPath: string,
	query?: string,
): string {
	if (!validateCloudUid(uid)) {
		throw new Error(`Invalid cloud UID: ${uid}`);
	}
	const normBase = normalizeBasePath(basePath);
	const normRel = relPath.startsWith("/") ? relPath : `/${relPath}`;
	const qs = query ? (query.startsWith("?") ? query : `?${query}`) : "";
	return `https://pika-edge.internal${normBase}/u/${encodeURIComponent(uid)}${normRel}${qs}`;
}

/**
 * Canonical UTF-8-length-prefixed HMAC signing string per RFC-010 §4.1.4 item 4:
 * `"pika-cloud-conv/v1\n" + dir + "\n" + keyId + "\n" + timestampMs + "\n"
 *  + utf8_bytes(uid) + ":" + uid + "\n" + utf8_bytes(convId) + ":" + convId + "\n"
 *  + method + "\n" + normalizedRelPath + "\n" + utf8_bytes(scopeExtra) + ":" + scopeExtra`
 */
export function buildHmacSigningInput(params: {
	dir: HmacDirection;
	keyId: HmacKeyId;
	timestampMs: number;
	uid: string;
	convId: string;
	method: string;
	relPath: string;
	scopeExtra?: string;
}): string {
	const scopeExtra = params.scopeExtra ?? "";
	const normPath = normalizeRelPath(params.relPath);
	const method = params.method.toUpperCase();
	return [
		HMAC_DOMAIN,
		params.dir,
		params.keyId,
		String(params.timestampMs),
		`${utf8ByteLength(params.uid)}:${params.uid}`,
		`${utf8ByteLength(params.convId)}:${params.convId}`,
		method,
		normPath,
		`${utf8ByteLength(scopeExtra)}:${scopeExtra}`,
	].join("\n");
}

async function importHmacKey(secret: string, usages: ("sign" | "verify")[]): Promise<CryptoKey> {
	return crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		usages,
	);
}

export async function computeHmacToken(secret: string, signingInput: string): Promise<string> {
	const key = await importHmacKey(secret, ["sign"]);
	const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
	return bytesToHex(new Uint8Array(sig));
}

export async function verifyHmacToken(secret: string, signingInput: string, tokenHex: string): Promise<boolean> {
	const sigBytes = hexToBytes(tokenHex);
	if (!sigBytes || sigBytes.byteLength !== 32) return false;
	const key = await importHmacKey(secret, ["verify"]);
	return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(signingInput));
}

export function resolveSendKeyId(env: Env): HmacKeyId {
	return env.PIKA_CLOUD_CONV_SEND_KEY?.trim() === "next" ? "next" : "primary";
}

export function resolveSecretForKeyId(env: Env, keyId: HmacKeyId): string | null {
	const raw = keyId === "next" ? env.PIKA_CLOUD_CONV_SECRET_NEXT : env.PIKA_CLOUD_CONV_SECRET;
	const trimmed = raw?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : null;
}

export async function signCloudConvHeaders(
	env: Env,
	params: {
		dir: HmacDirection;
		uid: string;
		convId: string;
		method: string;
		relPath: string;
		scopeExtra?: string;
		nowMs?: number;
	},
): Promise<Record<string, string>> {
	const keyId = resolveSendKeyId(env);
	const secret = resolveSecretForKeyId(env, keyId);
	if (!secret) {
		throw new Error(`Missing HMAC secret for send key "${keyId}"`);
	}
	const timestampMs = Math.trunc(params.nowMs ?? Date.now());
	const signingInput = buildHmacSigningInput({
		dir: params.dir,
		keyId,
		timestampMs,
		uid: params.uid,
		convId: params.convId,
		method: params.method,
		relPath: params.relPath,
		scopeExtra: params.scopeExtra ?? "",
	});
	const token = await computeHmacToken(secret, signingInput);
	const headers: Record<string, string> = {
		[HEADER_PROTO]: CLOUD_CONV_PROTO_VERSION,
		[HEADER_KEY_ID]: keyId,
		[HEADER_TIMESTAMP]: String(timestampMs),
		[HEADER_TOKEN]: token,
	};
	if (params.scopeExtra !== undefined && params.scopeExtra !== "") {
		headers[HEADER_SCOPE] = params.scopeExtra;
	}
	if (params.convId !== "") {
		headers[HEADER_CONV_ID] = params.convId;
	}
	return headers;
}

export type VerifyResult =
	| { ok: true; keyId: HmacKeyId; timestampMs: number; scopeExtra: string }
	| { ok: false; status: 400 | 401; code: string; message: string };

export async function verifyCloudConvRequest(
	request: Request,
	env: Env,
	expected: {
		dir: HmacDirection;
		uid: string;
		convId: string;
		relPath: string;
		requireScopeExtra?: boolean;
		nowMs?: number;
	},
): Promise<VerifyResult> {
	const proto = request.headers.get(HEADER_PROTO)?.trim();
	if (proto !== CLOUD_CONV_PROTO_VERSION) {
		return {
			ok: false,
			status: 400,
			code: "unsupported_protocol_version",
			message: `Expected ${HEADER_PROTO}: ${CLOUD_CONV_PROTO_VERSION}`,
		};
	}

	const keyIdRaw = request.headers.get(HEADER_KEY_ID)?.trim();
	if (keyIdRaw !== "primary" && keyIdRaw !== "next") {
		return { ok: false, status: 401, code: "unauthorized", message: "Invalid or missing HMAC key id" };
	}
	const keyId: HmacKeyId = keyIdRaw;

	const secret = resolveSecretForKeyId(env, keyId);
	if (!secret) {
		return { ok: false, status: 401, code: "unauthorized", message: "Requested HMAC key is not configured" };
	}

	const tsRaw = request.headers.get(HEADER_TIMESTAMP)?.trim();
	if (!tsRaw || !/^\d+$/.test(tsRaw)) {
		return { ok: false, status: 401, code: "unauthorized", message: "Invalid or missing HMAC timestamp" };
	}
	const timestampMs = Number(tsRaw);
	const nowMs = expected.nowMs ?? Date.now();
	if (!Number.isSafeInteger(timestampMs) || Math.abs(nowMs - timestampMs) > HMAC_MAX_SKEW_MS) {
		return { ok: false, status: 401, code: "unauthorized", message: "HMAC timestamp out of window" };
	}

	const token = request.headers.get(HEADER_TOKEN)?.trim();
	if (!token) {
		return { ok: false, status: 401, code: "unauthorized", message: "Missing HMAC token" };
	}

	const scopeExtra = request.headers.get(HEADER_SCOPE) ?? "";
	if (expected.requireScopeExtra && scopeExtra.length === 0) {
		return { ok: false, status: 401, code: "unauthorized", message: "Missing required HMAC scope binding" };
	}

	const signingInput = buildHmacSigningInput({
		dir: expected.dir,
		keyId,
		timestampMs,
		uid: expected.uid,
		convId: expected.convId,
		method: request.method,
		relPath: expected.relPath,
		scopeExtra,
	});
	const valid = await verifyHmacToken(secret, signingInput, token);
	if (!valid) {
		return { ok: false, status: 401, code: "unauthorized", message: "Invalid HMAC signature" };
	}
	return { ok: true, keyId, timestampMs, scopeExtra };
}

export async function secretFingerprint(secret: string | undefined): Promise<string | null> {
	const trimmed = secret?.trim();
	if (!trimmed) return null;
	return (await sha256Hex(trimmed)).slice(0, 12);
}

export async function buildAuthStatus(env: Env): Promise<{
	primaryFp: string | null;
	nextFp: string | null;
	sendKey: HmacKeyId;
	proto: string;
	workerVersion: string;
}> {
	const [primaryFp, nextFp] = await Promise.all([
		secretFingerprint(env.PIKA_CLOUD_CONV_SECRET),
		secretFingerprint(env.PIKA_CLOUD_CONV_SECRET_NEXT),
	]);
	return {
		primaryFp,
		nextFp,
		sendKey: resolveSendKeyId(env),
		proto: CLOUD_CONV_PROTO_VERSION,
		workerVersion: env.PIKA_CONV_VERSION?.trim() || WORKER_VERSION,
	};
}

export async function deriveDoName(uid: string, convId: string): Promise<string> {
	const uidHash = await sha256Hex(uid);
	return `v1:${uidHash}:${convId}`;
}
