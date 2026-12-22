/**
 * RFC-011 Prerequisite A tests:
 * - Extracted `packages/pika-node/src/memory.ts` parsers (`vm_stat`, `/proc/meminfo`), floor helpers,
 *   and fail-closed `ensureFreshMemorySample(maxAgeMs, timeoutMs)` (returning `undefined` on error/timeout,
 *   never falling back to synthetic headroom for optional subsystems).
 * - Shared `MemoryBudget` (`reservedLspSpawnBytes`, idempotent `release()`, `admitOptionalReservation()`).
 * - `AgentManager` integration:
 *   1. `reservedLspSpawnBytes` reduces agent & prewarm memory headroom.
 *   2. `onMemoryPressure` fires STRICTLY BEFORE warm idle agent eviction in `#ensureHydrated`.
 *   3. When `onMemoryPressure` frees enough memory, warm idle agents stay alive (zero eviction);
 *      when it cannot, warm idle eviction runs as fallback; errors in `onMemoryPressure` are logged & degraded.
 *   4. `notifyMemoryReclaimed()` drains `#hydrationQueue` for both `busy_queued` and `queueIfFull` waiters.
 */

import type { Results } from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	AGENT_MEMORY_FLOOR_BYTES,
	DEFAULT_OPTIONAL_HEADROOM_BYTES,
	ensureFreshMemorySample,
	MemoryBudget,
	memoryFloorBytes,
	PREWARM_MEMORY_FLOOR_BYTES,
	parseDarwinVmStatBytes,
	parseLinuxMeminfoAvailableBytes,
	prewarmMemoryFloorBytes,
	resetMemorySampleCacheForTests,
} from "../src/memory.ts";
import { createDaemonTestEnv, type DaemonTestEnv, MOCK_AGENT_WORKER, seedCatalogAgents, until } from "./support.ts";

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const activeEnvs: DaemonTestEnv[] = [];

afterEach(async () => {
	resetMemorySampleCacheForTests();
	while (activeEnvs.length > 0) await activeEnvs.pop()!.cleanup();
});

