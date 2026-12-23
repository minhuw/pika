import { MAX_SB_CALLS_CHAIN, MAX_SB_CALLS_FLUSH, SB_BUDGET_EXHAUSTED } from "./types.ts";

const decoder = new TextDecoder("utf-8", { fatal: true });

export type BoundedBodyResult =
	| { ok: true; text: string; bytes: Uint8Array }
	| { ok: false; status: 400 | 413 | 415; code: string; message: string };

/**
 * Reads an HTTP request body up to `maxBytes` via streaming before UTF-8 decoding or `JSON.parse`,
 * rejecting any non-empty `Content-Encoding` with `415` and any oversized payload with `413`.
 */
export async function readBodyBounded(request: Request, maxBytes: number): Promise<BoundedBodyResult> {
	const contentEncoding = request.headers.get("content-encoding")?.trim();
	if (contentEncoding && contentEncoding.length > 0) {
		return {
			ok: false,
			status: 415,
			code: "unsupported_media_type",
			message: "Content-Encoding is not accepted on cloud conversation endpoints",
		};
	}

	const contentLengthRaw = request.headers.get("content-length")?.trim();
	if (contentLengthRaw !== undefined && contentLengthRaw !== "") {
		if (!/^\d+$/.test(contentLengthRaw)) {
			return { ok: false, status: 400, code: "bad_request", message: "Invalid Content-Length header" };
		}
		const contentLength = Number(contentLengthRaw);
		if (!Number.isSafeInteger(contentLength) || contentLength > maxBytes) {
			return { ok: false, status: 413, code: "payload_too_large", message: `Body exceeds ${maxBytes} bytes` };
		}
	}

	if (!request.body) {
		return { ok: true, text: "", bytes: new Uint8Array(0) };
	}

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel("body_exceeds_limit").catch(() => {});
				return {
					ok: false,
					status: 413,
					code: "payload_too_large",
					message: `Body exceeds ${maxBytes} bytes`,
				};
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}

	try {
		const text = decoder.decode(merged);
		return { ok: true, text, bytes: merged };
	} catch {
		return { ok: false, status: 400, code: "invalid_utf8", message: "Request body is not valid UTF-8" };
	}
}

/**
 * Recursively normalizes lone UTF-16 surrogates via `toWellFormed()` consistently BEFORE
 * hashing, Pi admission, and archive projection (RFC-010 §4.2.2 & §4.2.3).
 */
export function sanitizeWellFormed<T>(value: T): T {
	if (typeof value === "string") {
		return value.toWellFormed() as T;
	}
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeWellFormed(item)) as T;
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			out[k.toWellFormed()] = sanitizeWellFormed(v);
		}
		return out as T;
	}
	return value;
}

/**
 * Validates and trims a response language name identically to
 * `packages/agent-modules/language/index.ts` and `packages/protocol/src/protocol.ts`.
 */
export function normalizeAgentLanguage(value: unknown): string | undefined {
	if (typeof value !== "string" || /\p{Cc}/u.test(value)) return undefined;
	const name = value.trim();
	const length = [...name].length;
	return length >= 1 && length <= 40 && !/^(?:reset|default)$/i.test(name) ? name : undefined;
}

const REQUEST_ID_RE = /^[\x21-\x7E]{1,128}$/;

export const RESERVED_REQUEST_ID_PREFIXES = [
	"resume:",
	"compaction:",
	"lang-sync:",
	"pika-internal:",
] as const;

export function validateRequestId(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
	if (typeof raw !== "string" || !REQUEST_ID_RE.test(raw)) {
		return { ok: false, message: "requestId must be 1..128 printable ASCII characters with no whitespace" };
	}
	if (RESERVED_REQUEST_ID_PREFIXES.some((prefix) => raw.startsWith(prefix))) {
		return { ok: false, message: "requestId uses a reserved prefix" };
	}
	return { ok: true, value: raw };
}

export class ControlPlaneConfigUnavailableError extends Error {
	readonly code = "control_plane_config_unavailable";

	constructor(message = "Control-plane configuration refresh failed or conversation is paused") {
		super(message);
		this.name = "ControlPlaneConfigUnavailableError";
	}
}

export class ServiceBindingBudgetExhaustedError extends Error {
	readonly code = SB_BUDGET_EXHAUSTED;

