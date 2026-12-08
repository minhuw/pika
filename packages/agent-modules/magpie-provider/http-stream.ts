/** Shared plain-object guard and abortable bounded HTTP body helpers for magpie-provider. */

export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Races `operation` against `signal`, rejecting via `makeAbortError` even if the transport ignores abort. */
export function abortable<T>(
	operation: Promise<T>,
	signal: AbortSignal,
	makeAbortError: (signal: AbortSignal) => unknown = (s) => s.reason,
	onLateResolve?: (value: T) => void,
): Promise<T> {
	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (cb: () => void) => {
			if (settled) return;
			settled = true;
			signal.removeEventListener("abort", onAbort);
			cb();
		};
		const onAbort = () => finish(() => reject(makeAbortError(signal)));
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) return onAbort();
		operation.then(
			(v) => (settled ? onLateResolve?.(v) : finish(() => resolve(v))),
			(e) => finish(() => reject(e)),
		);
	});
}

type StreamOpts = {
	maxBytes: number;
	signal?: AbortSignal;
	onTooLarge?: () => Error;
	onMissingBody?: () => Error;
	makeAbortError?: (signal: AbortSignal) => unknown;
	awaitCancel?: boolean;
};
export type ReadBoundedBytesOptions = StreamOpts & { overflow: "reject" | "truncate" };

export function exceedsContentLength(response: Response, maxBytes: number): boolean {
	const len = response.headers.get("content-length")?.trim();
	return Boolean(len && /^\d+$/.test(len) && Number(len) > maxBytes);
}

export async function streamBoundedResponse<T>(
	response: Response,
	opts: StreamOpts & { rejectOverflow?: boolean },
	onChunk: (chunk: Uint8Array | undefined, done: boolean) => { stop: true; value: T } | undefined,
): Promise<T | undefined> {
	const { maxBytes, signal, rejectOverflow = true, onMissingBody, awaitCancel = false } = opts;
	const onTooLarge = opts.onTooLarge ?? (() => new Error("Response too large"));
	const makeAbortError = opts.makeAbortError ?? ((s: AbortSignal) => s.reason);
	const stop = async (target: { cancel(reason?: unknown): Promise<void> } | null | undefined, reason?: unknown) => {
		const p = target?.cancel(reason).catch(() => {});
		if (awaitCancel) await p;
	};
	if (signal?.aborted) {
		await stop(response.body, signal.reason);
		throw makeAbortError(signal);
	}
	if (rejectOverflow && exceedsContentLength(response, maxBytes)) {
		await stop(response.body);
		throw onTooLarge();
	}
	if (!response.body) {
		if (onMissingBody) throw onMissingBody();
		return undefined;
	}
	const reader = response.body.getReader();
	const onAbort = () => void reader.cancel(signal?.reason).catch(() => {});
	signal?.addEventListener("abort", onAbort, { once: true });
	let totalBytes = 0;
	try {
		while (true) {
			if (signal?.aborted) throw makeAbortError(signal);
			const read = reader.read();
			const { value, done } = signal ? await abortable(read, signal, makeAbortError) : await read;
			if (signal?.aborted) throw makeAbortError(signal);
			if (rejectOverflow && value?.byteLength && (totalBytes += value.byteLength) > maxBytes) throw onTooLarge();
			const step = onChunk(value, done);
			if (step?.stop) return step.value;
			if (done) return undefined;
		}
	} finally {
		signal?.removeEventListener("abort", onAbort);
		await stop(reader);
		reader.releaseLock();
	}
}

export async function readBoundedBytes(response: Response, options: ReadBoundedBytesOptions): Promise<Buffer> {
	const { maxBytes, overflow } = options;
	const chunks: Uint8Array[] = [];
	let size = 0;
	await streamBoundedResponse<void>(response, { ...options, rejectOverflow: overflow === "reject" }, (value, done) => {
		if (done || !value?.byteLength) return undefined;
		const rem = maxBytes - size;
		const slice = overflow === "truncate" && value.byteLength > rem ? value.subarray(0, rem) : value;
		chunks.push(slice);
		size += slice.byteLength;
		return overflow === "truncate" && size >= maxBytes ? { stop: true, value: undefined } : undefined;
	});
	return Buffer.concat(chunks, size);
}