describe("RFC-011 Prerequisite A — memory.ts primitives & MemoryBudget", () => {
	it("parses darwin vm_stat and linux /proc/meminfo outputs accurately", () => {
		const vmStat16k = [
			"Mach Virtual Memory Statistics: (page size of 16384 bytes)",
			"Pages free:                                10000.",
			"Pages active:                             200000.",
			"Pages inactive:                            50000.",
			"Pages speculative:                          5000.",
			"Pages purgeable:                           15000.",
		].join("\n");
		expect(parseDarwinVmStatBytes(vmStat16k)).toBe((10_000 + 50_000 + 5_000 + 15_000) * 16_384);
		expect(parseDarwinVmStatBytes("Pages active: 100.")).toBeUndefined();

		const meminfo = ["MemTotal:       16384000 kB", "MemFree:          512000 kB", "MemAvailable:    6291456 kB"].join("\n");
		expect(parseLinuxMeminfoAvailableBytes(meminfo)).toBe(6_291_456 * 1024);
		expect(parseLinuxMeminfoAvailableBytes("MemFree: 512000 kB\n")).toBeUndefined();

		expect(memoryFloorBytes(8 * GiB)).toBe(AGENT_MEMORY_FLOOR_BYTES);
		expect(memoryFloorBytes(64 * GiB)).toBe(Math.floor(0.1 * 64 * GiB));
		expect(prewarmMemoryFloorBytes(8 * GiB)).toBe(PREWARM_MEMORY_FLOOR_BYTES);
		expect(prewarmMemoryFloorBytes(32 * GiB)).toBe(Math.floor(0.2 * 32 * GiB));
	});

	it("ensureFreshMemorySample caches within maxAgeMs, refreshes on maxAgeMs=0, and fails closed on error or timeout", async () => {
		resetMemorySampleCacheForTests();
		let calls = 0;
		const sample1 = await ensureFreshMemorySample(2_000, 1_000, async () => {
			calls++;
			return { free: 4 * GiB, total: 16 * GiB };
		});
		expect(sample1).toEqual({ free: 4 * GiB, total: 16 * GiB });
		expect(calls).toBe(1);

		// Cache hit within maxAgeMs must not re-invoke probe.
		const cached = await ensureFreshMemorySample(2_000, 1_000, async () => {
			calls++;
			return { free: 9 * GiB, total: 16 * GiB };
		});
		expect(cached).toEqual({ free: 4 * GiB, total: 16 * GiB });
		expect(calls).toBe(1);

		// Forced refresh (maxAgeMs = 0) invokes probe and updates cache.
		const refreshed = await ensureFreshMemorySample(0, 1_000, async () => {
			calls++;
			return { free: 6 * GiB, total: 16 * GiB };
		});
		expect(refreshed).toEqual({ free: 6 * GiB, total: 16 * GiB });
		expect(calls).toBe(2);

		// Cold-start probe rejection MUST fail closed (undefined), never synthetic headroom!
		resetMemorySampleCacheForTests();
		const failed = await ensureFreshMemorySample(2_000, 1_000, async () => {
			throw new Error("vm_stat failed");
		});
		expect(failed).toBeUndefined();

		// Cold-start probe hanging past timeoutMs MUST fail closed (undefined)!
		resetMemorySampleCacheForTests();
		const timedOut = await ensureFreshMemorySample(
			2_000,
			40,
			() =>
				new Promise(() => {
					// intentionally never resolves
				}),
		);
		expect(timedOut).toBeUndefined();
	});

	it("MemoryBudget accounts reservedLspSpawnBytes idempotently and enforces fail-closed optional admission", async () => {
		const total = 16 * GiB; // agent floor = 2 GiB, prewarm floor = 3.2 GiB
		const free = 3 * GiB + 512 * MiB; // 3.5 GiB
		let failFresh = false;
		const budget = new MemoryBudget({
			memoryProvider: () => ({ free, total }),
			freshSample: async () => (failFresh ? undefined : { free, total }),
		});

		expect(budget.hasEnoughMemoryForAgent()).toBe(true);
		expect(budget.hasPrewarmMemoryHeadroom()).toBe(true);

		// Reserve 512 MiB -> effective free = 3.0 GiB (< 3.2 GiB prewarm floor, >= 2 GiB agent floor).
		const releaseA = budget.reserveLspSpawn(512 * MiB);
		expect(budget.reservedLspSpawnBytes).toBe(512 * MiB);
		expect(budget.hasEnoughMemoryForAgent()).toBe(true);
		expect(budget.hasPrewarmMemoryHeadroom()).toBe(false);

		// Idempotent release: double-release subtracts only once.
		releaseA();
		releaseA();
		expect(budget.reservedLspSpawnBytes).toBe(0);
		expect(budget.hasPrewarmMemoryHeadroom()).toBe(true);

		// Timeout fails closed with reason: "timeout".
		failFresh = true;
		const timedOut = await budget.admitOptionalReservation(512 * MiB);
		expect(timedOut).toEqual({ ok: false, reason: "timeout" });
		expect(budget.reservedLspSpawnBytes).toBe(0);

		// Exact boundary: required = floor (2 GiB) + headroom (256 MiB) = 2.25 GiB.
		// Available for optional subsystems = 3.5 GiB - 2.25 GiB = 1.25 GiB (1280 MiB).
		failFresh = false;
		const overLimit = await budget.admitOptionalReservation(1_280 * MiB + 1);
		expect(overLimit.ok).toBe(false);
		if (!overLimit.ok) expect(overLimit.reason).toBe("memory_pressured");
		expect(budget.reservedLspSpawnBytes).toBe(0);

		const admitted1 = await budget.admitOptionalReservation(800 * MiB);
		expect(admitted1.ok).toBe(true);
		expect(budget.reservedLspSpawnBytes).toBe(800 * MiB);

		// Concurrent second reservation (600 MiB) exceeds remaining 480 MiB headroom -> rejected!
		const admitted2Blocked = await budget.admitOptionalReservation(600 * MiB);
		expect(admitted2Blocked.ok).toBe(false);
		if (!admitted2Blocked.ok) expect(admitted2Blocked.reason).toBe("memory_pressured");

		// Exact remaining headroom (480 MiB) succeeds!
		const admittedExact = await budget.admitOptionalReservation(480 * MiB);
		expect(admittedExact.ok).toBe(true);
		expect(budget.reservedLspSpawnBytes).toBe(1_280 * MiB);
		expect(DEFAULT_OPTIONAL_HEADROOM_BYTES).toBe(256 * MiB);

		if (admitted1.ok) admitted1.release();
		if (admittedExact.ok) admittedExact.release();
		expect(budget.reservedLspSpawnBytes).toBe(0);
	});
});

