import type { WebSocketLike } from "./socket";

export type DevLatencyPreset = "off" | "150ms" | "300ms" | "bursty";

export interface DevLatencyProfile {
	readonly preset: DevLatencyPreset;
	readonly label: string;
	/** Target round-trip latency in ms (split evenly across outbound and inbound). */
	readonly rttMs: number;
	/** Symmetric round-trip jitter (+/- ms, split evenly across directions). */
	readonly jitterMs: number;
	/** Optional inbound stall window in ms that holds incoming frames and releases them as a FIFO burst. */
	readonly inboundBurstMs: number;
	/** Spacing in ms between inbound burst stall windows when `inboundBurstMs > 0`. */
	readonly inboundBurstIntervalMs: number;
}

export interface DevLatencyState {
	readonly preset: DevLatencyPreset;
	readonly profile: DevLatencyProfile;
	readonly hudEnabled: boolean;
	readonly failNext: string | null;
}

export interface DevLatencyStats {
	readonly outboundFrames: number;
	readonly inboundFrames: number;
	readonly lastOutboundDelayMs: number;
	readonly lastInboundDelayMs: number;
}

export const DEV_LATENCY_HUD_STORAGE_KEY = "pika.dev.latencyHud";
export const DEV_LATENCY_PRESET_STORAGE_KEY = "pika.dev.latencyPreset";

export const DEV_LATENCY_PRESETS: Readonly<Record<DevLatencyPreset, DevLatencyProfile>> = Object.freeze({
	off: Object.freeze({
		preset: "off",
		label: "0ms (Off)",
		rttMs: 0,
		jitterMs: 0,
		inboundBurstMs: 0,
		inboundBurstIntervalMs: 0,
	}),
	"150ms": Object.freeze({
		preset: "150ms",
		label: "150ms ± 25ms",
		rttMs: 150,
		jitterMs: 25,
		inboundBurstMs: 0,
		inboundBurstIntervalMs: 0,
	}),
	"300ms": Object.freeze({
		preset: "300ms",
		label: "300ms ± 60ms",
		rttMs: 300,
		jitterMs: 60,
		inboundBurstMs: 0,
		inboundBurstIntervalMs: 0,
	}),
	bursty: Object.freeze({
		preset: "bursty",
		label: "300ms + Bursty",
		rttMs: 300,
		jitterMs: 60,
		inboundBurstMs: 180,
		inboundBurstIntervalMs: 750,
	}),
});

function isDevLatencyPreset(value: string | null): value is DevLatencyPreset {
	return value === "off" || value === "150ms" || value === "300ms" || value === "bursty";
}

function readStorageItem(key: string): string | null {
	try {
		return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
	} catch {
		return null;
	}
}

function writeStorageItem(key: string, value: string | null): void {
	try {
		if (typeof localStorage === "undefined") return;
		if (value === null) localStorage.removeItem(key);
		else localStorage.setItem(key, value);
	} catch {
		// Ignore restricted storage contexts.
	}
}