	constructor(message = "Service binding invocation budget exhausted; yielding to next alarm") {
		super(message);
		this.name = "ServiceBindingBudgetExhaustedError";
	}
}

/**
 * Shared per-chain Service Binding invocation budget (RFC-010 §4.2.2 item 5):
 * caps cumulative Service Binding calls per invocation chain at `<= 24` (below platform 32)
 * and archive flush steps at `<= 8`.
 */
export class ServiceBindingBudget {
	#used = 0;
	#flushUsed = 0;
	readonly maxTotal: number;
	readonly maxFlush: number;

	constructor(maxTotal = MAX_SB_CALLS_CHAIN, maxFlush = MAX_SB_CALLS_FLUSH) {
		this.maxTotal = maxTotal;
		this.maxFlush = maxFlush;
	}

	get used(): number {
		return this.#used;
	}

	get remaining(): number {
		return Math.max(0, this.maxTotal - this.#used);
	}

	canConsume(kind: "general" | "flush" = "general"): boolean {
		if (this.#used >= this.maxTotal) return false;
		if (kind === "flush" && this.#flushUsed >= this.maxFlush) return false;
		return true;
	}

	tryConsume(kind: "general" | "flush" = "general"): boolean {
		if (!this.canConsume(kind)) return false;
		this.#used++;
		if (kind === "flush") this.#flushUsed++;
		return true;
	}
}

interface GenerationWaiter {
	resolve: (release: () => void) => void;
	reject: (err: unknown) => void;
	signal?: AbortSignal;
	onAbort?: () => void;
}

/**
 * Module-level split isolate semaphore (RFC-010 §4.2.2 item 5):
 * - Heavy HTTP reads/exports fail fast (`tryAcquireRead()` -> `503 isolate_busy`) when at capacity.
 * - Already-admitted `202` LLM generations wait asynchronously (`acquireGeneration()`) instead of
 *   throwing `503` into `pi-ai` retry loops!
 */
export class IsolateSemaphore {
	readonly maxReads: number;
	readonly maxGenerations: number;
	#activeReads = 0;
	#activeGenerations = 0;
	#genQueue: GenerationWaiter[] = [];

	constructor(maxReads = 4, maxGenerations = 4) {
		this.maxReads = maxReads;
		this.maxGenerations = maxGenerations;
	}

	get activeReads(): number {
		return this.#activeReads;
	}

	get activeGenerations(): number {
		return this.#activeGenerations;
	}

	get queuedGenerations(): number {
		return this.#genQueue.length;
	}

	tryAcquireRead(): (() => void) | null {
		if (this.#activeReads >= this.maxReads) return null;
		this.#activeReads++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#activeReads = Math.max(0, this.#activeReads - 1);
		};
	}

	acquireGeneration(signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) {
			return Promise.reject(signal.reason ?? new Error("Aborted"));
		}
		if (this.#activeGenerations < this.maxGenerations) {
			this.#activeGenerations++;
			return Promise.resolve(this.#makeGenRelease());
		}
		return new Promise<() => void>((resolve, reject) => {
			const waiter: GenerationWaiter = { resolve, reject, signal };
			if (signal) {
				const onAbort = () => {
					const idx = this.#genQueue.indexOf(waiter);
					if (idx >= 0) this.#genQueue.splice(idx, 1);
					reject(signal.reason ?? new Error("Aborted"));
				};
				waiter.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			this.#genQueue.push(waiter);
		});
	}

	#makeGenRelease(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			while (this.#genQueue.length > 0) {
				const next = this.#genQueue.shift()!;
				if (next.signal && next.onAbort) {
					next.signal.removeEventListener("abort", next.onAbort);
				}
				if (next.signal?.aborted) {
					continue;
				}
				next.resolve(this.#makeGenRelease());
				return;
			}
			this.#activeGenerations = Math.max(0, this.#activeGenerations - 1);
		};
	}
}

export const isolateSemaphore = new IsolateSemaphore(4, 4);

export function jsonResponse(
	body: unknown,
	status = 200,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store",
			...(extraHeaders ?? {}),
		},
	});
}

export function errorResponse(
	status: number,
	code: string,
	message?: string,
	extra?: Record<string, unknown>,
	extraHeaders?: Record<string, string>,
): Response {
	return jsonResponse(
		{
			error: code,
			...(message ? { message } : {}),
			...(extra ?? {}),
		},
		status,
		extraHeaders,
	);
}
