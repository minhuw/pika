import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelClosed } from "../src/nodes/channel";
import { NodesClient } from "../src/nodes/client";
import { FATAL_CLOSE_CODES, NodeSocket, OpenRefused, type SocketStatus, type WebSocketLike } from "../src/nodes/socket";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { pinFakeNode, reply } from "./support/workspace";

beforeAll(() => vi.stubGlobal("crypto", nodeCrypto));

const SOCKET_URL = "ws://pika.test/api/v1/node/connect";
const WELCOME_FRAME = {
	type: "welcome",
	serverVersion: "0.9.0",
	transportVersion: 2,
	limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
};

class MockWebSocket implements WebSocketLike {
	readyState = 0;
	onopen: ((e: Event) => void) | null = null;
	onmessage: ((e: MessageEvent) => void) | null = null;
	onclose: ((e: CloseEvent) => void) | null = null;
	onerror: ((e: Event) => void) | null = null;
	readonly sent: string[] = [];
	readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
	open = () => {
		this.readyState = 1;
		this.onopen?.(new Event("open"));
	};
	receive = (frame: unknown) => this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
	serverClose = (code: number, reason = "") => {
		this.readyState = 3;
		this.onclose?.(new CloseEvent("close", { code, reason }));
	};
	send = (text: string) => void this.sent.push(text);
	close = (code?: number, reason?: string) => {
		this.readyState = 3;
		this.closeCalls.push({ ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) });
	};
}

describe("NodeSocket", () => {
	let sockets: MockWebSocket[] = [],
		socket: NodeSocket | undefined;
	const makeSocket = (backoffMs = [500, 1_000]) =>
		(socket = new NodeSocket(SOCKET_URL, {
			create: () => {
				const ws = new MockWebSocket();
				sockets.push(ws);
				return ws;
			},
			backoffMs,
		}));
	const expectReconnectAfter = (ms: number, nextCount: number) => {
		vi.advanceTimersByTime(ms - 1);
		expect(sockets).toHaveLength(nextCount - 1);
		vi.advanceTimersByTime(1);
		expect(sockets).toHaveLength(nextCount);
	};
	const expectStaysSingle = (status: SocketStatus) => {
		vi.advanceTimersByTime(600_000);
		expect([sockets.length, socket!.status]).toEqual([1, status]);
	};
	const expectRefused = (p: Promise<unknown>, code: string) =>
		expect(p).rejects.toSatisfy((err: unknown) => err instanceof OpenRefused && err.code === code);
	async function openWelcomeAndRoute(ws: MockWebSocket) {
		ws.open();
		ws.receive(WELCOME_FRAME);
		expect(socket!.status).toBe("open");
		const routePromise = socket!.open("node-1");
		ws.receive({ type: "opened", ref: (JSON.parse(ws.sent[0]!) as { ref: string }).ref, channel: "ch-1", node: "node-1" });
		const route = await routePromise;
		const routeClosed: Array<{ code: string; reason?: string }> = [];
		route.onClose = (code, reason) => routeClosed.push({ code, ...(reason !== undefined ? { reason } : {}) });
		return { routeClosed, pendingOpen: socket!.open("node-2") };
	}

	beforeEach(() => {
		vi.useFakeTimers();
		sockets = [];
		socket = undefined;
	});
	afterEach(() => {
		socket?.dispose();
		vi.useRealTimers();
	});

	it("escalates reconnect backoff across repeated open-then-close(1006) cycles without welcome", () => {
		const sock = makeSocket([500, 1_000, 2_000, 5_000]);
		expect([sockets.length, sock.status]).toEqual([1, "connecting"]);
		const cycles: Array<[number, string | undefined, number, (() => void)?]> = [
			[1006, "dropped", 500, () => expect(sock.status).toBe("connecting")],
			[1006, "dropped again", 1_000],
			[
				1011,
				"server error",
				2_000,
				() => {
					sockets[2]!.receive({ type: "pong" });
					sockets[2]!.receive({ type: "welcome" });
					expect(sock.status).toBe("connecting");
				},
			],
			[1012, "restarting", 5_000],
			[1006, undefined, 5_000],
		];
		const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			cycles.forEach(([code, reason, waitMs, beforeClose], i) => {
				sockets[i]!.open();
				beforeClose?.();
				sockets[i]!.serverClose(code, reason);
				if (i === 0) expect(sock.status).toBe("closed");
				expectReconnectAfter(waitMs, i + 2);
			});
		} finally {
			warnSpy.mockRestore();
		}
	});

	it("resets reconnect backoff to the initial delay after receiving a valid welcome frame", () => {
		const sock = makeSocket([500, 1_000, 2_000, 5_000]);
		for (const [i, ms] of [
			[0, 500],
			[1, 1_000],
		] as const) {
			sockets[i]!.open();
			sockets[i]!.serverClose(1006);
			vi.advanceTimersByTime(ms);
			expect(sockets).toHaveLength(i + 2);
		}
		sockets[2]!.open();
		sockets[2]!.receive(WELCOME_FRAME);
		expect(sock.status).toBe("open");
		sockets[2]!.serverClose(1006, "network hiccup");
		expect(sock.status).toBe("closed");
		expectReconnectAfter(500, 4);
		expect(sock.status).toBe("connecting");
	});

	it.each([
		[4401, "session revoked"],
		[4429, "too many sockets"],
		[4503, "nodes disabled"],
	])("stops reconnecting and enters fatal state on close code %i", async (code, reason) => {
		expect(FATAL_CLOSE_CODES.has(code)).toBe(true);
		const sock = makeSocket();
		const observed: Array<{ status: SocketStatus; fatalClose: typeof sock.fatalClose }> = [];
		sock.subscribe(() => observed.push({ status: sock.status, fatalClose: sock.fatalClose }));
		const { routeClosed, pendingOpen } = await openWelcomeAndRoute(sockets[0]!);
		sockets[0]!.serverClose(code, reason);
		expect(sock).toMatchObject({ status: "fatal", fatalClose: { code, reason }, lastClose: { code, reason } });
		expect([observed.at(-1), routeClosed]).toEqual([{ status: "fatal", fatalClose: { code, reason } }, [{ code: "fatal", reason }]]);
		await expect(pendingOpen).rejects.toMatchObject({ name: "Error", code: "fatal" });
		await expectRefused(sock.open("node-1"), "fatal");
		expectStaysSingle("fatal");
	});

	it("enters fatal state when a fatal close arrives before welcome", () => {
		const sock = makeSocket();
		const statuses: SocketStatus[] = [];
		sock.subscribe(() => statuses.push(sock.status));
		sockets[0]!.open();
		sockets[0]!.serverClose(4401, "unauthorized");
		expect([sock.status, sock.fatalClose, statuses]).toEqual(["fatal", { code: 4401, reason: "unauthorized" }, ["fatal"]]);
		expectStaysSingle("fatal");
	});

	it("explicit dispose() cleanly tears down active routes, pending opens, and timers without reconnecting", async () => {
		const sock = makeSocket();
		const { routeClosed, pendingOpen } = await openWelcomeAndRoute(sockets[0]!);
		sock.dispose();
		expect([sock.status, sock.fatalClose, sockets[0]!.closeCalls, routeClosed.map((c) => c.code)]).toEqual([
			"closed",
			undefined,
			[{ code: 1000, reason: "page closed" }],
			["disconnected"],
		]);
		await expectRefused(pendingOpen, "disconnected");
		sockets[0]!.serverClose(1006, "late close");
		expectStaysSingle("closed");
	});

	it("captures limits.maxFrameBytes from welcome and propagates it on ChannelRoute", async () => {
		const sock = makeSocket([500, 1_000]);
		expect(sock.maxFrameBytes).toBeUndefined();

		sockets[0]!.open();
		sockets[0]!.receive({
			type: "welcome",
			serverVersion: "0.9.0",
			transportVersion: 2,
			limits: { heartbeatSeconds: 20, maxFrameBytes: 1_048_576, maxChannels: 16 },
		});
		expect(sock.maxFrameBytes).toBe(1_048_576);

		const route1Promise = sock.open("node-1");
		const openRef1 = (JSON.parse(sockets[0]!.sent[0]!) as { ref: string }).ref;
		sockets[0]!.receive({ type: "opened", ref: openRef1, channel: "ch-1", node: "node-1" });
		const route1 = await route1Promise;
		expect(route1.maxFrameBytes?.()).toBe(1_048_576);

		// Reconnect to a server advertising a different frame ceiling and verify propagation updates.
		sockets[0]!.serverClose(1006, "restart");
		vi.advanceTimersByTime(500);
		expect(sockets).toHaveLength(2);
		sockets[1]!.open();
		sockets[1]!.receive({
			type: "welcome",
			serverVersion: "0.10.0",
			transportVersion: 2,
			limits: { heartbeatSeconds: 20, maxFrameBytes: 524_288, maxChannels: 16 },
		});
		expect(sock.maxFrameBytes).toBe(524_288);

		const route2Promise = sock.open("node-1");
		const openRef2 = (JSON.parse(sockets[1]!.sent[0]!) as { ref: string }).ref;
		sockets[1]!.receive({ type: "opened", ref: openRef2, channel: "ch-2", node: "node-1" });
		const route2 = await route2Promise;
		expect(route2.maxFrameBytes?.()).toBe(524_288);
	});
});

