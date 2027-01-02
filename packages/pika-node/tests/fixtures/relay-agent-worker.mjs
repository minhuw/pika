/**
 * Worker fixture that runs the real Agent relay module's `createRoomManager` over the daemon's
 * `relay.http` IPC bridge. Used by the real-server `/api/node/relay/*` end-to-end test.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAgentHostContext } from "../../../agent-modules/host-context.ts";
import { createRoomManager } from "../../../agent-modules/pika/relay/rooms.ts";
import { createRelayState } from "../../../agent-modules/pika/relay/state.ts";

let init = null;
let rooms = null;
let leafId = null;
let callSeq = 0;
const pendingHttp = new Map();

function send(msg) {
	if (typeof process.send === "function" && process.connected) process.send(msg);
}

function reply(reqId, data) {
	send({ type: "command_reply", reqId, ok: true, data });
}

function buildRooms() {
	const host = createAgentHostContext({ config: { serverUrl: init.hostConfig?.serverUrl ?? "", exclude: [] } });
	host.daemon = {
		agentHttp: async () => ({ ok: false, status: 0, error: "unused", errorKind: "network" }),
		relay: {
			connect: () => ({ send: () => false, close: () => {} }),
			http: (options) =>
				new Promise((resolve) => {
					const callId = `rh-${++callSeq}`;
					pendingHttp.set(callId, resolve);
					send({ type: "relay.http", callId, options });
				}),
		},
	};
	const state = createRelayState(host);
	state.started = true;
	state.decided = true;
	state.sessionId = init.sessionId;
	state.ctx = {
		mode: "rpc",
		cwd: init.cwd,
		hasUI: false,
		sessionManager: { getCwd: () => init.cwd, getEntries: () => [] },
	};
	return createRoomManager(state);
}

async function handlePrompt(text, reqId) {
	try {
		if (text === "RELAY_ROOMS") {
			reply(reqId, { items: await rooms.relayRooms() });
			return;
		}
		if (text.startsWith("RELAY_JOIN ")) {
			const [, room, ...topic] = text.split(/\s+/);
			const detail = await rooms.updateRoomMembership(room, "join", topic.join(" ") || undefined);
			reply(reqId, detail);
			return;
		}
		if (text.startsWith("RELAY_LEAVE ")) {
			const room = text.slice("RELAY_LEAVE ".length).trim();
			reply(reqId, await rooms.updateRoomMembership(room, "leave"));
			return;
		}
		if (text.startsWith("RELAY_HISTORY ")) {
			const [, room, limitRaw, beforeRaw] = text.split(/\s+/);
			const limit = Number(limitRaw);
			const before = beforeRaw === undefined ? undefined : Number(beforeRaw);
			reply(reqId, await rooms.roomDetail(room, limit, 0, before));
			return;
		}
		reply(reqId, { text });
	} catch (error) {
		reply(reqId, { error: error instanceof Error ? error.message : String(error) });
	}
}

async function runBotScript() {
	const resultPath = process.env.PIKA_E2E_RELAY_RESULT;
	const triggerPath = process.env.PIKA_E2E_RELAY_TRIGGER;
	if (!resultPath || !triggerPath) return;
	let lastTrigger = null;
	for (;;) {
		if (!existsSync(triggerPath)) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			continue;
		}
		const trigger = readFileSync(triggerPath, "utf8");
		// The test rewrites the file: between truncate and write it is empty, which is no trigger.
		if (trigger === "" || trigger === lastTrigger) {
			await new Promise((resolve) => setTimeout(resolve, 25));
			continue;
		}
		lastTrigger = trigger;
		const result = {};
		const capture = async (name, fn) => {
			try {
				result[name] = await fn();
			} catch (error) {
				result[name] = { error: error instanceof Error ? error.message : String(error) };
			}
		};
		if (process.env.PIKA_E2E_RELAY_SCRIPT === "rooms") {
			await capture("rooms", async () => ({ items: await rooms.relayRooms() }));
		} else if (process.env.PIKA_E2E_RELAY_SCRIPT === "forged") {
			send({ type: "relay.connect", handleId: "rel-forged", hello: {} });
			send({ type: "relay.send", handleId: "rel-forged", frame: { type: "handoff", sessionId: init.sessionId } });
			send({ type: "relay.connect", handleId: "rel-state", hello: {} });
			send({
				type: "relay.send",
				handleId: "rel-state",
				frame: { type: "state", state: "busy", sessionId: "someone-else" },
			});
			result.forged = { sent: true };
		} else {
			await capture("rooms", async () => ({ items: await rooms.relayRooms() }));
			await capture("target", () => rooms.roomDetail("target", 10));
			await capture("other", () => rooms.roomDetail("other", 10));
			await capture("join", () => rooms.updateRoomMembership("bot-made", "join"));
		}
		writeFileSync(resultPath, JSON.stringify(result), "utf8");
	}
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "relay.http_reply") {
		const resolve = pendingHttp.get(msg.callId);
		if (resolve) {
			pendingHttp.delete(msg.callId);
			resolve(msg.response);
		}
		return;
	}
	if (msg.type === "init") {
		init = msg;
		mkdirSync(msg.sessionDir, { recursive: true });
		const sessionFile = join(msg.sessionDir, `${msg.sessionId}.jsonl`);
		writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: msg.sessionId, cwd: msg.cwd })}\n`, "utf8");
		rooms = buildRooms();
		send({
			type: "ready",
			sessionId: msg.sessionId,
			sessionFile,
			leafId,
			provider: "mock",
			model: "mock-1",
			thinking: "medium",
			tools: [],
			chdirDisabled: true,
		});
		if (process.env.PIKA_E2E_RELAY_TRIGGER && process.env.PIKA_E2E_RELAY_RESULT) void runBotScript();
		return;
	}
	if (msg.type === "command" && msg.command?.type === "prompt") {
		send({ type: "status", runState: "running", leafId });
		void handlePrompt(String(msg.command.message ?? ""), msg.reqId).finally(() => {
			send({ type: "status", runState: "idle", leafId });
		});
		return;
	}
	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" }, () => process.exit(0));
	}
});
