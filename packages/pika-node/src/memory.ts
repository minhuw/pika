import { execFile } from "node:child_process";
import { readFile as readFileAsync } from "node:fs/promises";
import { freemem, totalmem } from "node:os";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

export const AGENT_MEMORY_FLOOR_BYTES = 2 * GiB;
export const PREWARM_MEMORY_FLOOR_BYTES = 3 * GiB;
export const DEFAULT_OPTIONAL_HEADROOM_BYTES = 256 * MiB;

export interface MemorySample {
	free: number;
	total: number;
}

export type MemoryProvider = () => MemorySample;

export type FreshMemoryProbe = (maxAgeMs?: number, timeoutMs?: number) => Promise<MemorySample | undefined>;

export interface MemoryBudgetOptions {
	memoryProvider?: MemoryProvider;
	freshSample?: FreshMemoryProbe;
}

export type OptionalReservationResult =
	| { ok: true; release: () => void; sample: MemorySample }
	| { ok: false; reason: "timeout" | "memory_pressured"; sample?: MemorySample };

let cachedAvailMem: { at: number; free: number; total: number; isOsProbe: boolean } | undefined;
let availMemRefreshPromise: Promise<MemorySample | undefined> | undefined;
let lastOsProbeAttemptAt = 0;

export function memoryFloorBytes(total: number): number {
	return Math.max(AGENT_MEMORY_FLOOR_BYTES, Math.floor(0.1 * total));
}

export function prewarmMemoryFloorBytes(total: number): number {
	return Math.max(PREWARM_MEMORY_FLOOR_BYTES, Math.floor(0.2 * total));
}

export function parseDarwinVmStatBytes(out: string): number | undefined {
	const pageMatch = /page size of (\d+) bytes/i.exec(out);
	const pageSize = pageMatch?.[1] ? Number(pageMatch[1]) : 4096;
	const metric = (label: string): number => {
		const m = new RegExp(`${label}:\\s+(\\d+)`, "i").exec(out);
		return m?.[1] ? Number(m[1]) : 0;
	};
	const pages = metric("Pages free") + metric("Pages inactive") + metric("Pages speculative") + metric("Pages purgeable");
	return pages > 0 ? pages * pageSize : undefined;
}

export function parseLinuxMeminfoAvailableBytes(text: string): number | undefined {
	const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
	return m?.[1] ? Number(m[1]) * 1024 : undefined;
}

function runOsAvailMemProbe(timeoutMs: number): Promise<MemorySample | undefined> {
	lastOsProbeAttemptAt = Date.now();
	if (process.platform === "darwin") {
		return new Promise<MemorySample | undefined>((resolve) => {
			let settled = false;
			const finish = (sample: MemorySample | undefined) => {
				if (settled) return;
				settled = true;
				resolve(sample);
			};
			const child = execFile("/usr/bin/vm_stat", [], { encoding: "utf8", timeout: timeoutMs }, (error, stdout) => {
				if (error || typeof stdout !== "string") {
					finish(undefined);
					return;
				}
				const total = totalmem();
				const baseFree = freemem();
				const parsed = parseDarwinVmStatBytes(stdout);
				const free = parsed !== undefined && parsed > baseFree ? parsed : baseFree;
				const sample = { free, total };
				cachedAvailMem = { at: Date.now(), isOsProbe: true, ...sample };
				finish(sample);
			});
			child.unref?.();
		});
	}
	if (process.platform === "linux") {
		return readFileAsync("/proc/meminfo", "utf8").then(
			(text) => {
				const total = totalmem();
				const baseFree = freemem();
				const parsed = parseLinuxMeminfoAvailableBytes(text);
				const free = parsed !== undefined && parsed > baseFree ? parsed : baseFree;
				const sample = { free, total };
				cachedAvailMem = { at: Date.now(), isOsProbe: true, ...sample };
				return sample;
			},
			() => undefined,
		);
	}
	const sample = { free: freemem(), total: totalmem() };
	cachedAvailMem = { at: Date.now(), isOsProbe: true, ...sample };
	return Promise.resolve(sample);
}

/** Fires an asynchronous best-effort available-memory refresh without blocking the caller. */
export function triggerAsyncAvailMemRefresh(): void {
	if (availMemRefreshPromise) return;
	if (process.platform !== "darwin" && process.platform !== "linux") return;
	const run = runOsAvailMemProbe(1_000).finally(() => {
		if (availMemRefreshPromise === run) availMemRefreshPromise = undefined;
	});
	availMemRefreshPromise = run;
}

/**
 * Synchronous OS available-memory reader preserving `AgentManager`'s startup semantics:
 * before the first async `vm_stat` / `/proc/meminfo` probe resolves, does not falsely treat
 * raw `os.freemem()` (which excludes macOS inactive/purgeable & Linux page cache) as OOM pressure.
 */
export function defaultMemoryProvider(): MemorySample {
	const total = totalmem();
	const free = freemem();
	const floor = prewarmMemoryFloorBytes(total);
	if (free < floor && (process.platform === "darwin" || process.platform === "linux")) {
		const now = Date.now();
		if ((!cachedAvailMem || now - cachedAvailMem.at >= 2_000) && now - lastOsProbeAttemptAt >= 2_000) {
			triggerAsyncAvailMemRefresh();
		}
		if (cachedAvailMem) {
			return { free: cachedAvailMem.isOsProbe ? Math.max(free, cachedAvailMem.free) : cachedAvailMem.free, total };
		}
		return { free: Math.max(free, floor), total };
	}
	return { free, total };
}

