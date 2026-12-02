import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeEvent } from "@pika/protocol/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeError } from "../src/errors.ts";
import { ensureDirs, paths as makePaths, type Paths } from "../src/paths.ts";
import {
	DESKTOP_LEASE_DRAIN_MS,
	type DesktopLeaseRecord,
	MAX_HUB_PONG_AGE_MS,
	type RtcHelperTransport,
	type RtcKeysReleasedEvent,
	RtcManager,
	type RtcPeer,
	TRANSIENT_RESUME_WINDOW_MS,
} from "../src/rtc.ts";
import type { Config } from "../src/store.ts";

class MockHelperTransport implements RtcHelperTransport {
	readonly pid: number;
	readonly sent: Array<Record<string, unknown>> = [];
	killedWith: NodeJS.Signals | undefined;
	autoEmitKeysReleasedOnSuspend = false;
	#msgListeners = new Set<(msg: Record<string, unknown>) => void>();
	#exitListeners = new Set<(code: number | null, signal: string | null) => void>();

	constructor(pid = 4242) {
		this.pid = pid;
	}

	send(msg: Record<string, unknown>): void {
		this.sent.push(msg);
		if (this.autoEmitKeysReleasedOnSuspend && msg.type === "session.suspend" && typeof msg.rtcId === "string") {
			this.emit({
				type: "desktop.keys_released",
				rtcId: msg.rtcId,
				reason: typeof msg.reason === "string" ? msg.reason : "suspended",
				keys: ["ShiftLeft"],
				buttons: ["left"],
			});
		}
	}

	onMessage(listener: (msg: Record<string, unknown>) => void): () => void {
		this.#msgListeners.add(listener);
		return () => {
			this.#msgListeners.delete(listener);
		};
	}

	onExit(listener: (code: number | null, signal: string | null) => void): () => void {
		this.#exitListeners.add(listener);
		return () => {
			this.#exitListeners.delete(listener);
		};
	}

	emit(msg: Record<string, unknown>): void {
		for (const listener of [...this.#msgListeners]) {
			listener(msg);
		}
	}

	emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
		for (const listener of [...this.#exitListeners]) {
			listener(code, signal);
		}
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): void {
		this.killedWith = signal;
	}
}

interface MockRtcPeer extends RtcPeer {
	closed: boolean;
	readonly events: NodeEvent[];
}

function makePeer(overrides: Partial<RtcPeer> = {}): MockRtcPeer {
	const events: NodeEvent[] = [];
	return {
		name: overrides.name ?? "peer-admin",
		closed: overrides.closed ?? false,
		channelId: overrides.channelId ?? "ch-1",
		clientFingerprint: overrides.clientFingerprint ?? "a".repeat(64),
		clientLabel: overrides.clientLabel ?? "macbook",
		role: overrides.role ?? "admin",
		events,
		send(message: NodeEvent) {
			events.push(message);
		},
	};
}

const VALID_COLON_FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0").toUpperCase()).join(":");
const VALID_HEX_FP = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, "0")).join("");
const OTHER_COLON_FP = Array.from({ length: 32 }, (_, i) => (255 - i).toString(16).padStart(2, "0").toUpperCase()).join(":");

function makeSdp(fingerprints: string[]): string {
	return [
		"v=0",
		"o=- 12345 2 IN IP4 127.0.0.1",
		"s=-",
		"t=0 0",
		...fingerprints.map((fp) => `a=fingerprint:${fp}`),
		"m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
		"c=IN IP4 0.0.0.0",
	].join("\r\n");
}

