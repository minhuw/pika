/**
 * Tests for Wave 2 multiplexed Relay & Swarm Board publishing, and cancelable Models auth bridge:
 * - `100+` (160) session `session.upsert` `<= 64 KiB` batching
 * - Restart-safe `(sessionId, messageId)` dedupe log (ACK strictly AFTER durable receipt commit)
 * - Hibernated session wakeups on BOTH 1:1 `toSessionId` and room `@mentions`, plus archived/unpinned room suppression
 * - Daemon-owned Swarm Board publishing over `/api/node/ws` (`board_update`) with throttle & dedupe
 * - `ModelsManager`: `models.login_cancel` (`AbortSignal` + `models.login_prompt_cancel`), prompt timeout,
 *   and `models.sync_magpie` writing `0600` `$PIKA_NODE_HOME/agent/auth.json` without leaking secrets
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAgentModelProviderCatalog, isAgentModelsResult, utf8Length, type NodeEvent } from "@pika/protocol/protocol";
import type { CatalogAgentRecord } from "../src/agent.ts";
import { ModelsManager, type ModelsPeer, type ModelsRuntimeLike } from "../src/models.ts";
import { openNodeDb, readSyncState } from "../src/node-db.ts";
import { ensureDirs } from "../src/paths.ts";
import {
	batchSessionUpserts,
	MAX_RELAY_UPSERT_BATCH_BYTES,
	RelayV2Client,
	toRelayCatalogEntries,
	type RelayCatalogEntry,
	type RelayIncomingMessage,
} from "../src/relay.ts";
import { tempHome, tempWorkspace, until } from "./support.ts";

const cleanups: (() => void)[] = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

function makeCatalog(count: number, cwd: string): CatalogAgentRecord[] {
	const now = Date.now();
	return Array.from({ length: count }, (_, idx) => ({
		agentId: `ag-${idx}`,
		sessionId: `sess_${String(idx).padStart(4, "0")}_${"x".repeat(48)}`,
		rootSessionId: `sess_${String(idx).padStart(4, "0")}`,
		cwd: `${cwd}/project-${idx}/${"segment-".repeat(25)}`,
		realCwd: cwd,
		name: `Session #${idx} ${"details ".repeat(30)}`,
		archived: idx % 10 === 0,
		pinned: idx % 20 === 0,
		generation: 1,
		leafId: null,
		createdAt: now,
		updatedAt: now,
		runState: "hibernated" as const,
	}));
}

describe("RelayV2Client batching, wakeup, and restart-safe dedupe", () => {
	it("batches 160+ catalog sessions into <= 64 KiB session.upsert frames and respects archive/pin room wakeups", () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());

		const catalog = makeCatalog(160, ws.dir);
		const entries = toRelayCatalogEntries(catalog);
		expect(entries.length).toBe(160);
		// idx 0: archived=true, pinned=true -> subscribeRoomWakeups=true
		expect(entries[0]!.subscribeRoomWakeups).toBe(true);
		// idx 10: archived=true, pinned=false -> subscribeRoomWakeups=false
		expect(entries[10]!.subscribeRoomWakeups).toBe(false);
		// idx 1: archived=false, pinned=false -> subscribeRoomWakeups=true
		expect(entries[1]!.subscribeRoomWakeups).toBe(true);

		const batches = batchSessionUpserts(entries, MAX_RELAY_UPSERT_BATCH_BYTES);
		expect(batches.length).toBeGreaterThan(1);
		let total = 0;
		for (const batch of batches) {
			expect(utf8Length(JSON.stringify(batch))).toBeLessThanOrEqual(MAX_RELAY_UPSERT_BATCH_BYTES);
			total += batch.sessions.length;
		}
		expect(total).toBe(160);
	});

	it("holds a message until a worker connection acknowledges it", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const delivered: RelayIncomingMessage[] = [];
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async (msg) => {
				delivered.push(msg);
			},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});

		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-late", text: "late" });
		expect(delivered.map((m) => m.messageId)).toEqual(["m-late"]);
		expect(sent.filter((f) => f.type === "ack")).toEqual([]);

		const bridge = relay.createWorkerBridge();
		const received: Record<string, unknown>[] = [];
		relay.onTransportOpen();
		bridge.onConnect("a1", "sess-active", "handle-1", {}, (frame) => received.push(frame), () => {});
		expect(received.some((f) => f.type === "message" && f.id === "m-late")).toBe(true);
		relay.stop();
	});

	it("forwards a status frame only to the worker of its sending session", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-one",
				rootSessionId: "sess-one",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
			{
				agentId: "a2",
				sessionId: "sess-two",
				rootSessionId: "sess-two",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async () => {},
			sendRaw: () => true,
		});
		relay.onTransportOpen();
		const bridge = relay.createWorkerBridge();
		const first: Record<string, unknown>[] = [];
		const second: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-one", "h-1", {}, (frame) => first.push(frame), () => {});
		bridge.onConnect("a2", "sess-two", "h-2", {}, (frame) => second.push(frame), () => {});
		first.length = 0;
		second.length = 0;

		const status = {
			type: "status",
			id: "m-1",
			messageId: "m-1",
			status: "expired",
			sessionId: "sess-one",
			to: { sessionId: "sess-two" },
			at: 1,
		};
		await relay.handleIncomingFrame(status);
		expect(first.filter((frame) => frame.type === "status")).toEqual([status]);
		expect(second.filter((frame) => frame.type === "status")).toEqual([]);

		// No worker has that session id: nobody is woken.
		await relay.handleIncomingFrame({ ...status, id: "m-2", messageId: "m-2", sessionId: "sess-missing" });
		expect([...first, ...second].filter((frame) => frame.type === "status")).toEqual([status]);

		// A sender without a session id (web/Bot) wakes nobody either.
		const { sessionId: _, ...noSender } = status;
		await relay.handleIncomingFrame({ ...noSender, id: "m-3", messageId: "m-3" });
		expect([...first, ...second].filter((frame) => frame.type === "status")).toEqual([status]);
		relay.stop();
	});

	it("wakes on 1:1 & @mentions, persists (sessionId, messageId) before ack, and never double-runs across restarts", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		ensureDirs(home);

		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: ws.dir,
				realCwd: ws.dir,
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
			{
				agentId: "a2",
				sessionId: "sess-archived",
				rootSessionId: "sess-archived",
				cwd: ws.dir,
				realCwd: ws.dir,
				archived: true,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];

		const delivered: RelayIncomingMessage[] = [];
		let failNext = false;

		const makeClient = () => {
			const sent: Record<string, unknown>[] = [];
			const frames: Record<string, unknown>[] = [];
			const client = new RelayV2Client({
				paths: home,
				getServer: () => undefined,
				getCatalog: () => catalog,
				deliverMessage: async (msg) => {
					if (failNext) {
						failNext = false;
						throw new Error("simulated transient failure");
					}
					delivered.push(msg);
				},
			});
			client.sendRaw = (frame: Record<string, unknown>) => {
				sent.push(frame);
				return true;
			};
			const bridge = client.createWorkerBridge();
			client.onTransportOpen();
			bridge.onConnect("a1", "sess-active", "h-1", {}, (frame) => frames.push(frame), () => {});
			const acks = () => sent.filter((frame) => frame.type === "ack");
			return { client, sent, bridge, frames, acks };
		};

		const first = makeClient();

		// 1. Delivery failure must NOT commit dedupe or send `ack`
		failNext = true;
		await first.client.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-1", text: "hi 1:1" });
		expect(first.acks()).toEqual([]);
		expect(first.client.dedupe.has("sess-active", "m-1")).toBe(false);

		// 2. Retry succeeds -> delivers to the worker, commits dedupe on worker ack, THEN sends `ack`
		await first.client.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-1", text: "hi 1:1" });
		expect(delivered.length).toBe(1);
		expect(first.frames.some((frame) => frame.type === "message" && frame.id === "m-1")).toBe(true);
		expect(first.client.dedupe.has("sess-active", "m-1")).toBe(false);
		expect(first.acks()).toEqual([]);
		first.bridge.onSend("h-1", { type: "ack", id: "m-1" });
		expect(first.client.dedupe.has("sess-active", "m-1")).toBe(true);
		expect(first.acks()).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-1" }]);

		// 3. Room @mention wakes hibernated active session
		await first.client.handleIncomingFrame({
			type: "message",
			toSessionId: "sess-active",
			messageId: "m-2",
			room: "#ops",
			mention: true,
			text: "@sess-active check",
		});
		expect(delivered.length).toBe(2);
		expect(first.frames.some((frame) => frame.type === "message" && frame.id === "m-2")).toBe(true);
		expect(first.acks()).toHaveLength(1);
		first.bridge.onSend("h-1", { type: "ack", id: "m-2" });
		expect(first.acks().at(-1)).toEqual({ type: "ack", sessionId: "sess-active", messageId: "m-2" });

		// 4. Archived unpinned session ignores room wakeup (does NOT wake or deliver)
		await first.client.handleIncomingFrame({
			type: "message",
			toSessionId: "sess-archived",
			messageId: "m-3",
			room: "#ops",
			mention: true,
			text: "@sess-archived ping",
		});
		expect(delivered.length).toBe(2);

		// 5. Simulated daemon restart: new RelayV2Client reads persisted relay_dedupe table in node.sqlite and re-ACKs m-1 WITHOUT double-running!
		const restarted = makeClient();
		expect(existsSync(home.db)).toBe(true);
		const db = openNodeDb(home.db);
		try {
			const expectedKey = JSON.stringify(["sess-active", "m-1"]);
			const row = db
				.prepare("SELECT message_id FROM relay_dedupe WHERE message_id = ?")
				.get(expectedKey) as { message_id: string } | undefined;
			expect(row?.message_id).toBe(expectedKey);
			expect(row?.message_id.includes("\0")).toBe(false);
		} finally {
			db.close();
		}
		expect(restarted.client.dedupe.has("sess-active", "m-1")).toBe(true);
		expect(restarted.client.dedupe.has("sess-active", "m-other")).toBe(false);
		await restarted.client.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-1", text: "hi 1:1" });
		expect(delivered.length).toBe(2);
		expect(restarted.acks()).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-1" }]);
		first.client.stop();
		restarted.client.stop();
	});

	it("syncs the newest worker snapshot when the catalog syncs", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		relay.onTransportOpen();
		sent.length = 0;
		const bridge = relay.createWorkerBridge();
		bridge.onConnect(
			"a1",
			"sess-active",
			"h-1",
			{ state: "idle", title: "Fix login", model: "openai/gpt-5", project: "web", piVersion: "1.2.3" },
			() => {},
			() => {},
		);
		const connectFrame = sent.find((f) => f.type === "session.upsert") as { sessions: Array<Record<string, unknown>> } | undefined;
		expect(connectFrame?.sessions.find((s) => s.sessionId === "sess-active")).toMatchObject({
			busy: false,
			title: "Fix login",
			model: "openai/gpt-5",
			project: "web",
			piVersion: "1.2.3",
		});
		bridge.onSend("h-1", { type: "state", state: "busy" });
		sent.length = 0;
		relay.syncCatalog();
		const frame = sent.find((f) => f.type === "session.upsert") as { sessions: Array<Record<string, unknown>> } | undefined;
		expect(frame?.sessions.find((s) => s.sessionId === "sess-active")).toMatchObject({
			busy: true,
			title: "Fix login",
			model: "openai/gpt-5",
			project: "web",
			piVersion: "1.2.3",
		});
		relay.stop();
	});

	it("keeps the worker snapshot across archive, reconnect and a failed state send", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const sent: Record<string, unknown>[] = [];
		let accept = true;
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return accept;
			},
		});
		relay.onTransportOpen();
		const bridge = relay.createWorkerBridge();
		bridge.onConnect(
			"a1",
			"sess-active",
			"h-1",
			{ state: "idle", title: "Task", model: "provider/model", project: "web", piVersion: "1.2.3" },
			() => {},
			() => {},
		);
		bridge.onSend("h-1", { type: "state", state: "busy" });
		sent.length = 0;
		bridge.onSessionArchived!("sess-active", true, false);
		const archived = sent.find((f) => f.type === "session.upsert") as { sessions: Array<Record<string, unknown>> } | undefined;
		expect(archived?.sessions.find((s) => s.sessionId === "sess-active")).toMatchObject({
			busy: true,
			title: "Task",
			model: "provider/model",
			project: "web",
			piVersion: "1.2.3",
			archived: true,
			pinned: false,
		});

		relay.onTransportClose(1006, "dropped");
		accept = false;
		bridge.onSend("h-1", { type: "state", state: "idle", title: "Renamed" });
		accept = true;
		sent.length = 0;
		relay.onTransportOpen();
		const synced = sent.find((f) => f.type === "session.upsert") as { sessions: Array<Record<string, unknown>> } | undefined;
		expect(synced?.sessions.find((s) => s.sessionId === "sess-active")).toMatchObject({
			busy: false,
			title: "Renamed",
			model: "provider/model",
			project: "web",
			piVersion: "1.2.3",
		});

		// The newest connection's snapshot wins.
		bridge.onConnect("a1", "sess-active", "h-2", { state: "busy" }, () => {}, () => {});
		sent.length = 0;
		relay.syncCatalog();
		const newest = sent.find((f) => f.type === "session.upsert") as { sessions: Array<Record<string, unknown>> } | undefined;
		const entry = newest?.sessions.find((s) => s.sessionId === "sess-active");
		expect(entry).toMatchObject({ busy: true });
		expect(entry).not.toHaveProperty("title");
		expect(entry).not.toHaveProperty("model");
		relay.stop();
	});

	it("batches 160 sessions with long worker titles under 64 KiB", () => {
		const ws = tempWorkspace();
		cleanups.push(() => ws.cleanup());
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog = makeCatalog(160, ws.dir);
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		relay.onTransportOpen();
		const bridge = relay.createWorkerBridge();
		for (const rec of catalog) {
			bridge.onConnect(
				rec.agentId,
				rec.sessionId,
				`h-${rec.agentId}`,
				{
					state: "busy",
					title: `Title ${"t".repeat(180)}`,
					model: "provider/model-".repeat(10),
					project: `p-${"x".repeat(80)}`,
					piVersion: "1.2.3",
				},
				() => {},
				() => {},
			);
		}
		sent.length = 0;
		relay.syncCatalog();
		const frames = sent.filter((f) => f.type === "session.upsert") as Array<{ sessions: Array<Record<string, unknown>> }>;
		expect(frames.length).toBeGreaterThan(1);
		let total = 0;
		for (const frame of frames) {
			expect(utf8Length(JSON.stringify(frame))).toBeLessThanOrEqual(MAX_RELAY_UPSERT_BATCH_BYTES);
			total += frame.sessions.length;
			for (const entry of frame.sessions) expect(entry.busy).toBe(true);
		}
		expect(total).toBe(160);
		relay.stop();
	});

	it("drops snapshot texts before shortening cwd to fit a session.upsert entry", () => {
		const cwd = `/work/${"c".repeat(70 * 1024)}`;
		const entry: RelayCatalogEntry = {
			sessionId: "sess-fit",
			name: "Agent",
			cwd,
			archived: false,
			pinned: false,
			subscribeRoomWakeups: true,
			busy: true,
			title: "t".repeat(20 * 1024),
			model: "m".repeat(20 * 1024),
			project: "p".repeat(20 * 1024),
			piVersion: "v".repeat(20 * 1024),
		};
		const batches = batchSessionUpserts([entry], MAX_RELAY_UPSERT_BATCH_BYTES);
		expect(batches).toHaveLength(1);
		const kept = batches[0]!.sessions[0]!;
		expect(kept.cwd.length).toBeLessThan(cwd.length);
		expect(kept.busy).toBe(true);
		expect(kept.title).toBeUndefined();
		expect(kept.model).toBeUndefined();
		expect(kept.project).toBeUndefined();
		expect(kept.piVersion).toBeUndefined();
		expect(utf8Length(JSON.stringify(batches[0]))).toBeLessThanOrEqual(MAX_RELAY_UPSERT_BATCH_BYTES);
	});

	it("resends a waiting message on worker and transport reconnect, and drops it on session delete", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const delivered: RelayIncomingMessage[] = [];
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async (msg) => {
				delivered.push(msg);
			},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		relay.onTransportOpen();
		const bridge = relay.createWorkerBridge();
		const firstFrames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-1", {}, (frame) => firstFrames.push(frame), () => {});
		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-compact", text: "during compaction" });
		expect(firstFrames.filter((f) => f.type === "message").map((f) => f.id)).toEqual(["m-compact"]);
		expect(sent.filter((f) => f.type === "ack")).toEqual([]);

		// A repeated frame while waiting is ignored.
		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-compact", text: "during compaction" });
		expect(delivered).toHaveLength(1);

		// The worker reconnects after compaction and receives the waiting message after the welcome.
		bridge.onDisconnect("h-1");
		const secondFrames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-2", {}, (frame) => secondFrames.push(frame), () => {});
		expect(secondFrames.map((f) => f.type)).toEqual(["welcome", "message"]);
		expect(secondFrames[1]).toMatchObject({ type: "message", id: "m-compact" });

		// The transport drops before the ack and reopens: the waiting message is sent again.
		relay.onTransportClose(1006, "dropped");
		relay.onTransportOpen();
		expect(secondFrames.filter((f) => f.type === "message" && f.id === "m-compact")).toHaveLength(2);
		expect(sent.filter((f) => f.type === "ack")).toEqual([]);
		bridge.onSend("h-2", { type: "ack", id: "m-compact" });
		expect(sent.filter((f) => f.type === "ack")).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-compact" }]);
		expect(relay.dedupe.has("sess-active", "m-compact")).toBe(true);

		// A room mention waits the same way until the worker acknowledges it.
		await relay.handleIncomingFrame({
			type: "message",
			toSessionId: "sess-active",
			messageId: "m-mention",
			room: "#ops",
			mention: true,
			text: "@sess-active check",
		});
		expect(secondFrames.some((f) => f.type === "message" && f.id === "m-mention")).toBe(true);
		expect(sent.filter((f) => f.type === "ack")).toHaveLength(1);
		bridge.onSend("h-2", { type: "ack", id: "m-mention" });
		expect(sent.filter((f) => f.type === "ack").at(-1)).toEqual({
			type: "ack",
			sessionId: "sess-active",
			messageId: "m-mention",
		});

		// A message whose sender was told it expired is no longer resent.
		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-expired", text: "gone" });
		await relay.handleIncomingFrame({
			type: "status",
			id: "m-expired",
			messageId: "m-expired",
			status: "expired",
			to: { sessionId: "sess-active" },
			at: Date.now(),
		});
		bridge.onDisconnect("h-2");
		const thirdFrames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-3", {}, (frame) => thirdFrames.push(frame), () => {});
		expect(thirdFrames.filter((f) => f.type === "message")).toEqual([]);

		// Deleting the session drops its waiting messages.
		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-deleted", text: "gone" });
		bridge.onSessionDeleted!("sess-active");
		bridge.onDisconnect("h-3");
		const fourthFrames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-4", {}, (frame) => fourthFrames.push(frame), () => {});
		expect(fourthFrames.filter((f) => f.type === "message")).toEqual([]);
		relay.stop();
	});

	it("ignores duplicate frames while wake/delivery is still in flight", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const delivered: RelayIncomingMessage[] = [];
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async (msg) => {
				delivered.push(msg);
				await gate;
			},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		relay.onTransportOpen();
		const bridge = relay.createWorkerBridge();
		const frames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-1", {}, (frame) => frames.push(frame), () => {});
		const first = relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-dup", text: "hi" });
		const second = relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-dup", text: "hi" });
		expect(delivered).toHaveLength(1);
		release();
		await Promise.all([first, second]);
		expect(delivered).toHaveLength(1);
		expect(frames.filter((f) => f.type === "message" && f.id === "m-dup")).toHaveLength(1);
		expect(sent.filter((f) => f.type === "ack")).toEqual([]);
		bridge.onSend("h-1", { type: "ack", id: "m-dup" });
		expect(sent.filter((f) => f.type === "ack")).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-dup" }]);
		expect(relay.dedupe.has("sess-active", "m-dup")).toBe(true);
		relay.stop();
	});

	it("expires a waiting message 300 s after its sentAt, not 300 s after arrival", async () => {
		vi.useFakeTimers();
		const home = tempHome();
		let relay: RelayV2Client | undefined;
		try {
			vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
			cleanups.push(() => home.cleanup());
			ensureDirs(home);
			const catalog: CatalogAgentRecord[] = [
				{
					agentId: "a1",
					sessionId: "sess-active",
					rootSessionId: "sess-active",
					cwd: "/tmp",
					realCwd: "/tmp",
					archived: false,
					pinned: false,
					generation: 1,
					leafId: null,
					createdAt: 1,
					updatedAt: 1,
					runState: "hibernated",
				},
			];
			const sent: Record<string, unknown>[] = [];
			relay = new RelayV2Client({
				paths: home,
				getServer: () => undefined,
				getCatalog: () => catalog,
				deliverMessage: async () => {},
				sendRaw: (frame) => {
					sent.push(frame);
					return true;
				},
			});
			relay.onTransportOpen();
			const bridge = relay.createWorkerBridge();
			const messageFrames = (frames: Record<string, unknown>[]) =>
				frames.filter((frame) => frame.type === "message").map((frame) => frame.id);

			// sentAt is 290 s ago, so only 10 s of the 300 s TTL remain from arrival.
			const now = Date.now();
			await relay.handleIncomingFrame({
				type: "message",
				toSessionId: "sess-active",
				messageId: "m-near",
				sentAt: new Date(now - 290_000).toISOString(),
				text: "near",
			});
			const firstFrames: Record<string, unknown>[] = [];
			bridge.onConnect("a1", "sess-active", "h-1", {}, (frame) => firstFrames.push(frame), () => {});
			expect(messageFrames(firstFrames)).toEqual(["m-near"]);
			bridge.onDisconnect("h-1");

			// 5 s after arrival: still inside the window counted from sentAt.
			vi.advanceTimersByTime(5_000);
			const secondFrames: Record<string, unknown>[] = [];
			bridge.onConnect("a1", "sess-active", "h-2", {}, (frame) => secondFrames.push(frame), () => {});
			expect(messageFrames(secondFrames)).toEqual(["m-near"]);
			bridge.onDisconnect("h-2");

			// Past sentAt + 300 s (only ~10 s after arrival): dropped and not resent to a later worker.
			vi.advanceTimersByTime(5_001);
			const thirdFrames: Record<string, unknown>[] = [];
			bridge.onConnect("a1", "sess-active", "h-3", {}, (frame) => thirdFrames.push(frame), () => {});
			expect(messageFrames(thirdFrames)).toEqual([]);
			bridge.onDisconnect("h-3");

			// A frame already past the TTL is dropped by its zero-delay timer.
			await relay.handleIncomingFrame({
				type: "message",
				toSessionId: "sess-active",
				messageId: "m-past",
				sentAt: new Date(Date.now() - 300_001).toISOString(),
				text: "past",
			});
			vi.advanceTimersByTime(1);
			const fourthFrames: Record<string, unknown>[] = [];
			bridge.onConnect("a1", "sess-active", "h-4", {}, (frame) => fourthFrames.push(frame), () => {});
			expect(messageFrames(fourthFrames)).toEqual([]);
			expect(sent.filter((frame) => frame.type === "ack")).toEqual([]);
		} finally {
			relay?.stop();
			vi.useRealTimers();
		}
	});

	it("logs a dedupe commit failure on worker ack without acking the server or dropping the waiting entry", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const sent: Record<string, unknown>[] = [];
		const logs: string[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => catalog,
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
			log: (line) => logs.push(line),
		});
		relay.onTransportOpen();
		const bridge = relay.createWorkerBridge();
		const firstFrames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-1", {}, (frame) => firstFrames.push(frame), () => {});
		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-fail", text: "hi" });
		expect(firstFrames.filter((frame) => frame.type === "message").map((frame) => frame.id)).toEqual(["m-fail"]);

		const commit = vi.spyOn(relay.dedupe, "commit").mockImplementation(() => {
			throw new Error("disk full");
		});
		try {
			expect(() => bridge.onSend("h-1", { type: "ack", id: "m-fail" })).not.toThrow();
			expect(sent.filter((frame) => frame.type === "ack")).toEqual([]);
			expect(relay.dedupe.has("sess-active", "m-fail")).toBe(false);
			expect(logs.some((line) => line.includes("failed to record dedupe") && line.includes("disk full"))).toBe(true);

			// The handle still works for other relay frames after the failed ack.
			bridge.onSend("h-1", { type: "pong" });
			bridge.onSend("h-1", { type: "state", state: "busy" });
			expect(sent).toContainEqual({ type: "pong", fromSessionId: "sess-active" });
			expect(sent).toContainEqual({ type: "state", state: "busy", fromSessionId: "sess-active" });
		} finally {
			commit.mockRestore();
		}

		// The waiting entry survived and is re-sent to a new worker; a later ack succeeds.
		bridge.onDisconnect("h-1");
		const secondFrames: Record<string, unknown>[] = [];
		bridge.onConnect("a1", "sess-active", "h-2", {}, (frame) => secondFrames.push(frame), () => {});
		expect(secondFrames.filter((frame) => frame.type === "message").map((frame) => frame.id)).toEqual(["m-fail"]);
		bridge.onSend("h-2", { type: "ack", id: "m-fail" });
		expect(relay.dedupe.has("sess-active", "m-fail")).toBe(true);
		expect(sent.filter((frame) => frame.type === "ack")).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-fail" }]);
		relay.stop();
	});

	it("delivers an unconfirmed message after a daemon restart and never re-runs a confirmed one", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const catalog: CatalogAgentRecord[] = [
			{
				agentId: "a1",
				sessionId: "sess-active",
				rootSessionId: "sess-active",
				cwd: "/tmp",
				realCwd: "/tmp",
				archived: false,
				pinned: false,
				generation: 1,
				leafId: null,
				createdAt: 1,
				updatedAt: 1,
				runState: "hibernated",
			},
		];
		const delivered: string[] = [];
		const makeClient = () => {
			const sent: Record<string, unknown>[] = [];
			const relay = new RelayV2Client({
				paths: home,
				getServer: () => undefined,
				getCatalog: () => catalog,
				deliverMessage: async (msg) => {
					delivered.push(msg.messageId);
				},
				sendRaw: (frame) => {
					sent.push(frame);
					return true;
				},
			});
			relay.onTransportOpen();
			const bridge = relay.createWorkerBridge();
			bridge.onConnect("a1", "sess-active", "h-1", {}, () => {}, () => {});
			const acks = () => sent.filter((frame) => frame.type === "ack");
			return { relay, bridge, acks };
		};

		const first = makeClient();
		await first.relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-unconfirmed", text: "one" });
		await first.relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-confirmed", text: "two" });
		expect(delivered).toEqual(["m-unconfirmed", "m-confirmed"]);
		expect(first.acks()).toEqual([]);
		first.bridge.onSend("h-1", { type: "ack", id: "m-confirmed" });
		expect(first.acks()).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-confirmed" }]);
		expect(first.relay.dedupe.has("sess-active", "m-confirmed")).toBe(true);
		expect(first.relay.dedupe.has("sess-active", "m-unconfirmed")).toBe(false);
		first.relay.stop();

		const restarted = makeClient();
		await restarted.relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-unconfirmed", text: "one" });
		expect(delivered).toEqual(["m-unconfirmed", "m-confirmed", "m-unconfirmed"]);
		expect(restarted.acks()).toEqual([]);
		restarted.bridge.onSend("h-1", { type: "ack", id: "m-unconfirmed" });
		expect(restarted.acks()).toEqual([{ type: "ack", sessionId: "sess-active", messageId: "m-unconfirmed" }]);
		await restarted.relay.handleIncomingFrame({ type: "message", toSessionId: "sess-active", messageId: "m-confirmed", text: "two" });
		expect(delivered).toEqual(["m-unconfirmed", "m-confirmed", "m-unconfirmed"]);
		expect(restarted.acks()).toEqual([
			{ type: "ack", sessionId: "sess-active", messageId: "m-unconfirmed" },
			{ type: "ack", sessionId: "sess-active", messageId: "m-confirmed" },
		]);
		restarted.relay.stop();
	});
});

describe("RelayV2Client daemon-owned Swarm Board publishing", () => {
	it("publishes board_update frames over /api/node/ws with dedupe, throttling, and offline flush", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => [],
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
			boardThrottleMs: 40,
		});

		const cards1 = [{ id: "c1", title: "Task 1", status: "todo" as const, updatedAt: 1 }];
		const cards2 = [{ id: "c1", title: "Task 1", status: "doing" as const, updatedAt: 2 }];

		// Queued while offline -> flushed automatically when /api/node/ws opens
		relay.publishBoardUpdate("sess-board", cards1);
		expect(sent.filter((f) => f.type === "board_update")).toHaveLength(0);

		relay.onTransportOpen();
		expect(sent.filter((f) => f.type === "board_update")).toEqual([
			{ type: "board_update", sessionId: "sess-board", cards: cards1 },
		]);

		// Duplicate snapshot is deduplicated
		relay.publishBoardUpdate("sess-board", cards1);
		expect(sent.filter((f) => f.type === "board_update")).toHaveLength(1);

		// Rapid update is throttled and flushed after boardThrottleMs
		relay.publishBoardUpdate("sess-board", cards2);
		expect(sent.filter((f) => f.type === "board_update")).toHaveLength(1);
		await until(() => sent.filter((f) => f.type === "board_update").length === 2, 2_000, "throttled board_update");
		expect(sent.filter((f) => f.type === "board_update").at(-1)).toEqual({
			type: "board_update",
			sessionId: "sess-board",
			cards: cards2,
		});
		relay.stop();
	});

	it("strictly confines relayBridge.onHttp to /api/node/relay/ and rejects arbitrary daemon pkn_ endpoints with 400", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const fetched: Array<{ url: string; auth: string | null }> = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => ({ url: "https://pika.example/u/alice", credential: `pkn_${"a".repeat(43)}` }),
			getCatalog: () => [],
			deliverMessage: async () => {},
			fetchFn: (async (input, init) => {
				const headers = new Headers(init?.headers);
				fetched.push({ url: String(input), auth: headers.get("authorization") });
				return new Response(JSON.stringify({ items: [] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}) as typeof fetch,
		});
		const bridge = relay.createWorkerBridge();

		// Must reject every non-/api/node/relay/ daemon endpoint & traversal/encoding bypass without calling fetch
		for (const badPath of [
			"/api/node/sync/providers",
			"/api/node/sync/providers/ack",
			"/api/node/ingest/batch",
			"/api/v1/nodes",
			"/api/node/relay/../sync/providers",
			"/api/node/relay/%2e%2e/sync/providers",
			"/api/node/relay/rooms/..",
			"/api/node/relay/rooms/%2e%2e",
			"/api/node/relay/rooms/.",
			"/api/node/relay/rooms\\..\\sync",
			"/api/node/relay//evil",
			"/api/node/relay/rooms\r\nX-Injected: 1",
			"https://evil.example/api/node/relay/rooms",
		]) {
			const res = await bridge.onHttp!({ path: badPath, method: "GET" });
			expect(res.ok, `expected ${badPath} to be rejected`).toBe(false);
			expect(res.status, `expected 400 for ${badPath}`).toBe(400);
		}
		expect(fetched).toHaveLength(0);

		// Valid /api/node/relay/ path is allowed and scoped under the configured server base path
		const okRes = await bridge.onHttp!({ path: "/api/node/relay/rooms", method: "GET" });
		expect(okRes.ok).toBe(true);
		expect(okRes.status).toBe(200);
		const dottedRes = await bridge.onHttp!({ path: "/api/node/relay/rooms/a..b", method: "GET" });
		expect(dottedRes.ok).toBe(true);
		expect(fetched).toEqual([
			{
				url: "https://pika.example/u/alice/api/node/relay/rooms",
				auth: `Bearer pkn_${"a".repeat(43)}`,
			},
			{
				url: "https://pika.example/u/alice/api/node/relay/rooms/a..b",
				auth: `Bearer pkn_${"a".repeat(43)}`,
			},
		]);
		relay.stop();
	});

	it("sends only the daemon session header on relay HTTP calls and refuses Bot-controlled sessions before fetch", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);
		const seen: Record<string, string>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => ({ url: "https://pika.example/u/alice", credential: `pkn_${"a".repeat(43)}` }),
			getCatalog: () => [],
			deliverMessage: async () => {},
			fetchFn: (async (_input, init) => {
				const headers: Record<string, string> = {};
				new Headers(init?.headers).forEach((value, key) => {
					headers[key] = value;
				});
				seen.push(headers);
				return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });
			}) as typeof fetch,
		});
		const bridge = relay.createWorkerBridge();
		const res = await bridge.onHttp!(
			{
				path: "/api/node/relay/rooms",
				method: "GET",
				headers: { "X-Pika-Controller-Gen": "2", "X-Evil": "drop-me" },
			},
			"sess-1",
			false,
		);
		expect(res.ok).toBe(true);
		expect(seen).toEqual([
			expect.objectContaining({
				authorization: `Bearer pkn_${"a".repeat(43)}`,
				"x-pika-session-id": "sess-1",
			}),
		]);
		expect(seen[0]).not.toHaveProperty("x-pika-controller-gen");
		expect(seen[0]).not.toHaveProperty("x-evil");

		// A Bot-controlled session is refused at once, before any fetch, and works after takeover.
		const refused = await bridge.onHttp!({ path: "/api/node/relay/rooms", method: "GET" }, "sess-1", true);
		expect([refused.ok, refused.code]).toEqual([false, "bot_controlled"]);
		expect(String(refused.error)).toContain("controlled by a Bot");
		expect(seen).toHaveLength(1);
		const allowed = await bridge.onHttp!({ path: "/api/node/relay/rooms", method: "GET" }, "sess-1", false);
		expect(allowed.ok).toBe(true);
		expect(seen).toHaveLength(2);
		relay.stop();
	});
});

describe("ModelsManager", () => {
	it("cancels an in-flight login via models.login_cancel (AbortSignal + login_prompt_cancel + cancelled event) and syncs magpie to 0600 auth.json", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let loginSignalAborted = false;
		const fakeRuntime: ModelsRuntimeLike = {
			getProviders: () => [{ id: "anthropic", name: "Anthropic", auth: { apiKey: {} } }],
			listCredentials: async () => [],
			login: async (_providerId, _type, interaction) => {
				interaction.notify({ type: "progress", message: "Starting login..." });
				interaction.signal?.addEventListener("abort", () => {
					loginSignalAborted = true;
				});
				await interaction.prompt({ type: "secret", message: "Enter API key" });
				return { type: "api_key", key: "never-reached" };
			},
			logout: vi.fn(async () => {}),
		};

		const events: NodeEvent[] = [];
		const peer: ModelsPeer = {
			name: "admin-peer",
			closed: false,
			send(msg) {
				events.push(msg);
			},
		};

		const models = new ModelsManager({ paths: home, promptTimeoutMs: 10_000, runtimeFactory: async () => fakeRuntime });
		const started = await models.loginStart(peer, { providerId: "anthropic", authType: "api_key" });

		await until(() => events.some((e) => e.type === "models.login_prompt"), 2_000, "login prompt");
		const promptEvt = events.find((e) => e.type === "models.login_prompt") as Extract<NodeEvent, { type: "models.login_prompt" }>;
		expect(promptEvt.loginId).toBe(started.loginId);

		// Cancel login -> aborts signal, emits login_prompt_cancel and login_event { type: "cancelled" }
		models.loginCancel(peer, started.loginId);
		await until(() => events.some((e) => e.type === "models.login_event" && e.event.type === "cancelled"), 2_000, "cancelled event");
		expect(loginSignalAborted).toBe(true);
		expect(events.some((e) => e.type === "models.login_prompt_cancel" && e.promptId === promptEvt.promptId)).toBe(true);

		// `models.sync_magpie` writes freshly provided creds to 0600 `$PIKA_NODE_HOME/agent/auth.json`
		const synced = await models.syncMagpie({ apiKey: "magpie-secret-fresh", baseUrl: "https://magpie.example/" });
		expect(synced).toEqual({
			providerId: "magpie",
			synced: true,
			modelCount: 0,
			effectiveBaseUrl: "https://magpie.example",
		});
		expect(statSync(home.agentAuth).mode & 0o777).toBe(0o600);
		const stored = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { key: string; env?: Record<string, string> }>;
		expect(stored.magpie?.key).toBe("magpie-secret-fresh");
		expect(stored.magpie?.env?.MAGPIE_BASE_URL).toBe("https://magpie.example");

		// `models.status` never reads or leaks secrets back out
		const status = await models.status();
		expect(JSON.stringify(status)).not.toContain("magpie-secret-fresh");
		await models.dispose();
	});

	it("returns contextWindow in status() and a sorted, credential-free read-only catalog() for agent.models", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const fakeRuntime: ModelsRuntimeLike = {
			getProviders: () => [
				{
					id: "xai",
					name: "xAI",
					auth: { apiKey: {} },
					getModels: () => [{ id: "grok-3", name: "Grok 3", reasoning: true, contextWindow: 131_072 }],
				},
				{
					id: "openai",
					name: "OpenAI",
					auth: { apiKey: {}, oauth: {} },
					getModels: () => [
						{ id: "gpt-4.1", name: "GPT-4.1", reasoning: false, contextWindow: 1_047_576 },
						{ id: "bad-zero-ctx", name: "Zero Ctx", contextWindow: 0 },
					],
				},
				{
					id: "anthropic",
					name: "Anthropic",
					auth: { apiKey: {}, oauth: {} },
					getModels: () => [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 }],
				},
				{
					id: "google",
					name: "Google",
					auth: { apiKey: {} },
					getModels: () => [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", reasoning: true, contextWindow: 1_000_000 }],
				},
			],
			listCredentials: async () => [
				{ providerId: "openai", type: "oauth" },
				{ providerId: "anthropic", type: "api_key" },
			],
			login: async () => ({ type: "api_key", key: "unused" }),
			logout: vi.fn(async () => {}),
		};

		const models = new ModelsManager({ paths: home, runtimeFactory: async () => fakeRuntime });
		await models.syncMagpie({ apiKey: "secret-should-never-appear-in-catalog" });

		// status() includes contextWindow when > 0 and omits <= 0
		const status = await models.status();
		const openaiStatus = status.providers.find((p) => p.providerId === "openai");
		expect(openaiStatus?.models).toEqual([
			{ id: "gpt-4.1", name: "GPT-4.1", reasoning: false, thinkingLevels: ["off"], contextWindow: 1_047_576 },
			{ id: "bad-zero-ctx", name: "Zero Ctx" },
		]);

		// catalog() sorts configured providers first (alphabetical within each group) and exposes NO auth metadata or secrets
		const catalog = await models.catalog();
		expect(isAgentModelsResult(catalog)).toBe(true);
		expect(catalog.providers.map((p) => [p.providerId, p.configured])).toEqual([
			["anthropic", true],
			["openai", true],
			["google", false],
			["xai", false],
		]);
		for (const provider of catalog.providers) {
			expect(isAgentModelProviderCatalog(provider)).toBe(true);
			expect(Object.keys(provider).sort()).toEqual(["configured", "models", "name", "providerId"]);
		}
		expect(catalog.providers[0]?.models).toEqual([
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, thinkingLevels: ["off", "minimal", "low", "medium", "high"], contextWindow: 200_000 },
		]);
		expect(JSON.stringify(catalog)).not.toContain("secret-should-never-appear-in-catalog");
		expect(JSON.stringify(catalog)).not.toContain("authTypes");
		expect(JSON.stringify(catalog)).not.toContain("activeType");

		await models.dispose();
	});

	it("applies synced Magpie vault payloads, discovers models, prioritizes Magpie in catalog, and clears cleanly", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let magpieConfigured = false;
		let magpieModels: { id: string; name?: string; reasoning?: boolean; contextWindow?: number }[] = [];
		let refreshCalls = 0;

		const makeRuntime = (): ModelsRuntimeLike => ({
			getProviders: () => [
				{ id: "anthropic", name: "Anthropic", auth: { apiKey: {} } },
				{ id: "magpie", name: "Magpie", auth: { apiKey: {} } },
			],
			getModels: (providerId) => (providerId === "magpie" ? magpieModels : []),
			refresh: async (opts) => {
				if (opts?.providers?.includes("magpie")) {
					refreshCalls += 1;
					const authRaw = existsSync(home.agentAuth) ? JSON.parse(readFileSync(home.agentAuth, "utf8")) : {};
					magpieConfigured = Boolean(authRaw?.magpie);
					magpieModels = magpieConfigured
						? [
								{ id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
								{ id: "openai/gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400_000 },
							]
						: [];
				}
				return { errors: new Map() };
			},
			listCredentials: async () => [
				{ providerId: "anthropic", type: "api_key" as const },
				...(magpieConfigured ? [{ providerId: "magpie", type: "api_key" as const }] : []),
			],
			login: async () => ({ type: "api_key", key: "unused" }),
			logout: vi.fn(async () => {}),
		});

		const models = new ModelsManager({ paths: home, runtimeFactory: async () => makeRuntime() });

		// 1. Apply remote Magpie payload (revision 3)
		const applied = await models.applySyncedMagpie({
			revision: 3,
			configured: true,
			cleared: false,
			baseUrl: "https://magpie.example.com/v1/",
			apiKey: "mgp_live_secret_token",
			updatedAt: Date.now(),
		});
		expect(applied).toEqual({
			providerId: "magpie",
			synced: true,
			revision: 3,
			modelCount: 2,
			effectiveBaseUrl: "https://magpie.example.com",
		});
		expect(refreshCalls).toBe(1);
		expect(statSync(home.agentAuth).mode & 0o777).toBe(0o600);
		const authJson = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { key?: string; env?: Record<string, string> }>;
		expect(authJson.magpie?.key).toBe("mgp_live_secret_token");
		expect(authJson.magpie?.env?.MAGPIE_BASE_URL).toBe("https://magpie.example.com");

		// Stored sync state in node.sqlite records revision + count without leaking API key
		const syncState = models.readStoredMagpieSyncState();
		expect(syncState?.revision).toBe(3);
		expect(syncState?.modelCount).toBe(2);
		const rawSyncState = readSyncState(home.db, "magpie");
		expect(rawSyncState).toBeTruthy();
		expect(rawSyncState).not.toContain("mgp_live_secret_token");

		// Catalog sorts configured Magpie FIRST ahead of Anthropic and includes discovered models
		const catalog = await models.catalog();
		expect(catalog.providers.map((p) => p.providerId)).toEqual(["magpie", "anthropic"]);
		expect(catalog.providers[0]?.configured).toBe(true);
		expect(catalog.providers[0]?.models.map((m) => m.id)).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-5"]);
		expect(JSON.stringify(catalog)).not.toContain("mgp_live_secret_token");

		// 2. Apply loopback URL without explicit API key -> injects loopback placeholder key "magpie-pi"
		const loopback = await models.applySyncedMagpie({
			revision: 4,
			configured: true,
			cleared: false,
			baseUrl: "http://127.0.0.1:3425",
			apiKey: null,
		});
		expect(loopback.revision).toBe(4);
		expect(loopback.effectiveBaseUrl).toBe("http://127.0.0.1:3425");
		const loopbackAuth = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, { key?: string; env?: Record<string, string> }>;
		expect(loopbackAuth.magpie?.key).toBe("magpie-pi");
		expect(loopbackAuth.magpie?.env?.MAGPIE_BASE_URL).toBe("http://127.0.0.1:3425");

		// 3. Apply cleared payload -> removes magpie entry from auth.json
		const cleared = await models.applySyncedMagpie({
			revision: 5,
			configured: false,
			cleared: true,
			baseUrl: null,
			apiKey: null,
		});
		expect(cleared.revision).toBe(5);
		expect(cleared.modelCount).toBe(0);
		const afterClear = JSON.parse(readFileSync(home.agentAuth, "utf8")) as Record<string, unknown>;
		expect(afterClear.magpie).toBeUndefined();

		await models.dispose();
	});
});
