/** Shared plain-object guard and abortable bounded HTTP body helpers for magpie-provider. */

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Races `operation` against `signal`, rejecting via `makeAbortError` even if the transport ignores abort. */
export function abortable<T>(
	operation: Promise<T>,
	signal: AbortSignal,
	makeAbortError: (signal: AbortSignal) => unknown = (s) => s.reason,
): Promise<T> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const cleanup = () => signal.removeEventListener("abort", onAbort);
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(makeAbortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) {
			onAbort();
			return;
		}
		operation.then(
			(value) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve(value);
			},
			(error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
}

export interface ReadBoundedBytesOptions {
	maxBytes: number;
	signal?: AbortSignal;
	/** `"reject"` throws `onTooLarge()` when exceeding `maxBytes`; `"truncate"` stops cleanly at `maxBytes`. */
	overflow: "reject" | "truncate";
	onTooLarge?: () => Error;
	onMissingBody?: () => Error;
	makeAbortError?: (signal: AbortSignal) => unknown;
	/** If true, awaits `reader.cancel()` in `finally` (otherwise fires-and-forgets to avoid hanging slow remotes). */
	awaitCancel?: boolean;
}

export function exceedsContentLength(response: Response, maxBytes: number): boolean {
	const raw = response.headers.get("content-length")?.trim();
	if (!raw || !/^\d+$/.test(raw)) return false;
	return Number(raw) > maxBytes;
}

export async function readBoundedBytes(response: Response, options: ReadBoundedBytesOptions): Promise<Buffer> {
	const {
		maxBytes,
		signal,
		overflow,
		onTooLarge = () => new Error("Response too large"),
		onMissingBody,
		makeAbortError = (s: AbortSignal) => s.reason,
		awaitCancel = false,
	} = options;

	if (signal?.aborted) {
		const p = response.body?.cancel(signal.reason).catch(() => {});
		if (awaitCancel) await p;
		throw makeAbortError(signal);
	}
	if (overflow === "reject" && exceedsContentLength(response, maxBytes)) {
		const p = response.body?.cancel().catch(() => {});
		if (awaitCancel) await p;
		throw onTooLarge();
	}
	if (!response.body) {
		if (onMissingBody) throw onMissingBody();
		return Buffer.alloc(0);
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	const onAbort = () => {
		void reader.cancel(signal?.reason).catch(() => {});
	};
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		while (overflow === "reject" || size < maxBytes) {
			if (signal?.aborted) throw makeAbortError(signal);
			const readPromise = reader.read();
			const { value, done } = signal
				? await abortable(readPromise, signal, makeAbortError)
				: await readPromise;
			if (signal?.aborted) throw makeAbortError(signal);
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			if (overflow === "truncate") {
				const remaining = maxBytes - size;
				if (value.byteLength >= remaining) {
					chunks.push(value.byteLength === remaining ? value : value.subarray(0, remaining));
					size = maxBytes;
					break;
				}
				chunks.push(value);
				size += value.byteLength;
			} else {
				size += value.byteLength;
				if (size > maxBytes) throw onTooLarge();
				chunks.push(value);
			}
		}
		if (signal?.aborted) throw makeAbortError(signal);
		return Buffer.concat(chunks, size);
	} finally {
		signal?.removeEventListener("abort", onAbort);
		const cancelPromise = reader.cancel().catch(() => {});
		if (awaitCancel) await cancelPromise;
		reader.releaseLock();
	}
}