describe("RtcManager", () => {
	let home: string;
	let nodePaths: Paths;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pika-rtc-test-"));
		nodePaths = makePaths(home);
		ensureDirs(nodePaths);
	});

	afterEach(() => {
		vi.useRealTimers();
		rmSync(home, { recursive: true, force: true });
	});

	it("rejects desktop when desktop policy is default off and spawns 0 helpers while idle", () => {
		let spawnCount = 0;
		const config: Config = { version: 1 };
		const manager = new RtcManager({
			paths: nodePaths,
			config: () => config,
			lastHubPongAt: () => Date.now(),
			spawnHelper: () => {
				spawnCount++;
				return new MockHelperTransport(5000 + spawnCount);
			},
		});

		expect(spawnCount).toBe(0);
		expect(manager.stats()).toEqual({ activeCount: 0, p2pBytes: 0, turnBytes: 0 });

		const admin = makePeer({ role: "admin" });
		expect(() => manager.open(admin, { targets: [{ kind: "desktop" }] })).toThrow(NodeError);
		try {
			manager.open(admin, { targets: [{ kind: "desktop" }] });
		} catch (error) {
			expect((error as NodeError).code).toBe("forbidden");
		}
		expect(spawnCount).toBe(0);
		expect(manager.stats().helperPid).toBeUndefined();

		// Opening a terminal target spawns helper on demand, then closing tears it down
		const opened = manager.open(admin, { targets: [{ kind: "terminal", id: "t1" }] });
		expect(spawnCount).toBe(1);
		expect(manager.stats().helperPid).toBe(5001);
		expect(manager.stats().activeCount).toBe(1);

		manager.close(admin, opened.rtcId);
		expect(manager.stats().activeCount).toBe(0);
		expect(manager.stats().helperPid).toBeUndefined();

		manager.dispose();
	});

	it("forbids member role from interactive desktop control and forbids interactive when desktop=view", async () => {
		const helper = new MockHelperTransport();
		let desktopPolicy: Config["desktop"] = "control";
		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: desktopPolicy }),
			lastHubPongAt: () => Date.now(),
			spawnHelper: () => helper,
		});

		const member = makePeer({ name: "member", channelId: "ch-m", clientFingerprint: "b".repeat(64), role: "member" });
		const admin = makePeer({ name: "admin", channelId: "ch-a", clientFingerprint: "a".repeat(64), role: "admin" });

		// Member cannot open desktop in interactive mode
		expect(() => manager.open(member, { targets: [{ kind: "desktop" }], desktopMode: "interactive" })).toThrowError(NodeError);
		try {
			manager.open(member, { targets: [{ kind: "desktop" }], desktopMode: "interactive" });
		} catch (error) {
			expect((error as NodeError).code).toBe("forbidden");
		}

		// Member can open desktop in view_only mode, but rtc.control(interactive) returns forbidden
		const memberSession = manager.open(member, { targets: [{ kind: "desktop" }] });
		await expect(manager.control(member, { rtcId: memberSession.rtcId, mode: "interactive" })).rejects.toMatchObject({ code: "forbidden" });
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(false);

		// When desktop="view", even admin gets forbidden on interactive control
		desktopPolicy = "view";
		const adminSession = manager.open(admin, { targets: [{ kind: "desktop" }] });
		await expect(manager.control(admin, { rtcId: adminSession.rtcId, mode: "interactive" })).rejects.toMatchObject({ code: "forbidden" });

		manager.dispose();
	});

	it("strictly enforces single-fingerprint sha-256 DTLS SDP verification on inbound and outbound SDPs", () => {
		const helpers: MockHelperTransport[] = [];
		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1 }),
			lastHubPongAt: () => Date.now(),
			spawnHelper: () => {
				const h = new MockHelperTransport(6000 + helpers.length);
				helpers.push(h);
				return h;
			},
		});
		const peer = makePeer();

		const badCases: Array<{ name: string; sdp: string; dtlsSha256: string }> = [
			{ name: "missing fingerprint", sdp: makeSdp([]), dtlsSha256: VALID_COLON_FP },
			{ name: "sha-1 algorithm", sdp: makeSdp([`sha-1 ${VALID_COLON_FP}`]), dtlsSha256: VALID_COLON_FP },
			{ name: "mismatched fingerprint", sdp: makeSdp([`sha-256 ${OTHER_COLON_FP}`]), dtlsSha256: VALID_COLON_FP },
			{
				name: "multi-section mismatch",
				sdp: makeSdp([`sha-256 ${VALID_COLON_FP}`, `sha-256 ${OTHER_COLON_FP}`]),
				dtlsSha256: VALID_COLON_FP,
			},
		];

		for (const testCase of badCases) {
			const opened = manager.open(peer, { targets: [{ kind: "terminal" }] });
			expect(
				() => manager.handleOffer(peer, { rtcId: opened.rtcId, sdp: testCase.sdp, dtlsSha256: testCase.dtlsSha256 }),
				testCase.name,
			).toThrowError(NodeError);
			// Session must be immediately aborted/closed
			expect(manager.stats().activeCount).toBe(0);
			const lastHelper = helpers.at(-1)!;
			expect(lastHelper.sent.some((m) => m.type === "session.close" && m.reason === "dtls_fingerprint_mismatch")).toBe(true);
			expect(lastHelper.sent.some((m) => m.type === "rtc.offer")).toBe(false);
		}

		// Valid inbound SDP (with 64-hex dtlsSha256 matching two identical sha-256 sections) succeeds
		const opened = manager.open(peer, { targets: [{ kind: "terminal" }] });
		const helper = helpers.at(-1)!;
		const goodSdp = makeSdp([`sha-256 ${VALID_COLON_FP}`, `sha-256 ${VALID_COLON_FP}`]);
		manager.handleOffer(peer, { rtcId: opened.rtcId, sdp: goodSdp, dtlsSha256: VALID_HEX_FP });
		expect(helper.sent.some((m) => m.type === "rtc.offer" && m.rtcId === opened.rtcId)).toBe(true);

		// Outbound answer with bad fingerprint from helper is blocked and aborts the session
		helper.emit({ type: "session.opened", rtcId: opened.rtcId, dtlsSha256: VALID_COLON_FP, desktopStatus: "off" });
		helper.emit({
			type: "rtc.answer",
			rtcId: opened.rtcId,
			sdp: makeSdp([`sha-256 ${OTHER_COLON_FP}`]),
			dtlsSha256: OTHER_COLON_FP,
		});
		expect(peer.events.some((e) => e.type === "rtc.answer")).toBe(false);
		expect(manager.stats().activeCount).toBe(0);

		manager.dispose();
	});

	it("enforces 0 s revocation fence on clients.remove, 4401 hub revocation, and Plane 1 disconnect with keys_released", async () => {
		const helper = new MockHelperTransport();
		helper.autoEmitKeysReleasedOnSuspend = true;
		const keysReleased: RtcKeysReleasedEvent[] = [];
		const leaseUpdates: Array<DesktopLeaseRecord | undefined> = [];

		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => Date.now(),
			onDesktopLeaseChanged: (lease) => leaseUpdates.push(lease),
			onKeysReleased: (ev) => keysReleased.push(ev),
			spawnHelper: () => helper,
		});

		const admin = makePeer({ name: "admin", channelId: "ch-1", clientFingerprint: "a".repeat(64), role: "admin" });
		const opened = manager.open(admin, { targets: [{ kind: "desktop" }, { kind: "terminal" }] });
		await manager.control(admin, { rtcId: opened.rtcId, mode: "interactive" });
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(true);

		// Trigger clients.remove -> 0 s suspend + close + lease release + keys_released
		manager.onClientRemoved("a".repeat(64));
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(false);
		expect(manager.getActiveDesktopLease()).toBeUndefined();
		expect(manager.stats().activeCount).toBe(0);
		expect(helper.sent.some((m) => m.type === "session.suspend" && m.reason === "revoked")).toBe(true);
		expect(helper.sent.some((m) => m.type === "session.close" && m.reason === "revoked")).toBe(true);
		expect(keysReleased).toHaveLength(1);
		expect(keysReleased[0]).toMatchObject({ rtcId: opened.rtcId, reason: "revoked", keys: ["ShiftLeft"], buttons: ["left"] });
		expect(admin.events.some((e) => e.type === "rtc.state" && e.state === "closed" && e.reason === "revoked")).toBe(true);
		// Revoked session permanently blocks resume even by the same fingerprint
		const reconnectAdmin = makePeer({ channelId: "ch-2", clientFingerprint: "a".repeat(64), role: "admin" });
		expect(manager.onPlane1Reconnect(reconnectAdmin)).toEqual([]);

		// Trigger 4401 hub revocation -> immediately kills all active sessions
		const helper2 = new MockHelperTransport(7002);
		helper2.autoEmitKeysReleasedOnSuspend = true;
		const manager2 = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => Date.now(),
			onKeysReleased: (ev) => keysReleased.push(ev),
			spawnHelper: () => helper2,
		});
		const s2 = manager2.open(admin, { targets: [{ kind: "desktop" }] });
		await manager2.control(admin, { rtcId: s2.rtcId, mode: "interactive" });
		manager2.onHubRevoked();
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(false);
		expect(manager2.stats().activeCount).toBe(0);
		expect(helper2.sent.some((m) => m.type === "session.suspend" && m.reason === "revoked")).toBe(true);
		expect(keysReleased).toHaveLength(2);

		manager.dispose();
		manager2.dispose();
	});

	it("handles transient Plane 1 disconnect: suspends at 0 s, resumes <= 30 s only for same fingerprint, closes > 30 s", async () => {
		vi.useFakeTimers();
		const helper = new MockHelperTransport();
		helper.autoEmitKeysReleasedOnSuspend = true;
		const termChunks: Buffer[] = [];
		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => Date.now(),
			onTerminalDataChannel: (_peer, _rtcId, data) => termChunks.push(data),
			spawnHelper: () => helper,
		});

		const peer1 = makePeer({ channelId: "ch-1", clientFingerprint: "a".repeat(64), role: "admin" });
		const opened = manager.open(peer1, { targets: [{ kind: "desktop" }, { kind: "terminal" }, { kind: "browser" }] });
		helper.emit({ type: "channel.open", rtcId: opened.rtcId, channel: "pika-term/1" });
		helper.emit({ type: "channel.open", rtcId: opened.rtcId, channel: "pika-browser/1" });
		await manager.control(peer1, { rtcId: opened.rtcId, mode: "interactive" });

		// Plane 1 disconnects -> immediate 0 s suspension, lease released, data channels halted
		manager.onPlane1Disconnect("ch-1");
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(false);
		expect(helper.sent.some((m) => m.type === "session.suspend" && m.reason === "plane1_disconnect")).toBe(true);
		expect(manager.sendChannelData(opened.rtcId, "pika-term/1", "ls\n")).toBe(false);
		expect(
			manager.sendBrowserFrameToPeer(peer1, {
				type: "browser.frame",
				agentId: "ag-1",
				frameSeq: 1,
				mimeType: "image/jpeg",
				data: "AAAA",
				width: 100,
				height: 100,
				timestamp: Date.now(),
			}),
		).toBe(false);
		// Inbound channel.data from helper while suspended is dropped
		helper.emit({
			type: "channel.data",
			rtcId: opened.rtcId,
			channel: "pika-term/1",
			dataBase64: Buffer.from("dropped").toString("base64"),
			binary: false,
		});
		expect(termChunks).toHaveLength(0);

		// Different fingerprint CANNOT resume
		const intruder = makePeer({ channelId: "ch-evil", clientFingerprint: "c".repeat(64), role: "admin" });
		expect(manager.onPlane1Reconnect(intruder)).toEqual([]);

		// Same fingerprint reconnects within 30 s -> resumes and rebinds channelId
		vi.advanceTimersByTime(10_000);
		const peer1Reconnected = makePeer({ channelId: "ch-2", clientFingerprint: "a".repeat(64), role: "admin" });
		expect(manager.onPlane1Reconnect(peer1Reconnected)).toEqual([opened.rtcId]);
		expect(helper.sent.some((m) => m.type === "session.resume" && m.rtcId === opened.rtcId)).toBe(true);

		// Data channels work again on rebound channel
		expect(manager.sendChannelData(opened.rtcId, "pika-term/1", "echo ok\n")).toBe(true);
		expect(
			manager.sendBrowserFrameToPeer(peer1Reconnected, {
				type: "browser.frame",
				agentId: "ag-1",
				frameSeq: 2,
				mimeType: "image/jpeg",
				data: "AAAA",
				width: 100,
				height: 100,
				timestamp: Date.now(),
			}),
		).toBe(true);
		helper.emit({
			type: "channel.data",
			rtcId: opened.rtcId,
			channel: "pika-term/1",
			dataBase64: Buffer.from("live").toString("base64"),
			binary: false,
		});
		expect(termChunks.map((b) => b.toString("utf8"))).toEqual(["live"]);

		// Second disconnect exceeding 30 s grace window closes permanently
		manager.onPlane1Disconnect("ch-2");
		vi.advanceTimersByTime(TRANSIENT_RESUME_WINDOW_MS + 1);
		expect(manager.stats().activeCount).toBe(0);
		expect(manager.onPlane1Reconnect(makePeer({ channelId: "ch-3", clientFingerprint: "a".repeat(64) }))).toEqual([]);

		manager.dispose();
	});

	it("rejects open and suspends active sessions when lastHubPongAt exceeds 60 s", async () => {
		vi.useFakeTimers();
		let lastPong = Date.now();
		const helper = new MockHelperTransport();
		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => lastPong,
			spawnHelper: () => helper,
		});

		const admin = makePeer({ role: "admin" });
		const opened = manager.open(admin, { targets: [{ kind: "desktop" }] });
		await manager.control(admin, { rtcId: opened.rtcId, mode: "interactive" });
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(true);

		// Advance past 60 s without hub pong
		vi.advanceTimersByTime(MAX_HUB_PONG_AGE_MS + 1_000);
		expect(() => manager.open(admin, { targets: [{ kind: "terminal" }] })).toThrowError(NodeError);

		const suspended = manager.checkHubPongStaleness();
		expect(suspended).toBe(1);
		expect(existsSync(join(nodePaths.leasesDir, "desktop.json"))).toBe(false);
		expect(helper.sent.some((m) => m.type === "session.suspend" && m.reason === "auth_stale")).toBe(true);
		expect(admin.events.some((e) => e.type === "rtc.state" && e.state === "suspended" && e.reason === "auth_stale")).toBe(true);

		lastPong = Date.now();
		manager.dispose();
	});

	it("enforces Human Input Lease desktop.json drain-then-fence, blocks agent-desktop screenshot & headed:false set-value, and tracks rtc_p2p/turn bytes", async () => {
		const helper = new MockHelperTransport();
		let resolveDrain!: () => void;
		let drainTimeoutSeen: number | undefined;
		const leaseUpdates: Array<DesktopLeaseRecord | undefined> = [];

		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => Date.now(),
			onDesktopLeaseChanged: (lease) => leaseUpdates.push(lease),
			drainAgentDesktopCalls: async (timeoutMs) => {
				drainTimeoutSeen = timeoutMs;
				await new Promise<void>((resolve) => {
					resolveDrain = resolve;
				});
			},
			spawnHelper: () => helper,
		});

		const admin = makePeer({ role: "admin" });
		const opened = manager.open(admin, { targets: [{ kind: "desktop" }] });

		// Start interactive desktop takeover -> desktop.json written atomically BEFORE drain completes
		const controlPromise = manager.control(admin, { rtcId: opened.rtcId, mode: "interactive" });
		expect(drainTimeoutSeen).toBe(DESKTOP_LEASE_DRAIN_MS);

		const leaseFile = join(nodePaths.leasesDir, "desktop.json");
		expect(existsSync(leaseFile)).toBe(true);
		expect(statSync(leaseFile).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(leaseFile, "utf8"))).toMatchObject({
			active: true,
			holderFingerprint: admin.clientFingerprint,
			holderLabel: admin.clientLabel,
		});
		expect(leaseUpdates[0]?.active).toBe(true);
		// Helper must NOT receive desktop.control interactive until drain finishes
		expect(helper.sent.some((m) => m.type === "desktop.control")).toBe(false);

		// Cross-module verification: real agent-desktop blocks screenshot AND headed:false set-value
		const agentDesktopUrl = new URL("../../agent-modules/agent-desktop/index.ts", import.meta.url).href;
		const agentDesktopMod = (await import(agentDesktopUrl)) as {
			isHumanDesktopLeaseActive: (options?: { nodeHome?: string; nowMs?: number }) => Promise<boolean>;
			HUMAN_TAKEOVER_PAUSED_MESSAGE: string;
			default: (pi: unknown) => void;
		};
		expect(await agentDesktopMod.isHumanDesktopLeaseActive({ nodeHome: home, nowMs: Date.now() })).toBe(true);

		let registeredTool:
			| {
					execute: (
						id: string,
						params: { argv: string[]; headed?: boolean },
						signal: AbortSignal | undefined,
						onUpdate: unknown,
						ctx: { cwd: string; sessionManager: { getSessionId: () => string } },
					) => Promise<{ content: Array<{ text?: string }>; details: { status: string } }>;
			  }
			| undefined;
		agentDesktopMod.default({
			events: { emit: () => {}, on: () => {} },
			on: () => {},
			registerCommand: () => {},
			registerTool: (tool: typeof registeredTool) => {
				registeredTool = tool;
			},
		});

		const prevNodeHome = process.env.PIKA_NODE_HOME;
		process.env.PIKA_NODE_HOME = home;
		try {
			for (const call of [
				{ argv: ["screenshot"], headed: false },
				{ argv: ["set-value", "@s1:e3", "secret-2fa"], headed: false },
			]) {
				const res = await registeredTool!.execute("tc-d", call, undefined, undefined, {
					cwd: home,
					sessionManager: { getSessionId: () => "sess-desk" },
				});
				expect(res.details.status).toBe("paused");
				expect(res.content[0]?.text).toBe(agentDesktopMod.HUMAN_TAKEOVER_PAUSED_MESSAGE);
			}
		} finally {
			if (prevNodeHome === undefined) delete process.env.PIKA_NODE_HOME;
			else process.env.PIKA_NODE_HOME = prevNodeHome;
		}

		// Finish drain -> interactive control enabled & clipboard allowed
		resolveDrain();
		const res = await controlPromise;
		expect(res.mode).toBe("interactive");
		expect(
			helper.sent.some(
				(m) => m.type === "desktop.control" && m.rtcId === opened.rtcId && m.mode === "interactive" && m.leaseActive === true,
			),
		).toBe(true);

		manager.clipboard(admin, { rtcId: opened.rtcId, text: "paste-me" });
		const clipFrame = helper.sent.find((m) => m.type === "channel.send" && m.channel === "desktop-input/1");
		expect(clipFrame).toBeDefined();
		expect(JSON.parse(Buffer.from(clipFrame!.dataBase64 as string, "base64").toString("utf8"))).toEqual({
			type: "clipboard",
			text: "paste-me",
		});

		// Track rtc_p2p_bytes and rtc_turn_bytes via helper rtc.state & session.closed
		helper.emit({
			type: "rtc.state",
			rtcId: opened.rtcId,
			state: "connected",
			candidateType: "tailscale",
			rtc_p2p_bytes: 123_456,
			rtc_turn_bytes: 4_096,
		});
		expect(manager.stats()).toEqual({
			activeCount: 1,
			candidateType: "tailscale",
			p2pBytes: 123_456,
			turnBytes: 4_096,
			helperPid: 4242,
		});

		// Release back to view_only -> desktop.json removed
		await manager.control(admin, { rtcId: opened.rtcId, mode: "view_only" });
		expect(existsSync(leaseFile)).toBe(false);
		expect(await agentDesktopMod.isHumanDesktopLeaseActive({ nodeHome: home, nowMs: Date.now() })).toBe(false);
		expect(
			helper.sent.some(
				(m) => m.type === "desktop.control" && m.rtcId === opened.rtcId && m.mode === "view_only" && m.leaseActive === false,
			),
		).toBe(true);

		// Session closed banks final bytes in stats()
		helper.emit({
			type: "session.closed",
			rtcId: opened.rtcId,
			reason: "idle",
			rtc_p2p_bytes: 200_000,
			rtc_turn_bytes: 8_192,
		});
		expect(manager.stats()).toEqual({
			activeCount: 0,
			candidateType: "tailscale",
			p2pBytes: 200_000,
			turnBytes: 8_192,
		});

		manager.dispose();
	});

	it("receives async desktop.keys_released during helper teardown until helper exits", async () => {
		// Async helper that emits desktop.keys_released on a subsequent tick after shutdown (like real stdio)
		const sent: Record<string, unknown>[] = [];
		const msgListeners = new Set<(msg: Record<string, unknown>) => void>();
		const exitListeners = new Set<(code: number | null, signal: string | null) => void>();
		const asyncHelper: RtcHelperTransport = {
			pid: 5151,
			send(msg) {
				sent.push(msg);
			},
			onMessage(listener) {
				msgListeners.add(listener);
				return () => msgListeners.delete(listener);
			},
			onExit(listener) {
				exitListeners.add(listener);
				return () => exitListeners.delete(listener);
			},
			kill() {},
		};

		const keysReleased: Array<{ rtcId: string; reason: string; keys: string[]; buttons: string[] }> = [];
		const manager = new RtcManager({
			paths: nodePaths,
			config: () => ({ version: 1, desktop: "control" }),
			lastHubPongAt: () => Date.now(),
			spawnHelper: () => asyncHelper,
			onKeysReleased: (ev) => keysReleased.push(ev),
		});

		const admin = makePeer({ name: "admin-1", channelId: "ch-async-1", clientFingerprint: "f".repeat(64), role: "admin" });
		const opened = await manager.open(admin, { targets: [{ kind: "desktop" }] });
		await manager.control(admin, { rtcId: opened.rtcId, mode: "interactive" });

		// Revoke fingerprint -> hits 0 active sessions and sends shutdown to helper
		manager.onClientRemoved(admin.clientFingerprint);
		expect(sent.some((m) => m.type === "shutdown")).toBe(true);
		expect(keysReleased).toHaveLength(0);

		// Helper asynchronously flushes desktop.keys_released over stdout BEFORE exiting
		for (const listener of [...msgListeners]) {
			listener({
				type: "desktop.keys_released",
				rtcId: opened.rtcId,
				reason: "revoked",
				keys: ["Shift"],
				buttons: ["left"],
			});
		}
		expect(keysReleased).toEqual([{ rtcId: opened.rtcId, reason: "revoked", keys: ["Shift"], buttons: ["left"] }]);

		// Once helper exits, teardown listener is unsubscribed cleanly
		for (const listener of [...exitListeners]) {
			listener(0, null);
		}
		expect(msgListeners.size).toBe(0);
		expect(exitListeners.size).toBe(0);

		manager.dispose();
	});
});
