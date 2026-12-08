import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ConnectionState, RELAY_IPC_KEY, RelayConnection, relayHttpFetch, type RelayIpcBridge, type RelayIpcConnectOptions } from "../relay/connection.ts";
import type { HelloSession, MessageFrame, StatusFrame } from "../relay/protocol.ts";
import { sleep } from "./support/runtime.ts";

const HELLO: HelloSession = { id: "session-ipc-1", state: "idle", cwd: "/tmp/project", project: "project", host: "host-a", piVersion: "0.1.0", relayVersion: "1" };
const globals = globalThis as Record<PropertyKey, unknown>;

describe('RelayConnection IPC delegation (Symbol.for("pi-pika.relay-ipc"))', () => {
	const originalWebSocket = globalThis.WebSocket;
	let wsConstructed = 0;
	beforeEach(() => {
		wsConstructed = 0; delete globals[RELAY_IPC_KEY];
		globalThis.WebSocket = class ForbiddenWebSocket { constructor() { wsConstructed++; throw new Error("direct WebSocket must never be constructed by pika relay"); } } as unknown as typeof WebSocket;
	});
	afterEach(() => { delete globals[RELAY_IPC_KEY]; globalThis.WebSocket = originalWebSocket; });

	function makeConn() {
		const [messages, statuses, states]: [MessageFrame[], StatusFrame[], ConnectionState[]] = [[], [], []];
		const conn = new RelayConnection({ url: "https://pika.example", token: "tok" }, {
			hello: () => HELLO, onMessage: (f) => messages.push(f), onStatus: (f) => statuses.push(f), onChange: (s) => states.push(s),
		});
		return { conn, messages, statuses, states };
	}

	it("opens zero direct WebSockets and stops cleanly when no relay IPC bridge is installed", async () => {
		const { conn, states } = makeConn();
		conn.start(); await sleep(10);
		expect([wsConstructed, conn.online, states.at(-1)]).toEqual([0, false, expect.objectContaining({ kind: "stopped" })]);
		conn.close();
	});

	it("delegates connect, frame send, request/sent roundtrip, incoming messages, and close through RELAY_IPC_KEY", async () => {
		const [sentFrames, closeSpy] = [[] as Record<string, unknown>[], vi.fn()];
		let captured: RelayIpcConnectOptions | undefined;
		const bridge: RelayIpcBridge = {
			connect(options) {
				captured = options;
				queueMicrotask(() => options.onFrame({ type: "welcome", device: "node-1", serverVersion: "0.4.0", limits: { ttlSeconds: 300, heartbeatSeconds: 20, maxTextBytes: 32 * 1024 } }));
				return {
					send(frame) {
						sentFrames.push(frame);
						if (frame.type === "send") queueMicrotask(() => options.onFrame({ type: "sent", clientId: frame.clientId, id: "msg-42", status: "delivered", to: { sessionId: String(frame.to) } }));
						return true;
					},
					close: closeSpy,
				};
			},
			fetch: async (options) => ({ items: [{ id: "peer-1", path: options.path }] }),
		};
		globals[RELAY_IPC_KEY] = bridge;
		const { conn, messages, states } = makeConn();
		conn.start(); await sleep(20);
		expect([wsConstructed, conn.online, captured?.hello]).toEqual([0, true, HELLO]);
		expect(await conn.request({ to: "peer-1", text: "ping over ipc", hops: 1 })).toMatchObject({ type: "sent", id: "msg-42", status: "delivered" });
		expect(sentFrames.some((f) => f.type === "send" && f.text === "ping over ipc")).toBe(true);
		captured!.onFrame({ type: "message", id: "in-1", from: { kind: "session", sessionId: "peer-1" }, text: "hello back", urgent: false, hops: 1, sentAt: new Date().toISOString() });
		const fetched = await relayHttpFetch<{ items: { id: string; path: string }[] }>({ url: "https://pika.example", token: "tok", path: "/api/relay/v1/sessions" });
		conn.close();
		expect([messages.map((m) => m.text), fetched.items, closeSpy.mock.calls.length, states.at(-1), wsConstructed])
			.toEqual([["hello back"], [{ id: "peer-1", path: "/api/relay/v1/sessions" }], 1, { kind: "closed" }, 0]);
	});
});
