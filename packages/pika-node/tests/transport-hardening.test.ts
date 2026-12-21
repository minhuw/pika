/**
 * Step 0 transport hardening tests covering all `pika-node` core transport ceilings and boundaries:
 * 1. Relay 65,536 B overflow fix (`agent.sync` 65,517 B + `pruneMissing`, oversized entry trimming/skipping, `sendRaw` ceiling)
 * 2. Pre-seal guard (`Link` `welcome.limits.maxFrameBytes`, `Daemon.handle` reply overflow, `Channel.send` reply & event overflow)
 * 3. `pika-term/1` DataChannel restriction to documented `term.*` operations only
 * 4. `snapshot.ts` `fitsSnapshotLimits` (`<= 700 KiB` + `argv` metadata), `term.attach` rollback on overflow, `term.list` `<= 700 KiB`
 * 5. `files.ts` (`fs.read`/`fs.gitShow` 400 KiB newlines, `fs.readDir` byte cap, `fs.list`/`git.status` JSON cap) & `checkouts.listOf` `<= 700 KiB`
 * 6. `bot.ts` (`bot.memory.write` preflight before disk/DB/server mutation, `bot.runs.list` 50x16 KiB cap, `bot.list`/`bot.needs.list` 700 KiB + no first-item bypass)
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { finishClientHandshake, generateIdentity, startHandshake, type Identity, type Session } from "@pika/protocol/crypto";
import {
	isBotNeedRecord,
	isBotRecord,
	isBotRunRecord,
	LIMITS,
	maxInnerJsonForFrame,
	parseNodeMessage,
	parseNodeToServer,
	producerJsonBudgetForFrame,
	utf8Length,
	type Body,
	type BotNeedRecord,
	type BotRecord,
	type Checkout,
	type Hs2,
	type NodeMessage,
	type Rec,
	type Results,
	type TerminalInfo,
} from "@pika/protocol/protocol";
import type { CatalogAgentRecord } from "../src/agent.ts";
import { botDirectory } from "../src/bot.ts";
import { listOf } from "../src/checkouts.ts";
import { Daemon, type Peer } from "../src/daemon.ts";
import { Files } from "../src/files.ts";
import { Link } from "../src/link.ts";
import { ensureDirs } from "../src/paths.ts";
import {
	batchAgentSync,
	batchSessionUpserts,
	MAX_RELAY_UPSERT_BATCH_BYTES,
	RELAY_SAFE_FRAME_BYTES,
	RelayV2Client,
	toRelayAgentSyncEntry,
	type RelayCatalogEntry,
} from "../src/relay.ts";
import { fitsSnapshotLimits } from "../src/snapshot.ts";
import { allowPending, loadIdentity, saveConfig } from "../src/store.ts";
import {
	connectDaemonPeer,
	createDaemonTestEnv,
	git,
	Inbox,
	innerClient,
	MOCK_AGENT_WORKER,
	tempHome,
	tempWorkspace,
	until,
	type InnerClient,
} from "./support.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()!();
	}
});

function makeCatalogRecord(idx: number, overrides: Partial<CatalogAgentRecord> = {}): CatalogAgentRecord {
	const now = 1_700_000_000_000 + idx;
	return {
		agentId: `ag_${String(idx).padStart(4, "0")}`,
		sessionId: `sess_${String(idx).padStart(4, "0")}`,
		rootSessionId: `sess_${String(idx).padStart(4, "0")}`,
		sessionIds: [`sess_${String(idx).padStart(4, "0")}`],
		kind: "agent",
		cwd: `/work/proj-${idx}`,
		realCwd: `/work/proj-${idx}`,
		projectKey: `local:node-1:${String(idx).padStart(16, "0")}`,
		projectName: `proj-${idx}`,
		projectRoot: `/work/proj-${idx}`,
		name: `Agent ${idx}`,
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		createdAt: now,
		updatedAt: now,
		runState: "hibernated",
		...overrides,
	};
}

describe("Step 0: Relay 65,536 B overflow fix (relay.ts)", () => {
	it("never exceeds 65,536 B when adding pruneMissing: true even when raw batch JSON is 65,517 B", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		// Build 2 records whose unpruned `{"type":"agent.sync","agents":[e0,e1]}` is right at 65,517 B
		// (adding `,"pruneMissing":true` (+20 B) would become 65,537 B > 65,536 B!).
		const rec0 = makeCatalogRecord(0, { name: "A".repeat(32_500) });
		const rec1 = makeCatalogRecord(1, { name: "B".repeat(32_500) });
		const baseEntries = [toRelayAgentSyncEntry(rec0), toRelayAgentSyncEntry(rec1)];
		const baseLen = utf8Length(JSON.stringify({ type: "agent.sync", agents: baseEntries }));
		const delta = 65_517 - baseLen;
		expect(delta).toBeGreaterThan(-5_000);
		rec1.name = "B".repeat(32_500 + delta);
		const exactEntries = [toRelayAgentSyncEntry(rec0), toRelayAgentSyncEntry(rec1)];
		expect(utf8Length(JSON.stringify({ type: "agent.sync", agents: exactEntries }))).toBe(65_517);

		// Even when caller explicitly passes MAX_RELAY_UPSERT_BATCH_BYTES (65,536), reserving pruneMissing splits it into 2 batches.
		const explicitBatches = batchAgentSync(exactEntries, MAX_RELAY_UPSERT_BATCH_BYTES);
		expect(explicitBatches.length).toBe(2);
		for (const batch of explicitBatches) {
			expect(utf8Length(JSON.stringify({ ...batch, pruneMissing: true }))).toBeLessThanOrEqual(MAX_RELAY_UPSERT_BATCH_BYTES);
		}

		// End-to-end RelayV2Client.syncAgents() emits every frame <= RELAY_SAFE_FRAME_BYTES (<= 65,536 B).
		const sent: Record<string, unknown>[] = [];
		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => [rec0, rec1],
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		cleanups.push(() => relay.stop());

		relay.syncAgents();
		const syncFrames = sent.filter((f) => f.type === "agent.sync");
		expect(syncFrames.length).toBe(2);
		for (const frame of syncFrames) {
			const bytes = utf8Length(JSON.stringify(frame));
			expect(bytes).toBeLessThanOrEqual(RELAY_SAFE_FRAME_BYTES);
			expect(bytes).toBeLessThanOrEqual(MAX_RELAY_UPSERT_BATCH_BYTES);
			expect(frame.pruneMissing).toBeUndefined();
		}

		// When a single batch fits safely with pruneMissing: true, pruneMissing IS set and total <= 65,408 B.
		sent.length = 0;
		const smallRelay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => [makeCatalogRecord(99, { name: "Normal agent" })],
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
		});
		cleanups.push(() => smallRelay.stop());
		smallRelay.syncAgents();
		expect(sent).toHaveLength(1);
		expect(sent[0]!.pruneMissing).toBe(true);
		expect(utf8Length(JSON.stringify(sent[0]))).toBeLessThanOrEqual(RELAY_SAFE_FRAME_BYTES);
	});

	it("trims individually oversized entries, skips un-trimmable entries with a warning log (omitting pruneMissing), and guards sendRaw", () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const logs: string[] = [];
		const sent: Record<string, unknown>[] = [];

		// Entry 1: huge name + cwd (70 KiB) -> trimmable!
		const trimmable = makeCatalogRecord(1, {
			name: "N".repeat(70 * 1024),
			cwd: `/${"c".repeat(10 * 1024)}`,
		});
		// Entry 2: pathological 70 KiB agentId -> un-trimmable, must be skipped with warning!
		const untrimmable = makeCatalogRecord(2, {
			agentId: `ag_${"Z".repeat(70 * 1024)}`,
		});

		const relay = new RelayV2Client({
			paths: home,
			getServer: () => undefined,
			getCatalog: () => [trimmable, untrimmable],
			deliverMessage: async () => {},
			sendRaw: (frame) => {
				sent.push(frame);
				return true;
			},
			log: (line) => logs.push(line),
		});
		cleanups.push(() => relay.stop());

		relay.syncAgents();
		expect(sent).toHaveLength(1);
		const frame = sent[0] as { type: string; agents: Array<{ agentId: string; name?: string }>; pruneMissing?: boolean };
		expect(frame.type).toBe("agent.sync");
		expect(utf8Length(JSON.stringify(frame))).toBeLessThanOrEqual(RELAY_SAFE_FRAME_BYTES);
		expect(frame.agents.map((a) => a.agentId)).toEqual(["ag_0001"]);
		expect(frame.agents[0]!.name).toBeUndefined();
		// Skipping an entry must NOT emit pruneMissing: true (otherwise server would mistakenly prune it)
		expect(frame.pruneMissing).toBeUndefined();
		expect(logs.some((l) => l.includes("skipped oversized agent.sync entry"))).toBe(true);

		// session.upsert trims huge name/cwd and skips pathological 70 KiB sessionId
		const skippedCatalog: string[] = [];
		const hugeSession: RelayCatalogEntry = {
			sessionId: "sess-trim",
			name: "X".repeat(70 * 1024),
			cwd: "/work/ok",
			archived: false,
			pinned: false,
			subscribeRoomWakeups: true,
		};
		const impossibleSession: RelayCatalogEntry = {
			sessionId: `s_${"Y".repeat(70 * 1024)}`,
			cwd: "/work/bad",
			archived: false,
			pinned: false,
			subscribeRoomWakeups: true,
		};
		const catBatches = batchSessionUpserts([hugeSession, impossibleSession], RELAY_SAFE_FRAME_BYTES, (entry) => {
			skippedCatalog.push(entry.sessionId);
		});
		expect(catBatches).toHaveLength(1);
		expect(catBatches[0]!.sessions.map((s) => s.sessionId)).toEqual(["sess-trim"]);
		expect(utf8Length(JSON.stringify(catBatches[0]))).toBeLessThanOrEqual(RELAY_SAFE_FRAME_BYTES);
		expect(skippedCatalog).toEqual([impossibleSession.sessionId]);

		// sendRaw defensive ceiling drops any raw frame > 65,536 B without invoking underlying WS sender
		const beforeCount = sent.length;
		expect(relay.sendRaw({ type: "board_update", sessionId: "s1", cards: [{ id: "1", title: "X".repeat(70 * 1024), status: "todo", updatedAt: 1 }] })).toBe(false);
		expect(sent.length).toBe(beforeCount);
		expect(logs.some((l) => l.includes("dropped oversized board_update frame"))).toBe(true);
	});
});

describe("Step 0: Link welcome.limits.maxFrameBytes, Daemon.handle reply guard, and Channel.send overflow guard", () => {
	async function startMockLinkHarness(advertisedMaxFrameBytes: number) {
		const home = tempHome();
		const ws = tempWorkspace();
		ensureDirs(home);

		const credential = `pkn_${randomBytes(32).toString("base64url")}`;
		const nodeId = "11111111-2222-3333-4444-555555555555";
		const httpServer: HttpServer = createServer((_req, res) => {
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

		let nodeWs: WebSocket | undefined;
		let wsClosed = false;
		const outerFrameByteLengths: number[] = [];
		const channels = new Map<string, (frame: Record<string, unknown>) => void>();

		const wss = new WebSocketServer({ server: httpServer, path: "/api/node/ws" });
		wss.on("connection", (socket) => {
			nodeWs = socket;
			socket.on("close", () => {
				wsClosed = true;
			});
			socket.on("message", (data) => {
				const rawText = data.toString("utf8");
				const byteLen = Buffer.byteLength(rawText, "utf8");
				outerFrameByteLengths.push(byteLen);
				// Enforce the advertised server frame ceiling just like Cloudflare/native ws_hub!
				if (byteLen > advertisedMaxFrameBytes) {
					socket.close(1008, "frame_too_large");
					return;
				}
				if (rawText === '{"type":"ping"}') {
					socket.send('{"type":"pong"}');
					return;
				}
				const parsed = parseNodeToServer(JSON.parse(rawText));
				if (!parsed.ok) return;
				const frame = parsed.message;
				if (frame.type === "hello") {
					socket.send(
						JSON.stringify({
							type: "welcome",
							node: nodeId,
							nodeName: "hardened-node",
							serverVersion: "test",
							transportVersion: 2,
							limits: { heartbeatSeconds: 20, maxFrameBytes: advertisedMaxFrameBytes, maxChannels: 64 },
						}),
					);
				} else if (frame.type === "frame" || frame.type === "close") {
					channels.get(frame.channel)?.(frame as unknown as Record<string, unknown>);
				}
			});
		});

		saveConfig(home, { version: 1, server: { url, credential }, roots: [ws.dir] });
		const identity = await loadIdentity(home);
		const logs: string[] = [];
		const capturedPeers: Peer[] = [];
		let link: Link | undefined;
		const daemon = new Daemon({
			paths: home,
			nodeId: () => link?.node ?? "local",
			nodeName: () => link?.nodeName,
			agentOptions: { workerPath: MOCK_AGENT_WORKER },
			log: (line) => logs.push(line),
		});
		const origAddPeer = daemon.addPeer.bind(daemon);
		daemon.addPeer = (peer: Peer) => {
			capturedPeers.push(peer);
			origAddPeer(peer);
		};

		link = new Link({
			paths: home,
			daemon,
			identity,
			log: (line) => logs.push(line),
		});
		link.start();
		await until(() => link.state.state === "online", 5_000, "link online");

		// Pre-allow a browser identity
		const browserId: Identity = await generateIdentity();
		const inbox = new Inbox();
		let liveSession: Session | undefined;
		let channelClosed = false;
		let tail = Promise.resolve();
		const channelId = randomBytes(16).toString("base64url");
		let pending: Awaited<ReturnType<typeof startHandshake>>;

		// Enroll first by adding to pending -> allowPending
		channels.set(channelId, (frame) => {
			if (frame.type === "close") {
				channelClosed = true;
				return;
			}
			const body = frame.body as Record<string, unknown>;
			tail = tail.then(async () => {
				if (body.t === "hs2") {
					const finished = await finishClientHandshake(pending, body as unknown as Hs2);
					liveSession = finished.session;
					nodeWs!.send(JSON.stringify({ type: "frame", channel: channelId, body: finished.hs3 }));
				} else if (body.t === "rec") {
					const text = await liveSession!.open(body as unknown as Rec);
					const msg = JSON.parse(text);
					const parsed = parseNodeMessage(msg);
					if (!parsed.ok) throw new Error(`invalid node message: ${text.slice(0, 200)}`);
					inbox.push(msg);
				}
			});
		});

		// Trigger pending enrollment then allow
		const enrollCh = randomBytes(16).toString("base64url");
		let enrollClosed = false;
		let enrollPending: Awaited<ReturnType<typeof startHandshake>>;
		channels.set(enrollCh, (frame) => {
			if (frame.type === "close") {
				enrollClosed = true;
				return;
			}
			const body = frame.body as Record<string, unknown>;
			if (body.t === "hs2") {
				void finishClientHandshake(enrollPending, body as unknown as Hs2).then((f) => {
					nodeWs!.send(JSON.stringify({ type: "frame", channel: enrollCh, body: f.hs3 }));
				});
			}
		});
		nodeWs!.send(JSON.stringify({ type: "open", channel: enrollCh, client: { session: "enr1" } }));
		enrollPending = await startHandshake(browserId, { channel: enrollCh, node: nodeId }, "test-browser");
		nodeWs!.send(JSON.stringify({ type: "frame", channel: enrollCh, body: enrollPending.hs1 }));
		await until(() => enrollClosed, 5_000, "enrollment channel closed");
		allowPending(home, browserId.fingerprint, Date.now(), { role: "admin" });

		// Now open authenticated channel
		nodeWs!.send(JSON.stringify({ type: "open", channel: channelId, client: { session: "auth1" } }));
		pending = await startHandshake(browserId, { channel: channelId, node: nodeId }, "test-browser");
		nodeWs!.send(JSON.stringify({ type: "frame", channel: channelId, body: pending.hs1 }));
		await inbox.waitFor((m) => m.type === "welcome", 5_000, "channel welcome");

		let sendTail = Promise.resolve();
		const client: InnerClient = innerClient(
			inbox,
			(message) => {
				sendTail = sendTail.then(async () => {
					const rec = await liveSession!.seal(JSON.stringify(message));
					nodeWs!.send(JSON.stringify({ type: "frame", channel: channelId, body: rec as unknown as Body }));
				});
			},
			() => {},
		);

		cleanups.push(async () => {
			link.stop();
			await daemon.shutdown();
			await new Promise<void>((resolve) => wss.close(() => httpServer.close(() => resolve())));
			home.cleanup();
			ws.cleanup();
		});

		return {
			home,
			ws,
			daemon,
			link,
			client,
			channelPeer: capturedPeers.at(-1)!,
			logs,
			outerFrameByteLengths,
			isWsClosed: () => wsClosed,
			isChannelClosed: () => channelClosed,
		};
	}

	it("captures welcome.limits.maxFrameBytes (1 MiB), guards Daemon.handle oversized replies, and guards Channel.send event & reply overflow without closing WS", async () => {
		const h = await startMockLinkHarness(1_048_576);
		const expectedMaxInner = maxInnerJsonForFrame(1_048_576);
		expect(h.link.maxFrameBytes).toBe(1_048_576);
		expect(h.link.effectiveMaxInnerJson()).toBe(expectedMaxInner);
		expect(h.daemon.effectiveMaxInnerJson(h.channelPeer)).toBe(expectedMaxInner);
		expect(h.channelPeer.maxInnerJsonBytes?.()).toBe(expectedMaxInner);

		// 1. Daemon.handle reply overflow guard: seed a bot whose on-disk MEMORY.md was edited past 800 KiB
		await h.daemon.bots.applyServerSyncSnapshot({
			bots: [
				{
					id: "bot_bigdisk",
					slug: "big-disk",
					name: "Big Disk",
					hostNodeId: "node-1",
					hostGeneration: 1,
					soulMd: "ok",
					memoryMd: "ok",
					hasUndo: false,
					permissionMode: "propose-only",
					enabled: true,
					revision: 1,
					createdAt: 1,
					updatedAt: 1,
				},
			],
			automations: [],
		});
		writeFileSync(join(botDirectory(h.home, "bot_bigdisk"), "MEMORY.md"), "M".repeat(820 * 1024));

		const readErr = await h.client.requestError("bot.memory.read", { botId: "bot_bigdisk" });
		expect(readErr.code).toBe("too_large");
		expect(h.isWsClosed()).toBe(false);
		expect(h.isChannelClosed()).toBe(false);

		// 2. Channel.send defensive guard for oversized EVENT (never seals oversized frame, emits compact too_large error notice)
		const oversizedEvent = {
			type: "term.snapshot",
			terminalId: "t12345",
			snapshot: { data: "X".repeat(expectedMaxInner + 10_000), cols: 80, rows: 24, outputSequence: 1 },
		} as unknown as NodeMessage;
		const beforeIdx = h.client.inbox.messages.length;
		h.channelPeer.send(oversizedEvent);
		const notice = await h.client.inbox.waitFor(
			(m) => m.type === "error" && m.code === "too_large" && m.terminalId === "t12345",
			5_000,
			"Channel.send event overflow notice",
		);
		expect(notice.message).toMatch(/term\.snapshot event exceeds/);
		expect(h.client.inbox.messages.slice(beforeIdx).some((m) => m.type === "term.snapshot")).toBe(false);
		expect(h.logs.some((l) => l.includes("dropped oversized term.snapshot event"))).toBe(true);

		// 3. Channel.send defensive guard for oversized REPLY sent directly to channelPeer
		h.channelPeer.send({
			type: "reply",
			id: "direct-ovf-1",
			result: { huge: "Y".repeat(expectedMaxInner + 10_000) } as never,
		});
		const replyNotice = await h.client.inbox.waitFor(
			(m) => m.type === "reply" && m.id === "direct-ovf-1",
			5_000,
			"Channel.send reply overflow fallback",
		);
		expect((replyNotice.error as { code?: string })?.code).toBe("too_large");

		// 4. Encrypted channel & WS remain completely healthy for subsequent RPCs, and ZERO outer frames exceeded 1 MiB!
		const listed = await h.client.request<Results["term.list"]>("term.list");
		expect(listed.terminals).toEqual([]);
		expect(h.isWsClosed()).toBe(false);
		expect(h.isChannelClosed()).toBe(false);
		expect(Math.max(...h.outerFrameByteLengths)).toBeLessThanOrEqual(1_048_576);
	}, 20_000);
});

describe("Step 0: pika-term/1 DataChannel strict terminal-only boundary (daemon.ts)", () => {
	it("rejects non-term.* RPCs and notices on pika-term/1 with unsupported without bypassing #peers lifecycle", async () => {
		const helperSent: Record<string, unknown>[] = [];
		const msgListeners = new Set<(msg: Record<string, unknown>) => void>();
		const env = createDaemonTestEnv({
			server: null,
			config: { desktop: "off" },
			rtcOptions: {
				spawnHelper: () => ({
					pid: 8888,
					send: (msg) => {
						helperSent.push(msg);
					},
					onMessage: (fn) => {
						msgListeners.add(fn);
						return () => msgListeners.delete(fn);
					},
					onExit: () => () => {},
					kill() {},
				}),
			},
		});
		cleanups.push(() => env.cleanup());

		const targetFile = join(env.workspace.dir, "secret.txt");
		writeFileSync(targetFile, "hello from disk\n");

		const { client } = connectDaemonPeer(env.daemon, {
			name: "rtc-admin",
			channelId: "ch-rtc-iso",
			fingerprint: "a".repeat(64),
			role: "admin",
			validate: false,
		});
		const { terminal } = await client.request<{ terminal: TerminalInfo }>("term.create", {
			cols: 80,
			rows: 24,
			cwd: env.workspace.dir,
			argv: ["cat"],
		});
		const tid = terminal.terminalId;
		const opened = await client.request<{ rtcId: string }>("rtc.open", {
			targets: [{ kind: "terminal", id: tid }],
		});

		const emitTermChannel = (payload: object) => {
			for (const fn of [...msgListeners]) {
				fn({
					type: "channel.data",
					rtcId: opened.rtcId,
					channel: "pika-term/1",
					dataBase64: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
					binary: false,
				});
			}
		};
		for (const fn of [...msgListeners]) {
			fn({ type: "channel.open", rtcId: opened.rtcId, channel: "pika-term/1" });
		}

		const decodeSent = () =>
			helperSent
				.filter((m) => m.type === "channel.send" && m.channel === "pika-term/1")
				.map((m) => JSON.parse(Buffer.from(m.dataBase64 as string, "base64").toString("utf8")) as Record<string, unknown>);

		// Every disallowed RPC must be rejected with unsupported and MUST NOT execute
		const disallowedRpcs: Array<Record<string, unknown>> = [
			{ type: "fs.read", id: "bad-fs-read", path: targetFile },
			{ type: "fs.watch", id: "bad-fs-watch", path: targetFile },
			{ type: "agent.list", id: "bad-agent-list" },
			{ type: "term.create", id: "bad-term-create", cols: 80, rows: 24, cwd: env.workspace.dir },
			{ type: "term.list", id: "bad-term-list" },
			{ type: "clients.list", id: "bad-clients-list" },
			{ type: "bot.list", id: "bad-bot-list" },
		];
		for (const rpc of disallowedRpcs) {
			emitTermChannel(rpc);
		}
		// Disallowed notice (browser.input) must also be rejected with unsupported
		emitTermChannel({ type: "browser.input", agentId: "ag1", event: { kind: "key", action: "down", key: "a" } });

		await until(() => decodeSent().length >= disallowedRpcs.length + 1, 2_000, "pika-term/1 rejections");
		const frames = decodeSent();
		for (const rpc of disallowedRpcs) {
			const reply = frames.find((f) => f.type === "reply" && f.id === rpc.id);
			expect(reply, `expected rejection reply for ${String(rpc.type)}`).toBeDefined();
			expect((reply!.error as { code?: string; message?: string })?.code).toBe("unsupported");
			expect((reply!.error as { message?: string })?.message).toMatch(/not allowed on pika-term\/1/);
		}
		expect(frames.some((f) => f.type === "error" && f.code === "unsupported")).toBe(true);
		// Verify term.create did NOT run (still only 1 terminal!)
		expect(env.daemon.terminalCount).toBe(1);

		// Allowed operations (term.attach, term.resize, term.input, term.detach) STILL work cleanly
		emitTermChannel({ type: "term.attach", id: "ok-attach", terminalId: tid });
		await until(
			() => decodeSent().some((f) => f.type === "reply" && f.id === "ok-attach" && f.result !== undefined),
			2_000,
			"allowed term.attach reply",
		);
		emitTermChannel({ type: "term.detach", id: "ok-detach", terminalId: tid });
		await until(
			() => decodeSent().some((f) => f.type === "reply" && f.id === "ok-detach" && f.result !== undefined),
			2_000,
			"allowed term.detach reply",
		);

		await client.request("term.kill", { terminalId: tid, signal: "SIGKILL" });
	});
});

describe("Step 0: Snapshot limits, term.attach rollback, and term.list 700 KiB cap (snapshot.ts, daemon.ts)", () => {
	it("re-budgets fitsSnapshotLimits to <= 700 KiB and accounts for full terminal metadata including argv bytes", () => {
		const budget = producerJsonBudgetForFrame();
		expect(budget).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);

		// 400 KiB of newlines is <= 512 KiB raw UTF-8, but ~800 KiB JSON-escaped -> MUST NOT fit!
		const newlineHeavy = "\n".repeat(400 * 1024);
		expect(utf8Length(newlineHeavy)).toBeLessThanOrEqual(LIMITS.maxSnapshotBytes);
		expect(fitsSnapshotLimits(newlineHeavy)).toBe(false);

		// 200 KiB ASCII fits with normal argv, but fails when terminalInfo carries 550 KiB argv!
		const mediumData = "A".repeat(200 * 1024);
		expect(fitsSnapshotLimits(mediumData)).toBe(true);
		expect(
			fitsSnapshotLimits(mediumData, {
				terminalInfo: { argv: ["sh", "-c", "X".repeat(550 * 1024)] },
			}),
		).toBe(false);
	});

	it("rolls back pty.attachments when term.attach reply overflows effectiveMaxInnerJson (zero ghost attachment)", async () => {
		const env = createDaemonTestEnv({
			server: null,
			config: { desktop: "off" },
		});
		cleanups.push(() => env.cleanup());

		// Spawn a real PTY with ~240 KiB of argv (4 x 60 KiB args so it fits POSIX MAX_ARG_STRLEN on macOS & Linux)
		const bigArgv = ["sh", "-c", "exec cat", "--", ...Array.from({ length: 4 }, () => "A".repeat(60 * 1024))];
		const pty = env.daemon.create({ cols: 80, rows: 24, cwd: env.workspace.dir, argv: bigArgv });
		const tid = pty.id;

		// Peer A has a 256 KiB server frame ceiling -> effectiveMaxInnerJson = 188,202 B (< 240 KiB terminal metadata!)
		const inboxA = new Inbox();
		const peerA: Peer = {
			name: "small-frame-peer",
			closed: false,
			role: "admin",
			maxInnerJsonBytes: () => maxInnerJsonForFrame(256 * 1024),
			send: (msg) => inboxA.push(msg as NodeMessage & Record<string, unknown>),
			buffered: () => 0,
		};
		env.daemon.addPeer(peerA);
		const clientA = innerClient(inboxA, (msg) => env.daemon.handle(peerA, msg), () => env.daemon.removePeer(peerA));

		// Peer B has normal 1 MiB ceiling -> effectiveMaxInnerJson = 778,122 B (> 240 KiB) -> attaches cleanly
		const { client: clientB } = env.connectPeer("admin", "normal-peer");

		// Peer A's term.attach must fail cleanly with too_large and leave ZERO ghost attachment!
		const err = await clientA.requestError("term.attach", { terminalId: tid });
		expect(err.code).toBe("too_large");

		// Peer B attaches and sends input to `cat` -> Peer B receives output, Peer A receives ZERO term.output frames!
		await clientB.request("term.attach", { terminalId: tid });
		clientB.send({ type: "term.input", terminalId: tid, data: "no-ghost-output\n" });
		await clientB.inbox.waitFor(
			(m) => m.type === "term.output" && m.terminalId === tid && String(m.data).includes("no-ghost-output"),
			5_000,
			"peer B cat output",
		);
		await new Promise((r) => setTimeout(r, 60));
		expect(inboxA.messages.filter((m) => m.type === "term.output" && m.terminalId === tid)).toHaveLength(0);

		await clientB.request("term.kill", { terminalId: tid, signal: "SIGKILL" });
	});

	it("bounds term.list serialized reply to <= 700 KiB by compacting oversized argv or setting truncated: true", async () => {
		const env = createDaemonTestEnv({
			server: null,
			config: { desktop: "off" },
		});
		cleanups.push(() => env.cleanup());

		// Create 4 terminals each with ~200 KiB argv (~800 KiB total > 700 KiB)
		const ids: string[] = [];
		for (let i = 0; i < 4; i++) {
			const bigArgv = ["sh", "-c", "sleep 30", "--", ...Array.from({ length: 4 }, () => String(i).repeat(50 * 1024))];
			ids.push(env.daemon.create({ cols: 80, rows: 24, cwd: env.workspace.dir, argv: bigArgv }).id);
		}

		const { client } = env.connectPeer("admin", "term-lister");
		const listed = await client.request<Results["term.list"]>("term.list");
		expect(listed.truncated).toBe(true);
		expect(listed.terminals.length).toBeGreaterThan(0);
		const replyBytes = utf8Length(JSON.stringify({ type: "reply", id: "r1", result: listed }));
		expect(replyBytes).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);

		for (const id of ids) {
			await client.request("term.kill", { terminalId: id, signal: "SIGKILL" });
		}
	});
});

describe("Step 0: Files & Checkouts 700 KiB budgets (files.ts, checkouts.ts)", () => {
	it("rejects 400 KiB newline-only fs.read and fs.gitShow with too_large while still allowing a 512 KiB binary file", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		const files = new Files({ uploads: home.uploads, log: () => {} });
		cleanups.push(() => files.shutdown());

		const repo = join(ws.dir, "repo");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q");

		const newlinesPath = join(repo, "newlines.txt");
		writeFileSync(newlinesPath, "\n".repeat(400 * 1024)); // 400 KiB raw -> 800 KiB JSON-escaped!
		git(repo, "add", "newlines.txt");

		await expect(files.read(newlinesPath)).rejects.toMatchObject({ code: "too_large" });
		await expect(files.gitShow(newlinesPath, "index")).rejects.toMatchObject({ code: "too_large" });

		// 512 KiB binary file (~699 KiB base64url) still fits within 700 KiB!
		const binPath = join(repo, "full.bin");
		writeFileSync(binPath, Buffer.alloc(512 * 1024, 0));
		const binRes = await files.read(binPath);
		expect(binRes.encoding).toBe("base64");
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: binRes }))).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);
	});

	it("enforces <= 700 KiB serialized JSON byte cap on fs.readDir alongside the 5,000 count cap", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		const files = new Files({ uploads: home.uploads, log: () => {} });
		cleanups.push(() => files.shutdown());

		const bigDir = join(ws.dir, "many-long-names");
		mkdirSync(bigDir, { recursive: true });
		// 2,800 files (< 5,000 count cap) each with a 240-byte name -> ~840 KiB serialized JSON (> 700 KiB)
		const pad = "a".repeat(225);
		for (let i = 0; i < 2_800; i++) {
			writeFileSync(join(bigDir, `f_${String(i).padStart(4, "0")}_${pad}.txt`), "");
		}

		const listing = await files.readDir(bigDir);
		expect(listing.truncated).toBe(true);
		expect(listing.entries.length).toBeGreaterThan(0);
		expect(listing.entries.length).toBeLessThan(2_800);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: listing }))).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);
	});

	it("bounds fs.list (with JSON-escaped characters) and git.status serialized replies to <= 700 KiB", async () => {
		const home = tempHome();
		const ws = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			ws.cleanup();
		});
		const files = new Files({ uploads: home.uploads, log: () => {} });
		cleanups.push(() => files.shutdown());

		const dir = join(ws.dir, "escaped-paths");
		mkdirSync(dir, { recursive: true });
		// Filenames with quotes expand 2x in JSON (`"` -> `\"`); test against a tight 8 KiB budget to verify exact JSON byte accounting.
		const quoteName = `${'"'.repeat(80)}`;
		for (let i = 0; i < 80; i++) {
			writeFileSync(join(dir, `${String(i).padStart(3, "0")}_${quoteName}`), "x");
		}
		const listRes = await files.list(dir, 5_000, 8 * 1024);
		expect(listRes.truncated).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: listRes }))).toBeLessThanOrEqual(8 * 1024);

		// git.status also respects tight/700 KiB serialized JSON budget
		git(dir, "init", "-q");
		const statusRes = await files.gitStatus(dir, 8 * 1024);
		expect(statusRes.truncated).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: statusRes }))).toBeLessThanOrEqual(8 * 1024);
	});

	it("re-budgets checkouts.listOf from 1 MiB to <= 700 KiB with truncated: true and zero first-item bypass", () => {
		const mkCheckout = (i: number, pathLen: number): Checkout => ({
			id: String(i).padStart(32, "a"),
			kind: "folder",
			path: `/${"x".repeat(pathLen)}/${i}`,
			project: `proj-${i}`,
			name: `proj-${i}`,
			source: "configured",
			settings: {},
			worktrees: [],
		});

		const many = Array.from({ length: 250 }, (_, i) => mkCheckout(i, 3_800));
		const cut = listOf(many);
		expect(cut.truncated).toBe(true);
		expect(cut.checkouts.length).toBeGreaterThan(0);
		expect(cut.checkouts.length).toBeLessThan(250);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: cut }))).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);

		// Tight ceiling cannot be bypassed by item #0
		const singleHuge = listOf([mkCheckout(0, 3_800)], 2_048);
		expect(singleHuge.truncated).toBe(true);
		expect(singleHuge.checkouts).toHaveLength(0);
	});
});

describe("Step 0: Bot budgets & bot.memory.write preflight (bot.ts)", () => {
	function makeBot(id: string, overrides: Partial<BotRecord> = {}): BotRecord {
		return {
			id,
			slug: id.replace(/[^a-z0-9_-]/g, "-"),
			name: `Bot ${id}`,
			hostNodeId: "node-1",
			hostGeneration: 1,
			soulMd: "Initial soul",
			memoryMd: "Initial memory",
			hasUndo: false,
			permissionMode: "propose-only",
			enabled: true,
			revision: 1,
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
			...overrides,
		};
	}

	it("preflights bot.memory.write combined soulMd + memoryMd reply against <= 700 KiB BEFORE mutating disk, SQLite, or syncing", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let serverSyncCalls = 0;
		const daemon = new Daemon({
			paths: home,
			nodeId: () => "node-1",
			agentOptions: { workerPath: MOCK_AGENT_WORKER },
			botOptions: {
				getServer: () => ({ url: "http://127.0.0.1:9999", credential: `pkn_${"a".repeat(43)}` }),
				fetchFn: (async () => {
					serverSyncCalls++;
					return new Response(JSON.stringify({ ok: true, bot: { revision: 2 } }), { status: 200 });
				}) as typeof fetch,
			},
		});
		cleanups.push(() => daemon.shutdown());

		await daemon.bots.applyServerSyncSnapshot({
			bots: [makeBot("bot_mem", { soulMd: "original soul", memoryMd: "original memory" })],
			automations: [],
		});
		const dir = botDirectory(home, "bot_mem");

		// Each is 200 KiB raw (<= 256 KiB per-field limit), but newlines escape 2x -> 400 KiB + 400 KiB = 800 KiB JSON > 700 KiB!
		const bigNewlines = "\n".repeat(200 * 1024);
		await expect(
			daemon.bots.writeMemory({ botId: "bot_mem", soulMd: bigNewlines, memoryMd: bigNewlines }),
		).rejects.toMatchObject({ code: "too_large" });

		// NOTHING committed to disk, memory, or server!
		expect(readFileSync(join(dir, "SOUL.md"), "utf8")).toBe("original soul");
		expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("original memory");
		expect(daemon.bots.readMemory({ botId: "bot_mem" })).toEqual({
			soulMd: "original soul",
			memoryMd: "original memory",
			hasUndo: false,
		});
		expect(serverSyncCalls).toBe(0);

		// Writing soulMd alone (200 KiB newlines = 400 KiB JSON <= 700 KiB) succeeds...
		await daemon.bots.writeMemory({ botId: "bot_mem", soulMd: bigNewlines });
		expect(serverSyncCalls).toBe(1);

		// ...then writing memoryMd alone (another 200 KiB newlines -> combined 800 KiB > 700 KiB) MUST fail BEFORE mutating MEMORY.md!
		await expect(daemon.bots.writeMemory({ botId: "bot_mem", memoryMd: bigNewlines })).rejects.toMatchObject({ code: "too_large" });
		expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("original memory");
		expect(daemon.bots.readMemory({ botId: "bot_mem" }).hasUndo).toBe(false);
		expect(serverSyncCalls).toBe(1);
	});

	it("caps bot.runs.list (50 x 16 KiB summaries) to <= 700 KiB with truncated: true", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		let runIdx = 0;
		const daemon = new Daemon({
			paths: home,
			nodeId: () => "node-1",
			agentOptions: { workerPath: MOCK_AGENT_WORKER },
			botOptions: {
				now: () => 1_700_000_000_000 + runIdx * 1000,
				runExecutor: async () => ({
					ok: true,
					summary: `R${runIdx++}_`.padEnd(16 * 1024, "S"),
				}),
			},
		});
		cleanups.push(() => daemon.shutdown());

		await daemon.bots.applyServerSyncSnapshot({
			bots: [makeBot("bot_runs")],
			automations: [],
		});

		// Produce 50 completed runs each with a full 16 KiB summary (~800 KiB total > 700 KiB)
		const runIds: string[] = [];
		for (let i = 0; i < 50; i++) {
			const { run } = daemon.bots.triggerRun({ botId: "bot_runs", triggerKind: "once", prompt: `p${i}` });
			runIds.push(run.id);
		}
		for (const id of runIds) {
			const done = await daemon.bots.awaitRun(id);
			expect(done?.status).toBe("succeeded");
		}

		const listed = daemon.bots.listRuns({ botId: "bot_runs", limit: 50 });
		expect(listed.truncated).toBe(true);
		expect(listed.runs.length).toBeGreaterThan(0);
		expect(listed.runs.length).toBeLessThan(50);
		for (const r of listed.runs) expect(isBotRunRecord(r)).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: listed }))).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);

		// Tight budget cannot be bypassed by item #0 either (compacts summary cleanly)
		const tiny = daemon.bots.listRuns({ botId: "bot_runs", limit: 50 }, 2_048);
		expect(tiny.truncated).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: tiny }))).toBeLessThanOrEqual(2_048);
		for (const r of tiny.runs) expect(isBotRunRecord(r)).toBe(true);
	});

	it("lowers bot.list and bot.needs.list ceilings to <= 700 KiB and eliminates first-item bypasses", async () => {
		const home = tempHome();
		cleanups.push(() => home.cleanup());
		ensureDirs(home);

		const daemon = new Daemon({
			paths: home,
			nodeId: () => "node-1",
			agentOptions: { workerPath: MOCK_AGENT_WORKER },
		});
		cleanups.push(() => daemon.shutdown());

		// Seed 4 bots each with 200 KiB soulMd + 200 KiB memoryMd (~1.6 MiB total)
		const bots: BotRecord[] = Array.from({ length: 4 }, (_, i) =>
			makeBot(`bot_large_${i}`, {
				soulMd: "S".repeat(200 * 1024),
				memoryMd: "M".repeat(200 * 1024),
			}),
		);
		const needs: BotNeedRecord[] = Array.from({ length: 20 }, (_, i) => ({
			id: `need_${String(i).padStart(3, "0")}`,
			botId: "bot_large_0",
			hostNodeId: "node-1",
			kind: "proposal",
			title: `Need ${i}`,
			body: "B".repeat(50 * 1024),
			status: "open",
			createdAt: 1_700_000_000_000 + i,
		}));

		await daemon.bots.applyServerSyncSnapshot({ bots, automations: [], needs });

		const listedBots = daemon.bots.list();
		expect(listedBots.truncated).toBe(true);
		expect(listedBots.bots.length).toBeGreaterThan(0);
		expect(listedBots.bots.length).toBeLessThan(4);
		for (const b of listedBots.bots) expect(isBotRecord(b)).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: listedBots }))).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);

		// Tight budget on bot.list compacts oversized fields rather than bypassing the ceiling
		const tightBots = daemon.bots.list(4 * 1024);
		expect(tightBots.bots.length).toBeGreaterThan(0);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: tightBots }))).toBeLessThanOrEqual(4 * 1024);
		for (const b of tightBots.bots) expect(isBotRecord(b)).toBe(true);

		// Uncompactably tiny budget still enforces zero first-item bypass
		const zeroFitBots = daemon.bots.list(256);
		expect(zeroFitBots.truncated).toBe(true);
		expect(zeroFitBots.bots).toHaveLength(0);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: zeroFitBots }))).toBeLessThanOrEqual(256);

		const listedNeeds = daemon.bots.listNeeds({ botId: "bot_large_0" });
		expect(listedNeeds.truncated).toBe(true);
		expect(listedNeeds.needs.length).toBeGreaterThan(0);
		expect(listedNeeds.needs.length).toBeLessThan(20);
		for (const n of listedNeeds.needs) expect(isBotNeedRecord(n)).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: listedNeeds }))).toBeLessThanOrEqual(LIMITS.maxProducerJsonBytes);

		// Tight budget on bot.needs.list compacts item #0 rather than bypassing the ceiling
		const tightNeeds = daemon.bots.listNeeds({ botId: "bot_large_0" }, 4 * 1024);
		expect(tightNeeds.truncated).toBe(true);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: tightNeeds }))).toBeLessThanOrEqual(4 * 1024);
		for (const n of tightNeeds.needs) expect(isBotNeedRecord(n)).toBe(true);

		// Uncompactably tiny budget on bot.needs.list enforces zero first-item bypass
		const zeroFitNeeds = daemon.bots.listNeeds({ botId: "bot_large_0" }, 256);
		expect(zeroFitNeeds.truncated).toBe(true);
		expect(zeroFitNeeds.needs).toHaveLength(0);
		expect(utf8Length(JSON.stringify({ type: "reply", id: "r1", result: zeroFitNeeds }))).toBeLessThanOrEqual(256);
	});
});
