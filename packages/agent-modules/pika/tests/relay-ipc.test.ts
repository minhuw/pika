import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type ConnectionState,
	RELAY_IPC_KEY,
	RelayConnection,
	relayHttpFetch,
	type RelayIpcBridge,
	type RelayIpcConnectOptions,
} from "../relay/connection.ts";
import type { HelloSession, MessageFrame, StatusFrame } from "../relay/protocol.ts";

const HELLO: HelloSession = {
	id: "session-ipc-1",
	state: "idle",
	cwd: "/tmp/project",
	project: "project",
	host: "host-a",
	piVersion: "0.1.0",
	relayVersion: "1",
};

describe("RelayConnection IPC delegation (Symbol.for(\"pi-pika.relay-ipc\"))", () => {
	const originalWebSocket = globalThis.WebSocket;
	let wsConstructed = 0;

	beforeEach(() => {
		wsConstructed = 0;
		delete (globalThis as Record<PropertyKey, unknown>)[RELAY_IPC_KEY];
		globalThis.WebSocket = class ForbiddenWebSocket {
			constructor() {
				wsConstructed++;
				throw new Error("direct WebSocket must never be constructed by pika relay");
			}
		} as unknown as typeof WebSocket;
	});

	afterEach(() => {
		delete (globalThis as Record<PropertyKey, unknown>)[RELAY_IPC_KEY];
		globalThis.WebSocket = originalWebSocket;
	});

	it("opens zero direct WebSockets and stops cleanly when no relay IPC bridge is installed", async () => {
		const states: ConnectionState[] = [];
		const conn = new RelayConnection(
			{ url: "https://pika.example", token: "tok" },
			{
				hello: () => HELLO,
				onMessage: () => {},
				onStatus: () => {},
				onChange: (state) => states.push(state),
			},
		);
		conn.start();
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(wsConstructed).toBe(0);
		expect(conn.online).toBe(false);
		expect(states.at(-1)).toMatchObject({ kind: "stopped" });
		conn.close();
	});

	it("delegates connect, frame send, request/sent roundtrip, incoming messages, and close through RELAY_IPC_KEY", async () => {
		const sentFrames: Record<string, unknown>[] = [];
		let captured: RelayIpcConnectOptions | undefined;
		const closeSpy = vi.fn();

		const bridge: RelayIpcBridge = {
			connect(options) {
				captured = options;
				queueMicrotask(() => {
					options.onFrame({
						type: "welcome",
						device: "node-1",
						serverVersion: "0.4.0",
						limits: { ttlSeconds: 300, heartbeatSeconds: 20, maxTextBytes: 32 * 1024 },
					});
				});
				return {
					send(frame) {
						sentFrames.push(frame);
						if (frame.type === "send") {
							queueMicrotask(() => {
								options.onFrame({
									type: "sent",
									clientId: frame.clientId,
									id: "msg-42",
									status: "delivered",
									to: { sessionId: String(frame.to) },
								});
							});
						}
						return true;
					},
					close: closeSpy,
				};
			},
			async fetch(options) {
				return { items: [{ id: "peer-1", path: options.path }] };
			},
		};
		(globalThis as Record<PropertyKey, unknown>)[RELAY_IPC_KEY] = bridge;

		const messages: MessageFrame[] = [];
		const statuses: StatusFrame[] = [];
		const states: ConnectionState[] = [];
		const conn = new RelayConnection(
			{ url: "https://pika.example", token: "tok" },
			{
				hello: () => HELLO,
				onMessage: (frame) => messages.push(frame),
				onStatus: (frame) => statuses.push(frame),
				onChange: (state) => states.push(state),
			},
		);

		conn.start();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(wsConstructed).toBe(0);
		expect(conn.online).toBe(true);
		expect(captured?.hello).toEqual(HELLO);

		const ack = await conn.request({ to: "peer-1", text: "ping over ipc", hops: 1 });
		expect(ack).toMatchObject({ type: "sent", id: "msg-42", status: "delivered" });
		expect(sentFrames.some((f) => f.type === "send" && f.text === "ping over ipc")).toBe(true);

		captured!.onFrame({
			type: "message",
			id: "in-1",
			from: { kind: "session", sessionId: "peer-1" },
			text: "hello back",
			urgent: false,
			hops: 1,
			sentAt: new Date().toISOString(),
		});
		expect(messages).toHaveLength(1);
		expect(messages[0]?.text).toBe("hello back");

		const fetched = await relayHttpFetch<{ items: { id: string; path: string }[] }>({
			url: "https://pika.example",
			token: "tok",
			path: "/api/relay/v1/sessions",
		});
		expect(fetched.items).toEqual([{ id: "peer-1", path: "/api/relay/v1/sessions" }]);

		conn.close();
		expect(closeSpy).toHaveBeenCalledTimes(1);
		expect(states.at(-1)).toEqual({ kind: "closed" });
		expect(wsConstructed).toBe(0);
	});
});