describe("RFC-011 Prerequisite A — AgentManager preemption hook & notifyMemoryReclaimed", () => {
	it("reflects shared reservedLspSpawnBytes in agent.prewarm headroom guard", async () => {
		const total = 16 * GiB; // prewarm floor = 3.2 GiB
		const budget = new MemoryBudget({
			memoryProvider: () => ({ free: Math.floor(3.5 * GiB), total }),
		});
		const env = createDaemonTestEnv({
			fpChar: "a",
			beforeDaemon: (h, w) => seedCatalogAgents(h, w.dir, [{ agentId: "hib_1", name: "Hib 1" }]),
			agentOptions: {
				workerPath: MOCK_AGENT_WORKER,
				maxHostWorkers: 4,
				memoryBudget: budget,
			},
		});
		activeEnvs.push(env);
		const c = env.connect("admin");

		// Reserve 512 MiB for an LSP spawn -> effective free 3.0 GiB < 3.2 GiB prewarm floor.
		const release = budget.reserveLspSpawn(512 * MiB);
		expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_1" })).toEqual({
			status: "skipped_headroom",
			agentId: "hib_1",
		});
		expect(env.daemon.agents.liveCount).toBe(0);

		// Release reservation -> prewarm succeeds immediately.
		release();
		expect(await c.request<Results["agent.prewarm"]>("agent.prewarm", { agentId: "hib_1" })).toEqual({
			status: "hydrating",
			agentId: "hib_1",
		});
		await until(() => env.daemon.agents.liveCount === 1, 5_000, "prewarmed agent ready");
	});

	it("invokes onMemoryPressure BEFORE evicting warm idle agents and preserves warm agents when RAM is reclaimed", async () => {
		const total = 16 * GiB; // agent floor = 2 GiB
		let free = 8 * GiB;
		const budget = new MemoryBudget({ memoryProvider: () => ({ free, total }) });
		let pressureCalls = 0;

		const env = createDaemonTestEnv({
			fpChar: "b",
			agentOptions: {
				workerPath: MOCK_AGENT_WORKER,
				maxHostWorkers: 4,
				memoryBudget: budget,
				onMemoryPressure: async () => {
					pressureCalls++;
					// Simulate evicting an LSP server freeing 2 GiB of RAM.
					free = 6 * GiB;
					return true;
				},
			},
		});
		activeEnvs.push(env);
		const c = env.connect("admin");

		// Spawn warm idle agent #1.
		const first = await c.request<Results["agent.spawn"]>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Warm Agent 1",
		});
		expect(env.daemon.agents.liveCount).toBe(1);

		// Simulate memory pressure below 2 GiB floor while spawning agent #2.
		free = Math.floor(1.5 * GiB);
		const second = await c.request<Results["agent.spawn"]>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Agent 2",
		});

		expect(pressureCalls).toBe(1);
		expect(env.daemon.agents.liveCount).toBe(2);
		// Warm agent #1 MUST still be alive (never evicted because onMemoryPressure freed RAM first!).
		const list = await c.request<Results["agent.list"]>("agent.list", {});
		const a1 = list.agents.find((a) => a.agentId === first.agent.agentId);
		const a2 = list.agents.find((a) => a.agentId === second.agent.agentId);
		expect(a1?.runState).toBe("idle");
		expect(a2?.runState).toBe("idle");
	});

	it("falls back to warm idle agent eviction when onMemoryPressure cannot reclaim enough RAM (and handles thrown errors)", async () => {
		const total = 16 * GiB; // agent floor = 2 GiB
		let free = 8 * GiB;
		const budget = new MemoryBudget({ memoryProvider: () => ({ free, total }) });
		const events: string[] = [];
		const logs: string[] = [];
		let throwOnPressure = false;

		const env = createDaemonTestEnv({
			fpChar: "c",
			agentOptions: {
				log: (line) => logs.push(line),
				workerPath: MOCK_AGENT_WORKER,
				maxHostWorkers: 4,
				memoryBudget: budget,
				onMemoryPressure: async () => {
					events.push("onMemoryPressure");
					if (throwOnPressure) {
						throw new Error("simulated hook boom");
					}
					// No LSPs left to evict; simulate warm agent eviction later freeing memory when status updates.
					return false;
				},
			},
		});
		activeEnvs.push(env);
		const c = env.connect("admin");

		const first = await c.request<Results["agent.spawn"]>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Warm Evict Victim",
		});
		expect(env.daemon.agents.liveCount).toBe(1);

		// Observe eviction: once warm agent #1 hibernates, simulate the OS reclaiming its RAM.
		const origPush = c.inbox.push.bind(c.inbox);
		c.inbox.push = (msg) => {
			origPush(msg);
			if (
				msg.type === "agent.status" &&
				(msg.agent as { agentId?: string; runState?: string } | undefined)?.agentId === first.agent.agentId &&
				(msg.agent as { runState?: string } | undefined)?.runState === "hibernated"
			) {
				events.push("warmAgentEvicted");
				free = 4 * GiB;
			}
		};

		free = Math.floor(1.5 * GiB);
		const second = await c.request<Results["agent.spawn"]>("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Agent After Fallback Eviction",
		});

		expect(events).toEqual(["onMemoryPressure", "warmAgentEvicted"]);
		expect(env.daemon.agents.liveCount).toBe(1);
		const list = await c.request<Results["agent.list"]>("agent.list", {});
		expect(list.agents.find((a) => a.agentId === first.agent.agentId)?.runState).toBe("hibernated");
		expect(list.agents.find((a) => a.agentId === second.agent.agentId)?.runState).toBe("idle");

		// Now verify a throwing onMemoryPressure logs cleanly and still proceeds to busy_queued when RAM remains low.
		throwOnPressure = true;
		free = Math.floor(1.0 * GiB);
		const err = await c.requestError("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Queued After Hook Throw",
		});
		expect(err.code).toBe("busy_queued");
		expect(logs.some((line) => line.includes("onMemoryPressure hook failed: simulated hook boom"))).toBe(true);
	});

	it("notifyMemoryReclaimed() drains FIFO-queued hydrations once memory rises above floor", async () => {
		const total = 16 * GiB; // agent floor = 2 GiB
		let free = Math.floor(1.0 * GiB); // below 2 GiB floor
		const budget = new MemoryBudget({ memoryProvider: () => ({ free, total }) });

		const env = createDaemonTestEnv({
			fpChar: "d",
			agentOptions: {
				workerPath: MOCK_AGENT_WORKER,
				maxHostWorkers: 4,
				memoryBudget: budget,
			},
		});
		activeEnvs.push(env);
		const c = env.connect("admin");

		// Spawn fails with busy_queued and registers FIFO entry in #hydrationQueue.
		const err = await c.requestError("agent.spawn", {
			profile: { kind: "coding", cwd: env.workspace.dir },
			name: "Queued Agent",
		});
		expect(err.code).toBe("busy_queued");
		expect(env.daemon.agents.liveCount).toBe(0);
		expect(env.daemon.agents.queuedCount).toBe(1);

		// Reserve + release scenario: free rises to 6 GiB, then daemon notifies memory reclaimed.
		free = 6 * GiB;
		env.daemon.agents.notifyMemoryReclaimed();

		await until(
			() => env.daemon.agents.queuedCount === 0 && env.daemon.agents.liveCount === 1,
			5_000,
			"queued agent hydrated after notifyMemoryReclaimed",
		);
		const list = await c.request<Results["agent.list"]>("agent.list", {});
		expect(list.agents).toHaveLength(1);
		expect(list.agents[0]?.runState).toBe("idle");
	});
});
