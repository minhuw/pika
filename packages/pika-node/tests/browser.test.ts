import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS, type NodeEvent } from "@pika/protocol/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	BROWSER_ACK_TIMEOUT_MS,
	BROWSER_LEASE_DRAIN_MS,
	BROWSER_LEASE_TTL_MS,
	type BrowserCdpClient,
	type BrowserLeaseRecord,
	BrowserManager,
	type BrowserPeer,
} from "../src/browser.ts";
import type { NodeError } from "../src/errors.ts";
import { ensureDirs, paths as makePaths, type Paths } from "../src/paths.ts";

class MockCdpClient implements BrowserCdpClient {
	readonly calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
	closed = false;
	#listeners = new Set<(method: string, params: Record<string, unknown>) => void>();
	navigationHistory: { currentIndex: number; entries: Array<{ id: number; url: string }> } = {
		currentIndex: 1,
		entries: [
			{ id: 10, url: "https://example.com/first" },
			{ id: 11, url: "https://example.com/second" },
			{ id: 12, url: "https://example.com/third" },
		],
	};

	async send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
		this.calls.push({ method, ...(params !== undefined ? { params } : {}) });
		if (method === "Page.getNavigationHistory") {
			return { ...this.navigationHistory };
		}
		return {};
	}

	onEvent(listener: (method: string, params: Record<string, unknown>) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	emit(method: string, params: Record<string, unknown>): void {
		for (const listener of [...this.#listeners]) {
			listener(method, params);
		}
	}

	close(): void {
		this.closed = true;
	}
}

interface MockPeer extends BrowserPeer {
	closed: boolean;
	readonly events: NodeEvent[];
}

function makePeer(overrides: Partial<BrowserPeer> = {}): MockPeer {
	const events: NodeEvent[] = [];
	return {
		name: overrides.name ?? "peer-1",
		closed: overrides.closed ?? false,
		channelId: overrides.channelId ?? "ch-1",
		clientFingerprint: overrides.clientFingerprint ?? "a".repeat(64),
		clientLabel: overrides.clientLabel ?? "laptop",
		role: overrides.role ?? "admin",
		events,
		send(message: NodeEvent) {
			events.push(message);
		},
	};
}

function makeJpegBase64(byteLength: number): string {
	return Buffer.alloc(byteLength, 0x42).toString("base64");
}

describe("BrowserManager", () => {
	let home: string;
	let nodePaths: Paths;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "pika-browser-test-"));
		nodePaths = makePaths(home);
		ensureDirs(nodePaths);
	});

	afterEach(() => {
		vi.useRealTimers();
		rmSync(home, { recursive: true, force: true });
	});

	it("rejects unowned/unknown agentId with not_found", async () => {
		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: () => undefined,
		});
		const peer = makePeer();

		await expect(manager.attach(peer, { agentId: "unknown-agent" })).rejects.toMatchObject({
			code: "not_found",
		} satisfies Partial<NodeError>);
		manager.dispose();
	});

	it("rejects non-loopback CDP URLs with permission_denied and allows loopback URLs", async () => {
		const badUrls = [
			"ws://192.168.1.50:9222/devtools/page/1",
			"ws://example.com:9222/devtools/page/1",
			"ws://0.0.0.0:9222/devtools/page/1",
			"ws://user:pass@127.0.0.1:9222/devtools/page/1",
			"ftp://127.0.0.1:9222/devtools/page/1",
		];

		for (const badUrl of badUrls) {
			let connectCalled = false;
			const manager = new BrowserManager({
				paths: nodePaths,
				resolveAgent: (agentId) => ({ agentId, sessionId: "sess-1", cdpUrl: badUrl }),
				connectCdp: async () => {
					connectCalled = true;
					return new MockCdpClient();
				},
			});
			await expect(manager.attach(makePeer(), { agentId: "ag-1" })).rejects.toMatchObject({
				code: "permission_denied",
			});
			expect(connectCalled).toBe(false);
			manager.dispose();
		}

		for (const goodUrl of [
			"ws://127.0.0.1:9222/devtools/page/1",
			"ws://localhost:9222/devtools/page/2",
			"ws://[::1]:9222/devtools/page/3",
		]) {
			const cdp = new MockCdpClient();
			const manager = new BrowserManager({
				paths: nodePaths,
				resolveAgent: (agentId) => ({ agentId, sessionId: "sess-ok", cdpUrl: goodUrl }),
				connectCdp: async () => cdp,
			});
			const result = await manager.attach(makePeer(), { agentId: "ag-ok" });
			expect(result.attached).toBe(true);
			expect(result.mode).toBe("view_only");
			expect(cdp.calls[0]).toEqual({
				method: "Page.startScreencast",
				params: { format: "jpeg", quality: 75, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 },
			});
			manager.dispose();
		}
	});

	it("steps JPEG quality down and never sends frames larger than 256 KiB", async () => {
		vi.useFakeTimers();
		const cdp = new MockCdpClient();
		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: (agentId) => ({ agentId, sessionId: "sess-q", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
			connectCdp: async () => cdp,
		});
		const peer = makePeer();
		await manager.attach(peer, { agentId: "ag-1", quality: 75 });

		// Emit an oversized frame (300 KiB > 256 KiB limit)
		cdp.emit("Page.screencastFrame", {
			sessionId: 1,
			data: makeJpegBase64(LIMITS.maxBrowserFrameBytes + 40_960),
			metadata: { deviceWidth: 1280, deviceHeight: 800 },
		});
		await Promise.resolve();

		// Oversized frame must NEVER be delivered to the viewer
		const deliveredAfterOversize = peer.events.filter((e) => e.type === "browser.frame");
		expect(deliveredAfterOversize).toHaveLength(0);

		// CDP ack must still have been called and Page.startScreencast re-issued with lower quality
		expect(cdp.calls.some((c) => c.method === "Page.screencastFrameAck" && c.params?.sessionId === 1)).toBe(true);
		const startCalls = cdp.calls.filter((c) => c.method === "Page.startScreencast");
		expect(startCalls.length).toBe(2);
		expect(startCalls[1]!.params?.quality as number).toBeLessThan(75);

		// Subsequent frame <= 256 KiB is delivered normally
		cdp.emit("Page.screencastFrame", {
			sessionId: 2,
			data: makeJpegBase64(32 * 1024),
			metadata: { deviceWidth: 1280, deviceHeight: 800 },
		});
		const frames = peer.events.filter((e) => e.type === "browser.frame");
		expect(frames).toHaveLength(1);
		expect(frames[0]!.frameSeq).toBe(1);

		manager.dispose();
	});

	it("enforces <= 12 fps pacing over Plane 1", async () => {
		vi.useFakeTimers();
		const cdp = new MockCdpClient();
		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: (agentId) => ({ agentId, sessionId: "sess-fps", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
			connectCdp: async () => cdp,
		});
		const peer = makePeer();
		await manager.attach(peer, { agentId: "ag-1" });

		const small = makeJpegBase64(1024);
		// Send 4 frames inside 20 ms -> only the first is delivered, the rest are paced/dropped & acked
		cdp.emit("Page.screencastFrame", { sessionId: 1, data: small });
		vi.advanceTimersByTime(10);
		cdp.emit("Page.screencastFrame", { sessionId: 2, data: small });
		vi.advanceTimersByTime(10);
		cdp.emit("Page.screencastFrame", { sessionId: 3, data: small });

		expect(peer.events.filter((e) => e.type === "browser.frame")).toHaveLength(1);
		expect(cdp.calls.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params?.sessionId)).toEqual([2, 3]);

		// Advance past 1/12 s interval (84 ms total since frame 1) -> next frame delivers
		vi.advanceTimersByTime(80);
		cdp.emit("Page.screencastFrame", { sessionId: 4, data: small });
		expect(peer.events.filter((e) => e.type === "browser.frame")).toHaveLength(2);

		manager.dispose();
	});

	it("isolates 2 viewers when viewer 2 freezes and triggers 1,500 ms non-blocking ack timeout", async () => {
		vi.useFakeTimers();
		const cdp = new MockCdpClient();
		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: (agentId) => ({ agentId, sessionId: "sess-2v", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
			connectCdp: async () => cdp,
		});

		const viewer1 = makePeer({ name: "viewer-1", channelId: "ch-1", clientFingerprint: "1".repeat(64) });
		const viewer2 = makePeer({ name: "viewer-2", channelId: "ch-2", clientFingerprint: "2".repeat(64) });

		await manager.attach(viewer1, { agentId: "ag-1" });
		await manager.attach(viewer2, { agentId: "ag-1" });
		// Only one Page.startScreencast call on first viewer
		expect(cdp.calls.filter((c) => c.method === "Page.startScreencast")).toHaveLength(1);

		const frameData = makeJpegBase64(2048);

		// Frames 1..5: viewer 1 acks every frame; viewer 2 is completely frozen (never acks)
		for (let seq = 1; seq <= 5; seq++) {
			cdp.emit("Page.screencastFrame", { sessionId: seq, data: frameData });
			manager.ack(viewer1, "ag-1", seq);
			vi.advanceTimersByTime(100);
		}

		const v1Frames = viewer1.events.filter((e) => e.type === "browser.frame");
		const v2Frames = viewer2.events.filter((e) => e.type === "browser.frame");
		expect(v1Frames.map((f) => f.frameSeq)).toEqual([1, 2, 3, 4, 5]);
		// Viewer 2 got only its 2-frame credit window, then was skipped without stalling viewer 1
		expect(v2Frames.map((f) => f.frameSeq)).toEqual([1, 2]);
		// Every frame 1..5 was acked immediately to CDP as soon as viewer 1 acked
		expect(cdp.calls.filter((c) => c.method === "Page.screencastFrameAck").map((c) => c.params?.sessionId)).toEqual([1, 2, 3, 4, 5]);

		// Now frame 6 arrives and NEITHER viewer acks -> after 1,500 ms non-blocking ack fires automatically
		cdp.emit("Page.screencastFrame", { sessionId: 6, data: frameData });
		expect(cdp.calls.some((c) => c.method === "Page.screencastFrameAck" && c.params?.sessionId === 6)).toBe(false);
		vi.advanceTimersByTime(BROWSER_ACK_TIMEOUT_MS);
		expect(cdp.calls.some((c) => c.method === "Page.screencastFrameAck" && c.params?.sessionId === 6)).toBe(true);

		// Detach viewer 1 -> CDP stays open because viewer 2 is still attached
		manager.detach(viewer1, "ag-1");
		expect(cdp.calls.some((c) => c.method === "Page.stopScreencast")).toBe(false);
		expect(cdp.closed).toBe(false);

		// Detach viewer 2 (last viewer) -> Page.stopScreencast + cdp.close() called
		manager.detach(viewer2, "ag-1");
		expect(cdp.calls.some((c) => c.method === "Page.stopScreencast")).toBe(true);
		expect(cdp.closed).toBe(true);

		manager.dispose();
	});

	it("delivers frames opportunistically over WebRTC when available", async () => {
		const cdp = new MockCdpClient();
		const rtcFrames: Array<{ peerName: string; frameSeq: number }> = [];
		let rtcEnabled = true;

		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: (agentId) => ({ agentId, sessionId: "sess-rtc", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
			connectCdp: async () => cdp,
			sendRtcBrowserFrame: (peer, frame) => {
				if (!rtcEnabled) return false;
				rtcFrames.push({ peerName: peer.name, frameSeq: frame.frameSeq });
				return true;
			},
		});

		const peer = makePeer({ name: "rtc-peer" });
		await manager.attach(peer, { agentId: "ag-1" });

		cdp.emit("Page.screencastFrame", { sessionId: 1, data: makeJpegBase64(1024) });
		expect(rtcFrames).toEqual([{ peerName: "rtc-peer", frameSeq: 1 }]);
		expect(peer.events.filter((e) => e.type === "browser.frame")).toHaveLength(0);

		rtcEnabled = false;
		manager.dispose();
	});

	it("enforces Human Browser Lease drain-then-fence, blocks agent-browser observation & mutation, and cleans up on view_only", async () => {
		vi.useFakeTimers();
		const cdp = new MockCdpClient();
		const leaseNotifications: Array<{ sessionId: string; lease: BrowserLeaseRecord | undefined }> = [];
		let resolveDrain!: () => void;
		let drainCalledWith: { sessionId: string; timeoutMs: number } | undefined;

		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: (agentId) => ({ agentId, sessionId: "sess-takeover", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
			connectCdp: async () => cdp,
			onLeaseChanged: (sessionId, lease) => {
				leaseNotifications.push({ sessionId, lease });
			},
			drainAgentBrowserCalls: async (sessionId, timeoutMs) => {
				drainCalledWith = { sessionId, timeoutMs };
				await new Promise<void>((resolve) => {
					resolveDrain = resolve;
				});
			},
		});

		const peer1 = makePeer({ name: "owner", channelId: "ch-1", clientFingerprint: "a".repeat(64), clientLabel: "macbook" });
		const peer2 = makePeer({ name: "other", channelId: "ch-2", clientFingerprint: "b".repeat(64), clientLabel: "ipad" });
		await manager.attach(peer1, { agentId: "ag-1" });
		await manager.attach(peer2, { agentId: "ag-1" });

		// Before taking control, input is rejected
		await expect(manager.input(peer1, "ag-1", { kind: "mouse", action: "click", x: 10, y: 20 })).rejects.toMatchObject({
			code: "permission_denied",
		});

		// Start interactive takeover -> fence written & notified immediately while draining
		const controlPromise = manager.control(peer1, { agentId: "ag-1", mode: "interactive" });
		expect(drainCalledWith).toEqual({ sessionId: "sess-takeover", timeoutMs: BROWSER_LEASE_DRAIN_MS });

		const leaseFile = join(nodePaths.leasesDir, "browser-sess-takeover.json");
		expect(existsSync(leaseFile)).toBe(true);
		expect(statSync(leaseFile).mode & 0o777).toBe(0o600);
		const parsedLease = JSON.parse(readFileSync(leaseFile, "utf8")) as BrowserLeaseRecord;
		expect(parsedLease).toMatchObject({
			active: true,
			sessionId: "sess-takeover",
			browserSession: "pi-sess-takeover",
			holderFingerprint: "a".repeat(64),
			holderLabel: "macbook",
		});
		expect(leaseNotifications[0]?.lease?.active).toBe(true);

		// While drain is still in-flight, human input is NOT yet enabled
		await expect(manager.input(peer1, "ag-1", { kind: "mouse", action: "click", x: 10, y: 20 })).rejects.toMatchObject({
			code: "permission_denied",
		});

		// Cross-module check: real agent-browser module sees active lease and blocks screenshot/snapshot/click
		const agentBrowserUrl = new URL("../../agent-modules/agent-browser/index.ts", import.meta.url).href;
		const agentBrowserMod = (await import(agentBrowserUrl)) as {
			isHumanBrowserLeaseActive: (sessionIds: readonly string[], options?: { nodeHome?: string; nowMs?: number }) => Promise<boolean>;
			HUMAN_TAKEOVER_PAUSED_MESSAGE: string;
			default: (pi: unknown) => void;
		};

		expect(
			await agentBrowserMod.isHumanBrowserLeaseActive(["sess-takeover", "pi-sess-takeover"], {
				nodeHome: home,
				nowMs: Date.now(),
			}),
		).toBe(true);

		// Register tool on a minimal stub ExtensionAPI and verify screenshot, snapshot, and click are ALL paused
		let registeredTool:
			| {
					execute: (
						id: string,
						params: { argv: string[] },
						signal: AbortSignal | undefined,
						onUpdate: unknown,
						ctx: { cwd: string; sessionManager: { getSessionId: () => string } },
					) => Promise<{ content: Array<{ text?: string }>; details: { status: string } }>;
			  }
			| undefined;
		agentBrowserMod.default({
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
			for (const argv of [["screenshot"], ["snapshot", "-i"], ["click", "@e1"]]) {
				const res = await registeredTool!.execute("tc-1", { argv }, undefined, undefined, {
					cwd: home,
					sessionManager: { getSessionId: () => "sess-takeover" },
				});
				expect(res.details.status).toBe("paused");
				expect(res.content[0]?.text).toBe(agentBrowserMod.HUMAN_TAKEOVER_PAUSED_MESSAGE);
			}
		} finally {
			if (prevNodeHome === undefined) delete process.env.PIKA_NODE_HOME;
			else process.env.PIKA_NODE_HOME = prevNodeHome;
		}

		// Finish drain -> control resolves and input works
		resolveDrain();
		const controlResult = await controlPromise;
		expect(controlResult.mode).toBe("interactive");
		expect(controlResult.leaseHolder).toBe("macbook");

		// Second viewer trying to take interactive control gets busy
		await expect(manager.control(peer2, { agentId: "ag-1", mode: "interactive" })).rejects.toMatchObject({
			code: "busy",
		});

		// Dispatch mouse, wheel, key, and navigate events
		await manager.input(peer1, "ag-1", { kind: "mouse", action: "click", x: 50, y: 60 });
		await manager.input(peer1, "ag-1", { kind: "wheel", x: 50, y: 60, deltaX: 0, deltaY: 120 });
		await manager.input(peer1, "ag-1", { kind: "key", action: "down", key: "Enter", code: "Enter" });
		await manager.input(peer1, "ag-1", { kind: "navigate", action: "goto", url: "https://example.com" });
		await manager.input(peer1, "ag-1", { kind: "navigate", action: "back" });
		await manager.input(peer1, "ag-1", { kind: "navigate", action: "reload" });

		expect(cdp.calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mousePressed")).toBe(true);
		expect(cdp.calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseReleased")).toBe(true);
		expect(cdp.calls.some((c) => c.method === "Input.dispatchMouseEvent" && c.params?.type === "mouseWheel")).toBe(true);
		expect(cdp.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params?.type === "keyDown")).toBe(true);
		expect(cdp.calls.some((c) => c.method === "Page.navigate" && c.params?.url === "https://example.com")).toBe(true);
		expect(cdp.calls.some((c) => c.method === "Page.navigateToHistoryEntry" && c.params?.entryId === 10)).toBe(true);
		expect(cdp.calls.some((c) => c.method === "Page.reload")).toBe(true);

		// Hand back to agent (`view_only`) -> removes lease file & clears lease
		const viewOnlyResult = await manager.control(peer1, { agentId: "ag-1", mode: "view_only" });
		expect(viewOnlyResult.mode).toBe("view_only");
		expect(existsSync(leaseFile)).toBe(false);
		expect(manager.getActiveLease("sess-takeover")).toBeUndefined();
		expect(
			await agentBrowserMod.isHumanBrowserLeaseActive(["sess-takeover", "pi-sess-takeover"], {
				nodeHome: home,
				nowMs: Date.now(),
			}),
		).toBe(false);
		expect(leaseNotifications.at(-1)?.lease).toBeUndefined();

		manager.dispose();
	});

	it("immediately revokes browser lease on revokeFingerprint, suspendChannel, and 5-minute expiry", async () => {
		vi.useFakeTimers();
		const cdp = new MockCdpClient();
		const manager = new BrowserManager({
			paths: nodePaths,
			resolveAgent: (agentId) => ({ agentId, sessionId: "sess-rev", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
			connectCdp: async () => cdp,
		});

		const peer = makePeer({ name: "owner", channelId: "ch-rev", clientFingerprint: "f".repeat(64) });
		await manager.attach(peer, { agentId: "ag-1" });
		await manager.control(peer, { agentId: "ag-1", mode: "interactive" });
		expect(manager.getAllActiveLeases().size).toBe(1);

		// Revoke fingerprint -> 0 s immediate release
		manager.revokeFingerprint("f".repeat(64), "client_removed");
		expect(manager.getActiveLease("sess-rev")).toBeUndefined();
		expect(existsSync(join(nodePaths.leasesDir, "browser-sess-rev.json"))).toBe(false);

		// Re-attach, acquire lease, and test 5 min inactivity expiry
		await manager.attach(peer, { agentId: "ag-1" });
		await manager.control(peer, { agentId: "ag-1", mode: "interactive" });
		// Activity at 4 min resets TTL
		vi.advanceTimersByTime(BROWSER_LEASE_TTL_MS - 60_000);
		await manager.input(peer, "ag-1", { kind: "mouse", action: "move", x: 1, y: 1 });
		vi.advanceTimersByTime(BROWSER_LEASE_TTL_MS - 60_000);
		expect(manager.getActiveLease("sess-rev")).toBeDefined();
		// Another 1 min + 1 ms -> expires
		vi.advanceTimersByTime(60_001);
		expect(manager.getActiveLease("sess-rev")).toBeUndefined();
		expect(existsSync(join(nodePaths.leasesDir, "browser-sess-rev.json"))).toBe(false);

		// Acquire lease again and test suspendChannel
		await manager.control(peer, { agentId: "ag-1", mode: "interactive" });
		manager.suspendChannel("ch-rev", "plane1_disconnect");
		expect(manager.getActiveLease("sess-rev")).toBeUndefined();

		manager.dispose();
	});
});