function nowMs(): number {
	return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Per-direction strict FIFO delay queue.
 * Enforces `deliverAt = Math.max(now + delay, lastDeliverAt)` and drains queued callbacks in exact
 * insertion order from a single timer, guaranteeing encrypted `NodeChannel` `rec.n` counters can
 * never reorder or trigger `out_of_order` closes.
 */
class FifoDelayQueue {
	readonly #queue: Array<{ deliverAt: number; run: () => void }> = [];
	#lastDeliverAt = 0;
	#timer: ReturnType<typeof setTimeout> | null = null;
	#disposed = false;

	get isEmpty(): boolean {
		return this.#queue.length === 0;
	}

	enqueue(delayMs: number, run: () => void, minDeliverAt = 0): number {
		if (this.#disposed) return 0;
		const now = nowMs();
		const clampedDelay = Math.max(0, delayMs);
		const candidate = Math.max(now + clampedDelay, minDeliverAt);
		if (clampedDelay === 0 && minDeliverAt <= now && this.#queue.length === 0) {
			this.#lastDeliverAt = Math.max(this.#lastDeliverAt, now);
			run();
			return 0;
		}
		const deliverAt = Math.max(candidate, this.#lastDeliverAt);
		this.#lastDeliverAt = deliverAt;
		this.#queue.push({ deliverAt, run });
		if (this.#timer === null) {
			this.#scheduleNext(now);
		}
		return Math.max(0, deliverAt - now);
	}

	clear(): void {
		this.#disposed = true;
		this.#queue.length = 0;
		if (this.#timer !== null) {
			clearTimeout(this.#timer);
			this.#timer = null;
		}
	}

	#scheduleNext(currentNow: number): void {
		if (this.#disposed || this.#queue.length === 0) return;
		const head = this.#queue[0]!;
		const waitMs = Math.max(0, Math.ceil(head.deliverAt - currentNow));
		this.#timer = setTimeout(() => {
			this.#timer = null;
			this.#drain();
		}, waitMs);
	}

	#drain(): void {
		if (this.#disposed) return;
		const now = nowMs();
		while (this.#queue.length > 0 && !this.#disposed) {
			const head = this.#queue[0]!;
			if (head.deliverAt > now + 0.5) break;
			this.#queue.shift();
			head.run();
		}
		if (this.#queue.length > 0 && !this.#disposed) {
			this.#scheduleNext(nowMs());
		}
	}
}

/**
 * Runtime controller for synthetic dev relay latency, jitter, inbound bursts, opt-in HUD visibility,
 * and opt-in single-shot RPC fault injection. Exposed on `window.__PIKA_LATENCY__` in dev builds.
 */
export class DevLatencyController {
	#state: DevLatencyState;
	#listeners = new Set<() => void>();
	#outboundFrames = 0;
	#inboundFrames = 0;
	#lastOutboundDelayMs = 0;
	#lastInboundDelayMs = 0;

	constructor(initial?: { preset?: DevLatencyPreset; hudEnabled?: boolean; persist?: boolean }) {
		const storedPreset = initial?.preset ?? readStorageItem(DEV_LATENCY_PRESET_STORAGE_KEY);
		const preset: DevLatencyPreset = isDevLatencyPreset(storedPreset) ? storedPreset : "off";
		const hudEnabled = initial?.hudEnabled ?? readStorageItem(DEV_LATENCY_HUD_STORAGE_KEY) === "1";
		this.#state = Object.freeze({
			preset,
			profile: DEV_LATENCY_PRESETS[preset],
			hudEnabled,
			failNext: null,
		});
	}

	getState = (): DevLatencyState => this.#state;

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};

	setPreset(preset: DevLatencyPreset): void {
		if (!isDevLatencyPreset(preset)) return;
		const profile = DEV_LATENCY_PRESETS[preset];
		if (this.#state.preset === preset && this.#state.profile === profile) return;
		this.#state = Object.freeze({ ...this.#state, preset, profile });
		writeStorageItem(DEV_LATENCY_PRESET_STORAGE_KEY, preset === "off" ? null : preset);
		this.#emit();
	}

	setCustom(rttMs: number, jitterMs = 0, inboundBurstMs = 0, inboundBurstIntervalMs = 750): void {
		const safeRtt = Math.max(0, Math.round(rttMs));
		const safeJitter = Math.max(0, Math.round(jitterMs));
		const safeBurst = Math.max(0, Math.round(inboundBurstMs));
		const safeInterval = Math.max(50, Math.round(inboundBurstIntervalMs));
		const preset: DevLatencyPreset = safeRtt === 0 && safeJitter === 0 && safeBurst === 0 ? "off" : safeBurst > 0 ? "bursty" : "300ms";
		const label =
			safeRtt === 0 && safeJitter === 0 && safeBurst === 0
				? "0ms (Off)"
				: safeBurst > 0
					? `${safeRtt}ms ± ${safeJitter}ms + ${safeBurst}ms burst`
					: safeJitter > 0
						? `${safeRtt}ms ± ${safeJitter}ms`
						: `${safeRtt}ms`;
		const profile: DevLatencyProfile = Object.freeze({
			preset,
			label,
			rttMs: safeRtt,
			jitterMs: safeJitter,
			inboundBurstMs: safeBurst,
			inboundBurstIntervalMs: safeBurst > 0 ? safeInterval : 0,
		});
		this.#state = Object.freeze({ ...this.#state, preset, profile });
		this.#emit();
	}

	setHudEnabled(enabled: boolean): void {
		const next = Boolean(enabled);
		if (this.#state.hudEnabled === next) return;
		this.#state = Object.freeze({ ...this.#state, hudEnabled: next });
		writeStorageItem(DEV_LATENCY_HUD_STORAGE_KEY, next ? "1" : null);
		this.#emit();
	}

	setFailNext(method: string | null): void {
		const normalized = method && method.trim().length > 0 ? method.trim() : null;
		if (this.#state.failNext === normalized) return;
		this.#state = Object.freeze({ ...this.#state, failNext: normalized });
		this.#emit();
	}

	consumeFailNext(method: string): boolean {
		if (this.#state.failNext !== method) return false;
		this.#state = Object.freeze({ ...this.#state, failNext: null });
		this.#emit();
		return true;
	}

	reset(): void {
		this.#outboundFrames = 0;
		this.#inboundFrames = 0;
		this.#lastOutboundDelayMs = 0;
		this.#lastInboundDelayMs = 0;
		this.#state = Object.freeze({
			preset: "off",
			profile: DEV_LATENCY_PRESETS.off,
			hudEnabled: this.#state.hudEnabled,
			failNext: null,
		});
		writeStorageItem(DEV_LATENCY_PRESET_STORAGE_KEY, null);
		this.#emit();
	}

	getStats(): DevLatencyStats {
		return {
			outboundFrames: this.#outboundFrames,
			inboundFrames: this.#inboundFrames,
			lastOutboundDelayMs: this.#lastOutboundDelayMs,
			lastInboundDelayMs: this.#lastInboundDelayMs,
		};
	}

	/** @internal */
	recordFrame(direction: "outbound" | "inbound", delayMs: number): void {
		if (direction === "outbound") {
			this.#outboundFrames++;
			this.#lastOutboundDelayMs = Math.round(delayMs);
		} else {
			this.#inboundFrames++;
			this.#lastInboundDelayMs = Math.round(delayMs);
		}
	}

	#emit(): void {
		for (const listener of this.#listeners) listener();
	}
}

let sharedController: DevLatencyController | null = null;

export function getDevLatencyController(): DevLatencyController {
	if (!sharedController) {
		sharedController = new DevLatencyController();
	}
	return sharedController;
}

export function installDevLatencyGlobal(controller: DevLatencyController = getDevLatencyController()): DevLatencyController {
	if (typeof window !== "undefined") {
		window.__PIKA_LATENCY__ = controller;
	}
	return controller;
}

export function subscribeDevLatency(listener: () => void): () => void {
	return getDevLatencyController().subscribe(listener);
}

export function getDevLatencyState(): DevLatencyState {
	return getDevLatencyController().getState();
}

export function isDevLatencyHudEnabled(): boolean {
	return getDevLatencyController().getState().hudEnabled;
}

function sampleOneWayDelay(profile: DevLatencyProfile, rng: () => number): number {
	const halfRtt = profile.rttMs / 2;
	const halfJitter = profile.jitterMs / 2;
	if (halfRtt <= 0 && halfJitter <= 0) return 0;
	const offset = halfJitter > 0 ? (rng() * 2 - 1) * halfJitter : 0;
	return Math.max(0, halfRtt + offset);
}

/**
 * Wraps a `WebSocketLike` transport with per-direction strict monotonic FIFO delay queues.
 * When the active profile is `"off"` and queues are empty, frames pass through synchronously with
 * zero timer overhead. Never touches encrypted `NodeChannel` payload bytes or `rec.n` counters.
 */
export function wrapWebSocketWithLatency(
	raw: WebSocketLike,
	controller: DevLatencyController = getDevLatencyController(),
	rng: () => number = Math.random,
): WebSocketLike {
	const outbound = new FifoDelayQueue();
	const inbound = new FifoDelayQueue();
	let localClosed = false;
	let burstHoldUntil = 0;
	let nextBurstAt: number | null = null;

	const computeInboundBurstFloor = (profile: DevLatencyProfile, now: number): number => {
		if (profile.inboundBurstMs <= 0) {
			burstHoldUntil = 0;
			nextBurstAt = null;
			return 0;
		}
		if (nextBurstAt === null || now >= nextBurstAt) {
			burstHoldUntil = now + profile.inboundBurstMs;
			nextBurstAt = burstHoldUntil + profile.inboundBurstIntervalMs;
		}
		return now < burstHoldUntil ? burstHoldUntil : 0;
	};

	const wrapper: WebSocketLike = {
		get readyState() {
			return raw.readyState;
		},
		onopen: null,
		onmessage: null,
		onclose: null,
		onerror: null,
		send(text: string): void {
			if (localClosed) return;
			const profile = controller.getState().profile;
			const delay = sampleOneWayDelay(profile, rng);
			const effective = outbound.enqueue(delay, () => {
				if (!localClosed && raw.readyState === 1) {
					raw.send(text);
				}
			});
			controller.recordFrame("outbound", effective);
		},
		close(code?: number, reason?: string): void {
			if (localClosed) return;
			localClosed = true;
			outbound.clear();
			inbound.clear();
			raw.close(code, reason);
		},
	};

	raw.onopen = (event) => {
		if (localClosed) return;
		const profile = controller.getState().profile;
		const delay = sampleOneWayDelay(profile, rng);
		inbound.enqueue(delay, () => {
			if (!localClosed) wrapper.onopen?.(event);
		});
	};

	raw.onmessage = (event) => {
		if (localClosed) return;
		const profile = controller.getState().profile;
		const now = nowMs();
		const delay = sampleOneWayDelay(profile, rng);
		const burstFloor = computeInboundBurstFloor(profile, now);
		const effective = inbound.enqueue(
			delay,
			() => {
				if (!localClosed) wrapper.onmessage?.(event);
			},
			burstFloor,
		);
		controller.recordFrame("inbound", effective);
	};

	raw.onclose = (event) => {
		if (localClosed) return;
		const profile = controller.getState().profile;
		const delay = sampleOneWayDelay(profile, rng);
		inbound.enqueue(delay, () => {
			if (!localClosed) wrapper.onclose?.(event);
		});
	};

	raw.onerror = (event) => {
		if (localClosed) return;
		wrapper.onerror?.(event);
	};

	return wrapper;
}

/**
 * Returns a `NodeSocketOptions.create` factory that wraps sockets with the shared FIFO latency
 * injector and exposes `window.__PIKA_LATENCY__`. Call only behind `import.meta.env.DEV` (or tests)
 * so production bundles eliminate this module completely.
 */
export function createDevLatencySocketFactory(
	baseCreate?: (url: string) => WebSocketLike,
	controller?: DevLatencyController,
): (url: string) => WebSocketLike {
	const activeController = controller ?? installDevLatencyGlobal();
	const makeSocket = baseCreate ?? ((url: string) => new WebSocket(url));
	return (url: string) => wrapWebSocketWithLatency(makeSocket(url), activeController);
}

declare global {
	interface Window {
		__PIKA_LATENCY__?: DevLatencyController;
	}
}