/**
 * Awaitable OS memory probe for optional subsystems (e.g. LSP servers & installers).
 * Fails closed (`undefined`) on probe error or timeout rather than returning a synthetic headroom floor.
 * Pass `maxAgeMs = 0` to force a fresh probe.
 */
export async function ensureFreshMemorySample(
	maxAgeMs = 2_000,
	timeoutMs = 1_000,
	probeOverride?: (timeoutMs: number) => Promise<MemorySample | undefined>,
): Promise<MemorySample | undefined> {
	const now = Date.now();
	if (maxAgeMs > 0 && cachedAvailMem && now - cachedAvailMem.at <= maxAgeMs) {
		return {
			free: cachedAvailMem.isOsProbe ? Math.max(freemem(), cachedAvailMem.free) : cachedAvailMem.free,
			total: cachedAvailMem.total,
		};
	}

	const startProbe = (): Promise<MemorySample | undefined> => {
		if (probeOverride) {
			return probeOverride(timeoutMs).then(
				(sample) => {
					if (sample) cachedAvailMem = { at: Date.now(), isOsProbe: false, ...sample };
					return sample;
				},
				() => undefined,
			);
		}
		if (!availMemRefreshPromise || maxAgeMs === 0) {
			const run = runOsAvailMemProbe(timeoutMs).finally(() => {
				if (availMemRefreshPromise === run) availMemRefreshPromise = undefined;
			});
			availMemRefreshPromise = run;
		}
		return availMemRefreshPromise;
	};

	const boundedTimeoutMs = Math.max(1, Math.floor(timeoutMs));
	const probePromise = startProbe();
	return await new Promise<MemorySample | undefined>((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			resolve(undefined);
		}, boundedTimeoutMs);
		timer.unref?.();
		void probePromise.then(
			(sample) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(sample);
			},
			() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(undefined);
			},
		);
	});
}

/** Test-only helper to clear module-level memory probe cache between unit tests. */
export function resetMemorySampleCacheForTests(): void {
	cachedAvailMem = undefined;
	availMemRefreshPromise = undefined;
	lastOsProbeAttemptAt = 0;
}

/**
 * Shared memory budget coordinated across `AgentManager`, `LspManager`, and `LspInstaller`.
 * Tracks reserved in-flight LSP/installer spawn bytes so agents always take priority over LSPs.
 */
export class MemoryBudget {
	#memoryProvider?: MemoryProvider;
	#freshSample?: FreshMemoryProbe;
	#reservedLspSpawnBytes = 0;

	constructor(options: MemoryBudgetOptions = {}) {
		this.#memoryProvider = options.memoryProvider;
		this.#freshSample = options.freshSample;
	}

	get reservedLspSpawnBytes(): number {
		return this.#reservedLspSpawnBytes;
	}

	get usesDefaultProvider(): boolean {
		return !this.#memoryProvider && !this.#freshSample;
	}

	sample(): MemorySample {
		return (this.#memoryProvider ?? defaultMemoryProvider)();
	}

	hasEnoughMemoryForAgent(): boolean {
		const { free, total } = this.sample();
		const effectiveFree = Math.max(0, free - this.#reservedLspSpawnBytes);
		return effectiveFree >= memoryFloorBytes(total);
	}

	hasPrewarmMemoryHeadroom(): boolean {
		const { free, total } = this.sample();
		const effectiveFree = Math.max(0, free - this.#reservedLspSpawnBytes);
		return effectiveFree >= prewarmMemoryFloorBytes(total);
	}

	/**
	 * Reserves `bytes` of in-flight LSP/installer spawn memory unconditionally and returns an
	 * idempotent release function. Callers should prefer `admitOptionalReservation()` for admission.
	 */
	reserveLspSpawn(bytes: number): () => void {
		const normalized = Math.max(0, Math.floor(bytes));
		this.#reservedLspSpawnBytes += normalized;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#reservedLspSpawnBytes = Math.max(0, this.#reservedLspSpawnBytes - normalized);
		};
	}

	async ensureFreshSample(maxAgeMs = 2_000, timeoutMs = 1_000): Promise<MemorySample | undefined> {
		if (this.#freshSample) {
			return await this.#freshSample(maxAgeMs, timeoutMs);
		}
		if (this.#memoryProvider) {
			return this.#memoryProvider();
		}
		return await ensureFreshMemorySample(maxAgeMs, timeoutMs);
	}

	/**
	 * Fail-closed admission for optional subsystems (LSP cold spawn / installer job).
	 * Awaits a fresh memory sample, then synchronously verifies
	 * `free - (reservedLspSpawnBytes + requestedBytes) >= memoryFloorBytes(total) + headroomBytes`
	 * before reserving `requestedBytes`.
	 */
	async admitOptionalReservation(
		requestedBytes: number,
		options: { headroomBytes?: number; maxAgeMs?: number; timeoutMs?: number } = {},
	): Promise<OptionalReservationResult> {
		const requested = Math.max(0, Math.floor(requestedBytes));
		const headroom = Math.max(0, Math.floor(options.headroomBytes ?? DEFAULT_OPTIONAL_HEADROOM_BYTES));
		const sample = await this.ensureFreshSample(options.maxAgeMs ?? 2_000, options.timeoutMs ?? 1_000);
		if (!sample) {
			return { ok: false, reason: "timeout" };
		}
		const availableAfter = sample.free - (this.#reservedLspSpawnBytes + requested);
		const required = memoryFloorBytes(sample.total) + headroom;
		if (availableAfter < required) {
			return { ok: false, reason: "memory_pressured", sample };
		}
		const release = this.reserveLspSpawn(requested);
		return { ok: true, release, sample };
	}
}
