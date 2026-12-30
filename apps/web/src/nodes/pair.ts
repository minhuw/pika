import { type MouseEvent, useCallback, useRef } from "react";
import { shortUserAgent } from "../lib/devices";
import {
	fingerprintBase64UrlToHex,
	fingerprintHexToBase64Url,
	formatPairLink,
	type PairTokenMode,
	type ParsedPairLink,
	sanitizeClientLabel,
	timing,
} from "./contract";

export const PENDING_PAIR_STORAGE_KEY = "pika:pending-pair";
const PENDING_PAIR_MAX_AGE_MS = timing.pairTokenTtlMs;

let pendingPairTimer: ReturnType<typeof setTimeout> | undefined;
let memoryPendingPair: { parsed: ParsedPairLink; savedAt: number } | undefined;
let memoryPendingPairTimer: ReturnType<typeof setTimeout> | undefined;

export const PAIR_ERROR_CODES: ReadonlySet<string> = new Set([
	"node_key_mismatch",
	"pair_token_expired",
	"pair_token_used",
	"pair_token_conflict",
	"pair_token_invalid",
	"pair_denied",
]);

export function isPairErrorCode(code: string | undefined): boolean {
	return code !== undefined && PAIR_ERROR_CODES.has(code);
}

interface StoredPendingPair {
	nodeId: string;
	hash: string;
	savedAt: number;
}

/**
 * Stashes `/pair/:nodeId`'s `#fragment` in `sessionStorage` before redirecting an unauthenticated user
 * to `/login?next=/pair/<nodeId>` so the secret never enters `?next=` query parameters or server logs.
 */
export function stashPendingPair(nodeId: string, hash: string): void {
	if (!nodeId || !hash || hash === "#") return;
	try {
		const payload: StoredPendingPair = { nodeId, hash, savedAt: Date.now() };
		window.sessionStorage.setItem(PENDING_PAIR_STORAGE_KEY, JSON.stringify(payload));
		if (pendingPairTimer) clearTimeout(pendingPairTimer);
		pendingPairTimer = setTimeout(() => clearPendingPair(), PENDING_PAIR_MAX_AGE_MS);
	} catch {
		// Storage may be unavailable in strict private contexts; degrade cleanly.
	}
}

/** Reads any stashed `#fragment` for `nodeId` from `sessionStorage` without mutating storage. */
export function peekPendingPair(nodeId: string): string | undefined {
	try {
		const raw = window.sessionStorage.getItem(PENDING_PAIR_STORAGE_KEY);
		if (!raw) return undefined;
		const parsed = JSON.parse(raw) as Partial<StoredPendingPair>;
		if (
			parsed.nodeId !== nodeId ||
			typeof parsed.hash !== "string" ||
			typeof parsed.savedAt !== "number" ||
			Date.now() - parsed.savedAt > PENDING_PAIR_MAX_AGE_MS
		) {
			clearPendingPair();
			return undefined;
		}
		return parsed.hash;
	} catch {
		return undefined;
	}
}

/** Clears any stashed `#fragment` from `sessionStorage` and cancels its expiry timer. */
export function clearPendingPair(): void {
	if (pendingPairTimer) {
		clearTimeout(pendingPairTimer);
		pendingPairTimer = undefined;
	}
	try {
		window.sessionStorage.removeItem(PENDING_PAIR_STORAGE_KEY);
	} catch {
		// Ignore storage errors in restricted contexts.
	}
}

/** Keeps a pasted pair link strictly in memory (never `history.state`) with the same 5-minute expiry timer. */
export function setMemoryPendingPair(parsed: ParsedPairLink): void {
	memoryPendingPair = { parsed, savedAt: Date.now() };
	if (memoryPendingPairTimer) clearTimeout(memoryPendingPairTimer);
	memoryPendingPairTimer = setTimeout(() => clearMemoryPendingPair(), PENDING_PAIR_MAX_AGE_MS);
}

