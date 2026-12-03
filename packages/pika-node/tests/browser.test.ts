import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import {
	type BrowserInspectResult,
	isBrowserInspectResult,
	LIMITS,
	type NodeEvent,
	type NodeMessage,
	parseNodeMessage,
} from "@pika/protocol/protocol";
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
import { Daemon, type Peer } from "../src/daemon.ts";
import type { NodeError } from "../src/errors.ts";
import { ensureDirs, paths as makePaths, type Paths } from "../src/paths.ts";
import { Inbox, innerClient } from "./support.ts";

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
	onEvaluate?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;

	async send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
		this.calls.push({ method, ...(params !== undefined ? { params } : {}) });
		if (method === "Page.getNavigationHistory") {
			return { ...this.navigationHistory };
		}
		if (method === "Runtime.evaluate" && this.onEvaluate) {
			return await this.onEvaluate(params ?? {});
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

	describe("browser.inspect", () => {
		interface MockDomElement {
			tagName: string;
			id: string;
			classes: string[];
			classList: string[];
			innerText?: string;
			textContent?: string;
			value?: string;
			type?: string;
			ariaLabel?: string;
			rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
			parentElement: MockDomElement | null;
			children: MockDomElement[];
			getAttribute: (name: string) => string | null;
			getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };
		}

		function makeDomNode(opts: {
			tagName: string;
			id?: string;
			classes?: string[];
			innerText?: string;
			textContent?: string;
			value?: string;
			type?: string;
			ariaLabel?: string;
			rect?: { left: number; top: number; width: number; height: number };
			children?: MockDomElement[];
		}): MockDomElement {
			const rectInput = opts.rect ?? { left: 0, top: 0, width: 100, height: 40 };
			const rect = {
				left: rectInput.left,
				top: rectInput.top,
				right: rectInput.left + rectInput.width,
				bottom: rectInput.top + rectInput.height,
				width: rectInput.width,
				height: rectInput.height,
			};
			const classes = opts.classes ?? [];
			const node: MockDomElement = {
				tagName: opts.tagName.toUpperCase(),
				id: opts.id ?? "",
				classes,
				classList: classes,
				...(opts.innerText !== undefined ? { innerText: opts.innerText } : {}),
				...(opts.textContent !== undefined ? { textContent: opts.textContent } : {}),
				...(opts.value !== undefined ? { value: opts.value } : {}),
				...(opts.type !== undefined ? { type: opts.type } : {}),
				...(opts.ariaLabel !== undefined ? { ariaLabel: opts.ariaLabel } : {}),
				rect,
				parentElement: null,
				children: opts.children ?? [],
				getAttribute: (name: string) => (name === "aria-label" ? (opts.ariaLabel ?? null) : null),
				getBoundingClientRect: () => ({ ...rect }),
			};
			for (const child of node.children) {
				child.parentElement = node;
			}
			return node;
		}

		function matchesSimpleSelector(node: MockDomElement, part: string): boolean {
			let rest = part.trim();
			let expectedNth: number | undefined;
			const nthMatch = /:nth-of-type\((\d+)\)$/.exec(rest);
			if (nthMatch) {
				expectedNth = Number(nthMatch[1]);
				rest = rest.slice(0, nthMatch.index);
			}
			if (rest.startsWith("#")) {
				const targetId = rest.slice(1).replace(/\\(.)/g, "$1");
				if (node.id !== targetId) return false;
			} else {
				const segments = rest.split(".");
				const tag = segments[0];
				if (tag && node.tagName.toLowerCase() !== tag.toLowerCase()) return false;
				for (const cls of segments.slice(1)) {
					const unescaped = cls.replace(/\\(.)/g, "$1");
					if (!node.classes.includes(unescaped)) return false;
				}
			}
			if (expectedNth !== undefined) {
				const parent = node.parentElement;
				if (!parent) return false;
				const sameTag = parent.children.filter((c) => c.tagName.toLowerCase() === node.tagName.toLowerCase());
				if (sameTag.indexOf(node) + 1 !== expectedNth) return false;
			}
			return true;
		}

		function matchesSelector(node: MockDomElement, selector: string): boolean {
			const parts = selector.split(">").map((s) => s.trim());
			let cur: MockDomElement | null = node;
			for (let i = parts.length - 1; i >= 0; i--) {
				if (!cur || !matchesSimpleSelector(cur, parts[i]!)) return false;
				cur = cur.parentElement;
			}
			return true;
		}

		function createMockDomSandbox(opts: {
			root: MockDomElement;
			innerWidth?: number;
			innerHeight?: number;
			hitTest: (px: number, py: number) => MockDomElement | null;
		}) {
			const allNodes: MockDomElement[] = [];
			const walk = (n: MockDomElement) => {
				allNodes.push(n);
				for (const c of n.children) walk(c);
			};
			walk(opts.root);
			const hitCalls: Array<{ px: number; py: number }> = [];
			const document = {
				documentElement: { clientWidth: opts.innerWidth ?? 0, clientHeight: opts.innerHeight ?? 0 },
				elementFromPoint(px: number, py: number) {
					hitCalls.push({ px, py });
					return opts.hitTest(px, py);
				},
				querySelectorAll(selector: string) {
					return allNodes.filter((n) => matchesSelector(n, selector));
				},
			};
			const windowObj =
				opts.innerWidth !== undefined && opts.innerHeight !== undefined
					? { innerWidth: opts.innerWidth, innerHeight: opts.innerHeight }
					: {};
			return {
				hitCalls,
				evaluate(expression: string): Record<string, unknown> {
					const value = runInNewContext(expression, { document, window: windowObj });
					return { result: { type: "object", value } };
				},
			};
		}

		it("inspects elements read-only in view_only mode without requiring a Human Browser Lease", async () => {
			const saveBtn = makeDomNode({
				tagName: "button",
				id: "submit",
				classes: ["save-btn", "primary"],
				innerText: "  Save\n  Changes  ",
				ariaLabel: "Save profile settings",
				rect: { left: 128, top: 160, width: 256, height: 40 },
			});
			const body = makeDomNode({ tagName: "body", children: [saveBtn] });
			const dom = createMockDomSandbox({
				root: body,
				innerWidth: 1280,
				innerHeight: 800,
				hitTest: (px, py) => (px >= 128 && px <= 384 && py >= 160 && py <= 200 ? saveBtn : null),
			});

			const cdp = new MockCdpClient();
			cdp.onEvaluate = (params) => dom.evaluate(String(params.expression ?? ""));
			const manager = new BrowserManager({
				paths: nodePaths,
				resolveAgent: (agentId) => ({ agentId, sessionId: "sess-inspect", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
				connectCdp: async () => cdp,
			});

			const peer1 = makePeer({ name: "viewer-1", channelId: "ch-1", clientFingerprint: "1".repeat(64) });
			const peer2 = makePeer({ name: "viewer-2", channelId: "ch-2", clientFingerprint: "2".repeat(64) });
			await manager.attach(peer1, { agentId: "ag-1" });
			await manager.attach(peer2, { agentId: "ag-1" });

			// No lease active; peer1 is strictly view_only and can inspect safely.
			expect(manager.getActiveLease("sess-inspect")).toBeUndefined();
			const result = await manager.inspect(peer1, { agentId: "ag-1", x: 0.2, y: 0.225 });
			expect(isBrowserInspectResult(result)).toBe(true);
			expect(result).toEqual({
				found: true,
				selector: "#submit",
				tagName: "button",
				id: "submit",
				classes: ["save-btn", "primary"],
				text: "Save Changes",
				ariaLabel: "Save profile settings",
				box: { x: 0.1, y: 0.2, width: 0.2, height: 0.05 },
			});
			expect(dom.hitCalls).toEqual([{ px: 256, py: 180 }]);

			// Verify read-only Runtime.evaluate flags and zero mutation calls / leases.
			const evalCall = cdp.calls.find((c) => c.method === "Runtime.evaluate");
			expect(evalCall?.params).toMatchObject({
				returnByValue: true,
				awaitPromise: false,
				userGesture: false,
				silent: true,
			});
			expect(cdp.calls.some((c) => c.method.startsWith("Input.") || c.method === "Page.navigate")).toBe(false);
			expect(manager.getActiveLease("sess-inspect")).toBeUndefined();

			// Even while peer1 holds an interactive lease, attached view_only peer2 can still inspect read-only.
			await manager.control(peer1, { agentId: "ag-1", mode: "interactive" });
			const peer2Result = await manager.inspect(peer2, { agentId: "ag-1", x: 0.2, y: 0.225 });
			expect(peer2Result.found).toBe(true);
			expect(peer2Result.selector).toBe("#submit");

			// Point with no matching element returns { found: false } cleanly.
			const miss = await manager.inspect(peer1, { agentId: "ag-1", x: 0.9, y: 0.9 });
			expect(miss).toEqual({ found: false });

			manager.dispose();
		});

		it("builds deterministic concise selectors (#id, tag.class, ancestor path <= 4 segments, nth-of-type) and masks password inputs", async () => {
			const uniqueClassBtn = makeDomNode({
				tagName: "button",
				classes: ["save-btn", "btn-lg"],
				innerText: "Save",
				rect: { left: 10, top: 10, width: 80, height: 30 },
			});
			const dupBtn1 = makeDomNode({
				tagName: "button",
				id: "dup",
				classes: ["action"],
				innerText: "Cancel",
				rect: { left: 10, top: 60, width: 80, height: 30 },
			});
			const dupBtn2 = makeDomNode({
				tagName: "button",
				id: "dup",
				classes: ["action"],
				innerText: "Confirm",
				rect: { left: 100, top: 60, width: 80, height: 30 },
			});
			const modal = makeDomNode({
				tagName: "section",
				id: "checkout-modal",
				children: [dupBtn1, dupBtn2],
			});
			const deepSpan = makeDomNode({
				tagName: "span",
				classes: ["leaf"],
				textContent: "Deep text",
				rect: { left: 300, top: 300, width: 50, height: 20 },
			});
			const deepTree = makeDomNode({
				tagName: "div",
				classes: ["l1"],
				children: [
					makeDomNode({
						tagName: "div",
						classes: ["l2"],
						children: [
							makeDomNode({
								tagName: "div",
								classes: ["l3"],
								children: [
									makeDomNode({
										tagName: "div",
										classes: ["l4"],
										children: [
											makeDomNode({
												tagName: "div",
												classes: ["l5"],
												children: [deepSpan],
											}),
										],
									}),
								],
							}),
						],
					}),
				],
			});
			// Add a second identical 5-level deep tree so the selector builder must climb and cap at 4 segments.
			const makeRepeatedDeepTree = (leaf: MockDomElement) =>
				makeDomNode({
					tagName: "div",
					classes: ["g1"],
					children: [
						makeDomNode({
							tagName: "div",
							classes: ["g2"],
							children: [
								makeDomNode({
									tagName: "div",
									classes: ["g3"],
									children: [
										makeDomNode({
											tagName: "div",
											classes: ["g4"],
											children: [
												makeDomNode({
													tagName: "div",
													classes: ["g5"],
													children: [leaf],
												}),
											],
										}),
									],
								}),
							],
						}),
					],
				});
			const cappedLeaf1 = makeDomNode({ tagName: "span", classes: ["dup-leaf"], textContent: "Branch 1" });
			const cappedLeaf2 = makeDomNode({ tagName: "span", classes: ["dup-leaf"], textContent: "Branch 2" });
			const deepSpanTwin = makeDomNode({ tagName: "span", classes: ["leaf"], textContent: "Other" });
			const passwordInput = makeDomNode({
				tagName: "input",
				id: "pw",
				type: "password",
				value: "super-secret-password",
				ariaLabel: "Password",
				rect: { left: -20, top: 780, width: 220, height: 60 },
			});
			const textInput = makeDomNode({
				tagName: "input",
				id: "email",
				type: "email",
				value: "alice@example.com",
				rect: { left: 400, top: 100, width: 200, height: 32 },
			});
			const body = makeDomNode({
				tagName: "body",
				children: [
					uniqueClassBtn,
					modal,
					deepTree,
					deepSpanTwin,
					makeRepeatedDeepTree(cappedLeaf1),
					makeRepeatedDeepTree(cappedLeaf2),
					passwordInput,
					textInput,
				],
			});

			let targetNode: MockDomElement | null = null;
			const dom = createMockDomSandbox({
				root: body,
				innerWidth: 1000,
				innerHeight: 800,
				hitTest: () => targetNode,
			});

			const cdp = new MockCdpClient();
			cdp.onEvaluate = (params) => dom.evaluate(String(params.expression ?? ""));
			const manager = new BrowserManager({
				paths: nodePaths,
				resolveAgent: (agentId) => ({ agentId, sessionId: "sess-sel", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
				connectCdp: async () => cdp,
			});
			const peer = makePeer();
			await manager.attach(peer, { agentId: "ag-1" });

			// 1. Unique class -> button.save-btn
			targetNode = uniqueClassBtn;
			const r1 = await manager.inspect(peer, { agentId: "ag-1", x: 0.05, y: 0.03 });
			expect(r1.selector).toBe("button.save-btn");

			// 2. Non-unique #dup inside unique #checkout-modal -> #checkout-modal > button.action:nth-of-type(2)
			targetNode = dupBtn2;
			const r2 = await manager.inspect(peer, { agentId: "ag-1", x: 0.14, y: 0.09 });
			expect(r2.selector).toBe("#checkout-modal > button.action:nth-of-type(2)");
			expect(r2.id).toBe("dup");
			expect(r2.text).toBe("Confirm");

			// 3a. Stops at minimal unique ancestor path (2 segments) when already unique
			targetNode = deepSpan;
			const r3a = await manager.inspect(peer, { agentId: "ag-1", x: 0.32, y: 0.38 });
			expect(r3a.found).toBe(true);
			expect(r3a.selector).toBe("div.l5 > span.leaf");

			// 3b. Ambiguous deeply nested element -> ancestor path capped at <= 4 segments
			targetNode = cappedLeaf1;
			const r3b = await manager.inspect(peer, { agentId: "ag-1", x: 0.32, y: 0.38 });
			expect(r3b.found).toBe(true);
			expect(r3b.selector!.split(" > ").length).toBeLessThanOrEqual(4);
			expect(r3b.selector).toBe("div.g3 > div.g4 > div.g5 > span.dup-leaf");

			// 4. Password input -> never exposes password value, clamps partially off-screen box into [0, 1]
			targetNode = passwordInput;
			const r4 = await manager.inspect(peer, { agentId: "ag-1", x: 0.05, y: 1 });
			expect(r4).toEqual({
				found: true,
				selector: "#pw",
				tagName: "input",
				id: "pw",
				ariaLabel: "Password",
				box: { x: 0, y: 0.975, width: 0.2, height: 0.025 },
			});
			expect(r4.text).toBeUndefined();
			// Right/bottom edge ratio 1.0 clamps to vw-1 / vh-1 so elementFromPoint stays inside viewport
			expect(dom.hitCalls.at(-1)).toEqual({ px: 50, py: 799 });

			// 5. Normal input -> extracts value
			targetNode = textInput;
			const r5 = await manager.inspect(peer, { agentId: "ag-1", x: 0.5, y: 0.15 });
			expect(r5.text).toBe("alice@example.com");

			manager.dispose();
		});

		it("falls back to screencast viewport dimensions when window.innerWidth is unavailable", async () => {
			const boxNode = makeDomNode({
				tagName: "div",
				id: "hero",
				rect: { left: 320, top: 200, width: 640, height: 400 },
			});
			const dom = createMockDomSandbox({
				root: boxNode,
				hitTest: () => boxNode,
			});

			const cdp = new MockCdpClient();
			cdp.onEvaluate = (params) => dom.evaluate(String(params.expression ?? ""));
			const manager = new BrowserManager({
				paths: nodePaths,
				resolveAgent: (agentId) => ({ agentId, sessionId: "sess-vp", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" }),
				connectCdp: async () => cdp,
			});
			const peer = makePeer();
			await manager.attach(peer, { agentId: "ag-1" });
			cdp.emit("Page.screencastFrame", {
				sessionId: 1,
				data: makeJpegBase64(1024),
				metadata: { deviceWidth: 1600, deviceHeight: 1000 },
			});

			const res = await manager.inspect(peer, { agentId: "ag-1", x: 0.5, y: 0.25 });
			expect(dom.hitCalls).toEqual([{ px: 800, py: 250 }]);
			expect(res.box).toEqual({ x: 0.2, y: 0.2, width: 0.4, height: 0.4 });
			manager.dispose();
		});

		it("sanitizes untrusted CDP payloads and returns { found: false } on CDP errors, missing sessions, or exceptions", async () => {
			const cdp = new MockCdpClient();
			const manager = new BrowserManager({
				paths: nodePaths,
				resolveAgent: (agentId) =>
					agentId === "ag-1" ? { agentId, sessionId: "sess-san", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" } : undefined,
				connectCdp: async () => cdp,
			});

			const peer1 = makePeer({ name: "p1", channelId: "ch-1" });
			const peer2 = makePeer({ name: "p2", channelId: "ch-2" });

			// Unknown agent -> not_found
			await expect(manager.inspect(peer1, { agentId: "unknown", x: 0.5, y: 0.5 })).rejects.toMatchObject({
				code: "not_found",
			});

			// Invalid coordinates -> invalid
			await expect(manager.inspect(peer1, { agentId: "ag-1", x: 1.2, y: 0.5 })).rejects.toMatchObject({
				code: "invalid",
			});
			await expect(manager.inspect(peer1, { agentId: "ag-1", x: Number.NaN, y: 0.5 })).rejects.toMatchObject({
				code: "invalid",
			});

			// Known agent with no live CDP session -> cleanly returns { found: false }
			expect(await manager.inspect(peer1, { agentId: "ag-1", x: 0.5, y: 0.5 })).toEqual({ found: false });

			// Attach peer1; unattached peer2 gets permission_denied
			await manager.attach(peer1, { agentId: "ag-1" });
			await expect(manager.inspect(peer2, { agentId: "ag-1", x: 0.5, y: 0.5 })).rejects.toMatchObject({
				code: "permission_denied",
			});

			// Hostile/oversized CDP return value gets strictly sanitized & bounded
			cdp.onEvaluate = () => ({
				result: {
					value: {
						found: true,
						selector: `\x1b[31mbutton.save\x07\n${"a".repeat(300)}`,
						tagName: "BUTTON",
						id: `my-id\t${"x".repeat(200)}`,
						classes: ["c1", "c2", "bad class", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"],
						text: `Hello\r\n\t\x1b[1mWorld\x1b[0m ${"z".repeat(250)}`,
						ariaLabel: `Label\x00${"y".repeat(200)}`,
						box: { x: -0.5, y: 0.8, width: 2.0, height: 0.5 },
					},
				},
			});
			const sanitized = await manager.inspect(peer1, { agentId: "ag-1", x: 0.5, y: 0.5 });
			expect(isBrowserInspectResult(sanitized)).toBe(true);
			expect(sanitized.found).toBe(true);
			expect(sanitized.selector!.length).toBeLessThanOrEqual(256);
			expect(sanitized.selector).not.toContain("\x1b");
			expect(sanitized.tagName).toBe("button");
			expect(sanitized.id!.length).toBeLessThanOrEqual(128);
			expect(sanitized.classes).toEqual(["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]);
			expect(sanitized.text!.length).toBeLessThanOrEqual(200);
			expect(sanitized.text).toMatch(/^Hello World /);
			expect(sanitized.ariaLabel!.length).toBeLessThanOrEqual(160);
			expect(sanitized.box).toEqual({ x: 0, y: 0.8, width: 1, height: 0.2 });

			// CDP exceptionDetails -> { found: false }
			cdp.onEvaluate = () => ({ exceptionDetails: { text: "Execution context was destroyed" } });
			expect(await manager.inspect(peer1, { agentId: "ag-1", x: 0.5, y: 0.5 })).toEqual({ found: false });

			// CDP transport rejection -> { found: false }
			cdp.onEvaluate = () => Promise.reject(new Error("CDP WebSocket closed"));
			expect(await manager.inspect(peer1, { agentId: "ag-1", x: 0.5, y: 0.5 })).toEqual({ found: false });

			// After detach closes session -> { found: false }
			manager.detach(peer1, "ag-1");
			expect(await manager.inspect(peer1, { agentId: "ag-1", x: 0.5, y: 0.5 })).toEqual({ found: false });

			manager.dispose();
		});

		it("dispatches browser.inspect end-to-end through Daemon in view_only mode for admin and member peers", async () => {
			const cdp = new MockCdpClient();
			cdp.onEvaluate = () => ({
				result: {
					value: {
						found: true,
						selector: "button.save-btn",
						tagName: "button",
						classes: ["save-btn"],
						text: "Save",
						box: { x: 0.25, y: 0.5, width: 0.1, height: 0.05 },
					},
				},
			});

			const daemon = new Daemon({
				paths: nodePaths,
				browserOptions: {
					resolveAgent: (agentId) =>
						agentId === "ag-1" ? { agentId, sessionId: "sess-daemon", cdpUrl: "ws://127.0.0.1:9222/devtools/page/1" } : undefined,
					connectCdp: async () => cdp,
				},
			});

			const connect = (role: "admin" | "member", idx: number) => {
				const inbox = new Inbox();
				let closed = false;
				const peer: Peer = {
					name: `${role}-${idx}`,
					channelId: `ch-${idx}`,
					clientFingerprint: `${idx}`.padStart(64, "c"),
					role,
					get closed() {
						return closed;
					},
					send(message: NodeMessage) {
						if (closed) return;
						const parsed = parseNodeMessage(message);
						if (!parsed.ok) throw new Error(`invalid daemon message: ${JSON.stringify(message)}`);
						inbox.push(message as NodeMessage & Record<string, unknown>);
					},
					buffered: () => 0,
				};
				daemon.addPeer(peer);
				return innerClient(
					inbox,
					(msg) => daemon.handle(peer, msg),
					() => {
						closed = true;
						daemon.removePeer(peer);
					},
				);
			};

			try {
				const member = connect("member", 1);
				await member.request("browser.attach", { agentId: "ag-1" });
				const result = await member.request<BrowserInspectResult>("browser.inspect", { agentId: "ag-1", x: 0.3, y: 0.52 });
				expect(isBrowserInspectResult(result)).toBe(true);
				expect(result).toEqual({
					found: true,
					selector: "button.save-btn",
					tagName: "button",
					classes: ["save-btn"],
					text: "Save",
					box: { x: 0.25, y: 0.5, width: 0.1, height: 0.05 },
				});

				// Out-of-range coordinates rejected at protocol boundary with code: "invalid"
				const err = await member.requestError("browser.inspect", { agentId: "ag-1", x: 1.5, y: 0.5 });
				expect(err.code).toBe("invalid");
				member.close();
			} finally {
				await daemon.shutdown();
			}
		});
	});
});
