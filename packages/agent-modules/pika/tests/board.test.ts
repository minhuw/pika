import { expect, it, vi } from "vitest";
import {
	createEmptyOrchestrationSnapshot,
	type OrchestrationHostBridge,
	type OrchestrationStateSnapshot,
	setOrchestrationBridge,
} from "../../orchestration-contract.ts";
import type { RuntimeHostConfig } from "../../runtime-registry.ts";
import { BoardSync, type SwarmCard } from "../board.ts";
import { CREDENTIALS, publishCredentials } from "../credentials.ts";
import pikaExtension from "../index.ts";
import { currentUploader } from "../uploader.ts";
import { TOKEN } from "./support/ingest-server.ts";
import { type Harness, ingestSuite, sleep, waitFor } from "./support/runtime.ts";

const SYNC = Symbol.for("pi-extensions.pika.boards");
const slots = globalThis as Record<symbol, unknown>;

interface FakeBridge {
	bridge: OrchestrationHostBridge;
	listeners: Set<(snapshot: OrchestrationStateSnapshot) => void>;
	snapshots: Map<string, OrchestrationStateSnapshot>;
	publish(sessionId: string, updatedAt: number, cards: SwarmCard[]): void;
}

let fakeBridge: FakeBridge;

function makeFakeBridge(): FakeBridge {
	const listeners = new Set<(snapshot: OrchestrationStateSnapshot) => void>();
	const snapshots = new Map<string, OrchestrationStateSnapshot>();
	const bridge: OrchestrationHostBridge = {
		getSnapshot: (sessionId) => snapshots.get(sessionId),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => { listeners.delete(listener); };
		},
		dispatchCommand: async () => ({ ok: true }),
		stopTarget: async () => ({ ok: true, stopped: false }),
		countActive: () => 0,
	};
	return {
		bridge,
		listeners,
		snapshots,
		publish(sessionId, updatedAt, cards) {
			const base = createEmptyOrchestrationSnapshot(sessionId, updatedAt);
			const snapshot: OrchestrationStateSnapshot = {
				...base,
				swarmActive: true,
				board: { version: 1, sessionId, updatedAt, cards: cards.map((c) => ({ ...c })) },
			};
			snapshots.set(sessionId, snapshot);
			for (const listener of [...listeners]) listener(snapshot);
		},
	};
}

const resetSlots = () => {
	for (const k of [CREDENTIALS, SYNC]) delete slots[k];
	fakeBridge = makeFakeBridge();
	setOrchestrationBridge(fakeBridge.bridge);
};
const env = ingestSuite({ beforeEach: resetSlots, afterEach: () => { setOrchestrationBridge(undefined); } });
const uploads = () => env.ingest.boardUploads;
const lastError = () => currentUploader()?.status().lastError;
const card = (id: string, status: SwarmCard["status"], note?: string): SwarmCard => ({
	id, title: `task ${id}`, status, workerId: "w-1", agent: "worker", ...(note ? { note } : {}),
	createdBy: "coordinator", updatedBy: "w-1", createdAt: 1_000, updatedAt: 2_000,
});
const pub = (id: string, at: number, status: SwarmCard["status"], note?: string) => fakeBridge.publish(id, at, [card("c1", status, note)]);

async function start(intervalMs = 150, retryMs = 100, cfg?: RuntimeHostConfig) {
	resetSlots();
	if (cfg) await env.workspace.configure(cfg); else await env.workspace.enable(env.ingest.url);
	slots[SYNC] = new BoardSync({ noteError: (m) => currentUploader()?.noteError(m), intervalMs, retryMs, retryMaxMs: retryMs === 100 ? 400 : retryMs });
	const h = await env.open({ extensions: [pikaExtension] });
	return { h, id: h.session.sessionManager.getSessionId() };
}

async function shutdownWhileInFlight(h: Harness, id: string): Promise<number> {
	const realFetch = globalThis.fetch;
	let held = false; let markReceived!: () => void; let release!: () => void;
	const [received, gate] = [new Promise<void>((r) => { markReceived = r; }), new Promise<void>((r) => { release = r; })];
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const hold = init?.method === "PUT" && url.includes("/api/relay/v1/boards/") && !held;
		if (hold) held = true;
		const res = await realFetch(input, init);
		if (hold) { markReceived(); await gate; }
		return res;
	});
	try {
		pub(id, 1, "todo"); await received; pub(id, 2, "done");
		const startedAt = Date.now(); const closing = h.shutdown(); await sleep(30); release(); await closing;
		return Date.now() - startedAt;
	} finally { release(); spy.mockRestore(); }
}