/** Reads an in-memory pasted pair link for `nodeId` without mutating it. */
export function peekMemoryPendingPair(nodeId: string): ParsedPairLink | undefined {
	if (!memoryPendingPair) return undefined;
	if (Date.now() - memoryPendingPair.savedAt > PENDING_PAIR_MAX_AGE_MS) {
		clearMemoryPendingPair();
		return undefined;
	}
	if (nodeId && memoryPendingPair.parsed.nodeId !== nodeId) return undefined;
	return memoryPendingPair.parsed;
}

/** Clears the in-memory pasted pair link and its timer. */
export function clearMemoryPendingPair(): void {
	memoryPendingPair = undefined;
	if (memoryPendingPairTimer) {
		clearTimeout(memoryPendingPairTimer);
		memoryPendingPairTimer = undefined;
	}
}

/** Consumes and deletes any stashed `#fragment` for `nodeId` from `sessionStorage`. */
export function consumePendingPair(nodeId: string): string | undefined {
	const value = peekPendingPair(nodeId);
	clearPendingPair();
	return value;
}

/** Formats remaining milliseconds (clamped to the pair token TTL) as `M:SS` (`0:00` once expired). */
export function formatPairRemaining(remainingMs: number): string {
	const clampedMs = Math.min(Math.max(0, remainingMs), timing.pairTokenTtlMs);
	const remainingSec = Math.ceil(clampedMs / 1000);
	const minutes = Math.floor(remainingSec / 60);
	const seconds = remainingSec % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Formats remaining ms until monotonic `expiresMono` (`performance.now()`) as `M:SS`. */
export function formatMonoCountdown(expiresMono: number, monoNow: number = performance.now()): string {
	return formatPairRemaining(expiresMono - monoNow);
}

/** Formats remaining ms until `expiresAt` as `M:SS`, clamped to `pairTokenTtlMs` so clock skew never shows impossible durations. */
export function formatPairCountdown(expiresAt: number, now: number): string {
	return formatPairRemaining(expiresAt - now);
}

/**
 * Resolves a local monotonic `performance.now()` deadline for a pending pair request.
 * Prefers `remainingMs` from the node; if only a legacy wall-clock `expiresAt` is present and it lies in the past
 * (which can happen when this browser's wall clock is fast), returns `undefined` so the node decides expiry.
 */
export function resolvePairRequestDeadlineMono(req: {
	remainingMs?: number;
	expiresAt?: number;
	expiresMono?: number;
}): number | undefined {
	if (typeof req.expiresMono === "number" && Number.isFinite(req.expiresMono)) return req.expiresMono;
	if (typeof req.remainingMs === "number" && Number.isFinite(req.remainingMs)) {
		return performance.now() + Math.min(Math.max(0, req.remainingMs), timing.pairTokenTtlMs);
	}
	if (typeof req.expiresAt === "number" && Number.isFinite(req.expiresAt)) {
		const diff = req.expiresAt - Date.now();
		if (diff > 0) return performance.now() + Math.min(diff, timing.pairTokenTtlMs);
	}
	return undefined;
}

interface RemoveFailureStore {
	message: string | null;
	listeners: Set<() => void>;
}

const removeFailuresByClient = new WeakMap<object, RemoveFailureStore>();

function getRemoveFailureStore(client: object): RemoveFailureStore {
	let store = removeFailuresByClient.get(client);
	if (!store) {
		store = { message: null, listeners: new Set() };
		removeFailuresByClient.set(client, store);
	}
	return store;
}

/** Reads the persistent multi-machine removal failure banner for `client` (survives machine switches & unmounts). */
export function getRemoveFailure(client: object): string | null {
	return removeFailuresByClient.get(client)?.message ?? null;
}

/** Updates or clears the persistent multi-machine removal failure banner for `client`. */
export function setRemoveFailure(client: object, message: string | null): void {
	const store = getRemoveFailureStore(client);
	if (store.message === message) return;
	store.message = message;
	for (const listener of store.listeners) listener();
}

/** Subscribes to changes in the persistent removal failure banner for `client`. */
export function subscribeRemoveFailure(client: object, listener: () => void): () => void {
	const store = getRemoveFailureStore(client);
	store.listeners.add(listener);
	return () => {
		store.listeners.delete(listener);
	};
}

export function currentBrowserLabel(): string {
	if (typeof navigator === "undefined") return "This browser";
	return sanitizeClientLabel(shortUserAgent(navigator.userAgent), "This browser");
}

export function isMobileBrowserLabel(label: string): boolean {
	return /\b(?:iOS|iPhone|iPad|Android)\b/i.test(label);
}

/**
 * Builds the full one-time pair invite URL from `clients.pair_create` response using strictly this
 * browser's own origin (never any server-advertised URL).
 */
export function buildPairInviteUrl(params: {
	nodeId: string;
	pid: string;
	secret: string;
	nodeFingerprint: string;
	expiresAt?: number;
	apiOrigin?: string;
	apiBase?: string;
	mode?: PairTokenMode;
}): string {
	const nodeFingerprintB64 =
		fingerprintHexToBase64Url(params.nodeFingerprint) ??
		(fingerprintBase64UrlToHex(params.nodeFingerprint) ? params.nodeFingerprint : params.nodeFingerprint);

	let origin: string | undefined;
	let basePath: string | undefined;

	if (typeof window !== "undefined" && /^https?:\/\//i.test(window.location.origin)) {
		origin = window.location.origin;
		basePath = params.apiBase && params.apiBase !== "/" ? params.apiBase : "";
	} else if (params.apiOrigin && /^https?:\/\//i.test(params.apiOrigin)) {
		origin = params.apiOrigin.replace(/\/+$/, "");
		basePath = params.apiBase && params.apiBase !== "/" ? params.apiBase : "";
	}

	return formatPairLink({
		...(origin ? { origin } : {}),
		...(basePath ? { basePath } : {}),
		nodeId: params.nodeId,
		pid: params.pid,
		secret: params.secret,
		nodeFingerprintB64,
		...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
		mode: params.mode ?? "confirm_on_approver",
	});
}

/**
 * Normalizes a machine name for same-name clash detection: ignores case, accents (NFKD combining marks),
 * invisible/bidi formatting characters, and runs of Unicode whitespace. Does not chase look-alike letters.
 */
export function normalizeMachineName(raw: string): string {
	return raw
		.normalize("NFKD")
		.replace(/\p{Mn}+/gu, "")
		.replace(/\u034f|[\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufeff\uffa0]|\p{Cf}/gu, "")
		.replace(/[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g, " ")
		.trim()
		.toLowerCase();
}

/**
 * Formats a browser label received from another peer for display: strips bidi/invisible characters and caps at 40 chars,
 * and replaces any label containing the page's own reserved phrase "This browser" with "Unknown browser" so a peer can
 * never spoof the local browser badge.
 */
export function formatRemoteBrowserLabel(raw: string): string {
	const clean = sanitizeClientLabel(raw);
	if (/\bthis\s+browser\b/i.test(clean)) return "Unknown browser";
	return clean;
}

export interface SafeConfirmOptions {
	/** When set, clicks/keys are ignored for `cooldownMs` after this key changes (or after mount). */
	cooldownMs?: number;
	/** Changing this value restarts the `cooldownMs` window (e.g. list mutation signature). */
	cooldownKey?: string | number;
}

/**
 * Guards sensitive confirmation actions (`Connect`, `Allow`, `Remove`, legacy `Approve`) against
 * rapid activation within `cooldownMs` (e.g. `500 ms`) after a list/layout change.
 */
export function useSafeConfirmAction(onConfirm: () => void, disabled: boolean, options: SafeConfirmOptions = {}) {
	const { cooldownMs = 0, cooldownKey } = options;
	const armedAtRef = useRef(cooldownMs > 0 ? Date.now() + cooldownMs : 0);
	const prevKeyRef = useRef(cooldownKey);

	if (prevKeyRef.current !== cooldownKey) {
		prevKeyRef.current = cooldownKey;
		armedAtRef.current = cooldownMs > 0 ? Date.now() + cooldownMs : 0;
	}

	const onClick = useCallback(
		(event: MouseEvent<HTMLButtonElement>) => {
			if (disabled || (cooldownMs > 0 && Date.now() < armedAtRef.current)) {
				event.preventDefault();
				return;
			}
			onConfirm();
		},
		[cooldownMs, disabled, onConfirm],
	);

	return { onClick };
}