describe("NodesClient fatal socket handling", () => {
	let client: NodesClient | undefined;
	afterEach(() => {
		client?.dispose();
		client = undefined;
	});

	it("surfaces fatal socket state and rejects in-flight channel requests without reconnecting", async () => {
		const node = await FakeNode.create("node-1");
		const heldIds: string[] = [];
		node.onMessage = (msg) => {
			if (msg.type === "term.kill") heldIds.push(msg.id);
			if (msg.type === "term.list") reply(node, msg.id, { terminals: [] });
		};
		const { store } = await pinFakeNode(node, "node01");
		const createdSockets: WebSocketLike[] = [],
			baseCreate = socketTo(node, "node01");
		client = new NodesClient({
			socketUrl: SOCKET_URL,
			store,
			label: "Test",
			socket: {
				create: () => {
					const ws = baseCreate();
					createdSockets.push(ws);
					return ws;
				},
				backoffMs: [50, 100],
			},
		});
		await client.start();
		await settle();
		expect([client.getSnapshot().status, client.getSnapshot().nodes[0]?.link.kind]).toEqual(["open", "ready"]);

		const pendingRequest = client.killTerminal(node.id, "t-1");
		await settle();
		expect(heldIds).toHaveLength(1);

		createdSockets[0]!.close();
		createdSockets[0]!.onclose?.(new CloseEvent("close", { code: 4401, reason: "session revoked" }));
		await expect(pendingRequest).rejects.toSatisfy((err: unknown) => err instanceof ChannelClosed && err.code === "fatal");
		await settle();
		expect(client.getSnapshot()).toMatchObject({
			status: "fatal",
			fatalClose: { code: 4401, reason: "session revoked" },
			failure: "Closed (4401): session revoked",
		});
		expect(client.getSnapshot().nodes[0]?.link).toEqual({ kind: "closed", code: "fatal", reason: "session revoked" });

		await new Promise((r) => setTimeout(r, 150));
		expect([createdSockets.length, client.getSnapshot().status]).toEqual([1, "fatal"]);
	});
});
