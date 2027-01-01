/**
 * Worker Relay channel frame allowlist: only session Relay frames may leave a worker.
 */
import { afterEach, describe, expect, it } from "vitest";
import { isAllowedWorkerRelayFrame, RelayV2Client, WORKER_RELAY_FRAME_TYPES } from "../src/relay.ts";
import { tempHome } from "./support.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()!();
});

function makeRelay() {
	const home = tempHome();
	cleanups.push(() => home.cleanup());
	const sent: Record<string, unknown>[] = [];
	const relay = new RelayV2Client({
		paths: home,
		getServer: () => ({ url: "https://pika.example", credential: `pkn_${"a".repeat(43)}` }),
		getCatalog: () => [],
		deliverMessage: async () => {},
		sendRaw: (frame) => {
			sent.push(frame);
			return true;
		},
	});
	cleanups.push(() => relay.stop());
	const bridge = relay.createWorkerBridge();
	const workerFrames: Record<string, unknown>[] = [];
	bridge.onConnect("agent-1", "sess-1", "h1", {}, (frame) => workerFrames.push(frame), () => {});
	return { bridge, sent, workerFrames, relay };
}

describe("worker relay frame allowlist", () => {
	it("forwards only session relay frame types and binds identity to the worker session", async () => {
		const { bridge, sent, relay } = makeRelay();
		expect([...WORKER_RELAY_FRAME_TYPES].sort()).toEqual(["ack", "pong", "send", "state"]);
		for (const type of ["send", "ack", "state", "pong"]) expect(isAllowedWorkerRelayFrame({ type })).toBe(true);
		for (const type of ["handoff", "hello", "agent.remove", "agent.upsert", "agent.sync", "session.upsert", "session.remove", "board_update", "room.join", "room.leave", "workspace.sync", "unknown", ""]) {
			expect(isAllowedWorkerRelayFrame({ type }), type).toBe(false);
		}
		expect([isAllowedWorkerRelayFrame(null), isAllowedWorkerRelayFrame([]), isAllowedWorkerRelayFrame("send"), isAllowedWorkerRelayFrame({})]).toEqual([false, false, false, false]);

		await relay.handleIncomingFrame({ type: "message", toSessionId: "sess-1", messageId: "m1", text: "hi" });
		bridge.onSend("h1", { type: "send", clientId: "c1", text: "hi", hops: 1, fromSessionId: "other", sessionId: "other" });
		bridge.onSend("h1", { type: "ack", id: "m1", sessionId: "other" });
		bridge.onSend("h1", { type: "state", state: "busy", sessionId: "other" });
		bridge.onSend("h1", { type: "pong", fromSessionId: "other" });
		expect(sent).toEqual([
			{ type: "send", clientId: "c1", text: "hi", hops: 1, fromSessionId: "sess-1" },
			{ type: "ack", sessionId: "sess-1", messageId: "m1" },
			{ type: "state", state: "busy", fromSessionId: "sess-1" },
			{ type: "pong", fromSessionId: "sess-1" },
		]);
		for (const frame of sent.filter((item) => item.type !== "ack")) expect(frame).not.toHaveProperty("sessionId");
	});

	it("refuses forged control and catalog frames loudly without forwarding them", () => {
		const { bridge, sent } = makeRelay();
		for (const frame of [
			{ type: "handoff", sessionId: "sess-1" },
			{ type: "agent.remove", agentId: "ag-1" },
			{ type: "session.upsert", sessions: [{ sessionId: "sess-1", rooms: ["#ws-x"] }] },
			{ type: "board_update", sessionId: "sess-1", cards: [] },
			{ type: "room.join", room: "ops", sessionId: "sess-1" },
			{ type: "hello", session: {} },
			{ type: "unknown" },
			{},
			null,
			"sess-1",
		]) {
			expect(() => bridge.onSend("h1", frame as Record<string, unknown>), JSON.stringify(frame)).toThrow(/refused worker relay frame/);
		}
		expect(sent).toEqual([]);
	});
});