it("uploads this session's board from OrchestrationHostBridge with canonical workerId, and nothing for other sessions", async () => {
	const { id } = await start();
	fakeBridge.publish("someone-else", 5, [card("x", "todo")]);
	fakeBridge.publish(id, 10, [card("c1", "todo"), card("c2", "doing", "halfway")]);
	await waitFor(() => uploads().length === 1, 3_000, "the upload"); await sleep(300);
	expect([uploads()[0], uploads().map((u) => u.sessionId)]).toEqual([
		{ sessionId: id, authorization: `Bearer ${TOKEN}`, status: 200, body: { version: 1, sessionId: id, updatedAt: 10, cards: [card("c1", "todo"), card("c2", "doing", "halfway")] } },
		[id],
	]);
	expect(JSON.stringify(uploads()[0]!.body)).not.toContain('"agentId"');
});

it("coalesces bursts to one upload per interval, always with the latest snapshot", async () => {
	const { id } = await start(400);
	for (let i = 1; i <= 10; i++) pub(id, i, i < 10 ? "doing" : "done");
	await waitFor(() => uploads().length >= 1, 3_000, "the first upload");
	for (let i = 11; i <= 20; i++) { pub(id, i, "blocked", `step ${i}`); await sleep(10); }
	await waitFor(() => uploads().at(-1)?.body.updatedAt === 20, 3_000, "the latest snapshot");
	await sleep(500);
	const versions = uploads().map((u) => u.body.updatedAt);
	expect([versions[0], versions.at(-1), versions.length <= 3]).toEqual([10, 20, true]);
});

it("uploads nothing while pika is disabled", async () => {
	const { id } = await start(150, 100, { url: env.ingest.url, token: TOKEN, disabled: true });
	pub(id, 1, "todo"); await sleep(400);
	expect(uploads()).toEqual([]);
});

it("notes a failure once for /pika and retries with backoff until the server takes it", async () => {
	env.ingest.boardStatus = 503;
	const { id } = await start(); pub(id, 1, "todo");
	await waitFor(() => uploads().length >= 3, 3_000, "retries");
	expect([lastError(), uploads().length < 6]).toEqual([expect.stringContaining(`board upload for session ${id}: HTTP 503 test`), true]);
	env.ingest.boardStatus = 200;
	await waitFor(() => uploads().at(-1)?.status === 200, 3_000, "the retried upload");
	const count = uploads().length; await sleep(400);
	expect(uploads().length).toBe(count);
});

it("stops after a refusal until credentials change", async () => {
	env.ingest.boardStatus = 403;
	const { id } = await start(); pub(id, 1, "todo");
	await waitFor(() => uploads().length === 1 && lastError() !== undefined, 3_000, "the noted refusal");
	pub(id, 2, "done"); await sleep(400);
	expect([lastError(), uploads().length]).toEqual([expect.stringContaining("HTTP 403 test; not retried until credentials change"), 1]);
	env.ingest.boardStatus = 200;
	publishCredentials({ enabled: true, config: { url: env.ingest.url, token: TOKEN, exclude: ["/nowhere"] } });
	await waitFor(() => uploads().length === 2, 3_000, "the upload after credentials changed");
	expect(uploads()[1]!.body.updatedAt).toBe(2);
});

it("sends the last snapshot when the session ends, and flushes newer snapshots published while in flight", async () => {
	const { h, id } = await start(10_000);
	pub(id, 1, "todo"); await waitFor(() => uploads().length === 1, 3_000, "the first upload");
	pub(id, 2, "done"); await h.shutdown();
	expect(uploads().map((u) => u.body.updatedAt)).toEqual([1, 2]);
	pub(id, 3, "failed"); await sleep(200);
	expect([uploads().length, fakeBridge.listeners.size]).toEqual([2, 0]);
	env.ingest.boardUploads.length = 0;
	const s2 = await start(10_000);
	await shutdownWhileInFlight(s2.h, s2.id);
	expect([uploads().map((u) => u.body.updatedAt), uploads()[1]!.body.cards]).toEqual([[1, 2], [card("c1", "done")]]);
});

it("allows one retry on shutdown after a transient 503 without spinning, and stops when an in-flight upload fails with 503", async () => {
	env.ingest.boardStatus = 503;
	const { h, id } = await start(10_000, 10_000); pub(id, 1, "todo");
	await waitFor(() => uploads().length === 1 && lastError() !== undefined, 3_000, "the initial 503");
	await sleep(30);
	const startedAt = Date.now(); await h.shutdown();
	expect([uploads().length, Date.now() - startedAt < 1_500]).toEqual([2, true]);
	env.ingest.boardUploads.length = 0;
	const s2 = await start(10_000, 10_000);
	expect([await shutdownWhileInFlight(s2.h, s2.id) < 1_500, uploads().length]).toEqual([true, 1]);
});
