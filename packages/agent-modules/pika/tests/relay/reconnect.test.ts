import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { DaemonRelayConnectOptions, DaemonRelayIpcBridge } from "../../../host-context.ts";
import { type ConnectionState, RelayConnection } from "../../relay/connection.ts";
import { type HelloSession, RELAY_VERSION } from "../../relay/protocol.ts";
import { type NotedHarness, relayStatus, relaySuite, setReplies, sleep, waitFor, waitOnline } from "./support/runtime.ts";

const s = relaySuite();
const statusLine = async (h: NotedHarness) => (await h.note()).message.split("\n")[0];
const waitConn = (n: number, closedCode?: number) =>
	waitFor(
		() => s.relay.connections.length === n && s.relay.connections[n - 1]!.welcomed && (closedCode === undefined || s.relay.connections[n - 2]!.closed?.code === closedCode),
		5_000,
		`conn #${n}`,
	);

it("delegates reconnect/liveness to daemon: transitions to connecting on daemon offline and back online when daemon restores", async () => {
	let captured!: DaemonRelayConnectOptions;
	const states: ConnectionState[] = [];
	const bridge: DaemonRelayIpcBridge = {
		connect(options) {
			captured = options;
			return { send: () => true, close: () => {} };
		},
		http: async () => ({ ok: false, status: 404 }),
	};
	const hello: HelloSession = { id: "s-thin", cwd: "/tmp", project: "p", host: "h", state: "idle", relayVersion: RELAY_VERSION };
	const conn = new RelayConnection(bridge, { hello: () => hello, onMessage() {}, onStatus() {}, onChange: (st) => states.push(st) });
	conn.start();
	await sleep(10);
	captured.onFrame({ type: "welcome", device: "laptop", serverVersion: "0.4.0", limits: { ttlSeconds: 300, heartbeatSeconds: 20, maxTextBytes: 32 * 1024 } });
	expect(conn.online).toBe(true);
	captured.onState?.(false);
	expect([conn.online, conn.state.kind]).toEqual([false, "connecting"]);
	captured.onState?.(true);
	expect([conn.online, conn.state.kind]).toEqual([true, "online"]);
	conn.close();
	expect(conn.state).toEqual({ kind: "closed" });
});

it.each([
	{ code: 4401, reason: "the server revoked this device's token" }, { code: 4403, reason: "this session id belongs to another device" },
	{ code: 4409, reason: "this session is already online from another device" }, { code: 4410, reason: "another pi process took over this session" },
	{ code: 4503, reason: "relay was turned off on the server" },
])("stops after terminal close code $code until /relay on", async ({ code, reason }) => {
	let refuse = true;
	s.relay.onHello = () => refuse ? code : undefined;
	const h = await s.noted({ waitOnline: false });
	await waitFor(() => s.relay.connections.length === 1 && s.relay.connections[0]!.closed !== undefined, 5_000, "close");
	await sleep(150);
	expect([s.relay.upgrades.length, await statusLine(h)]).toEqual([1, `Relay is offline: ${reason} (close code ${code}); /relay on retries.`]);
	refuse = false;
	await h.ask("/relay on");
	await waitOnline(s.relay, h.id);
	expect(s.relay.upgrades).toHaveLength(2);
});

it("moves to connecting state on transient close codes (4429) without worker-side reconnect storm", async () => {
	const h = await s.online();
	s.relay.close(h.id, 4429);
	await sleep(150);
	expect(relayStatus(h.id)).toContain("4429");
	expect(s.relay.upgrades).toHaveLength(1);
});

it("stops after another pi process takes over the session, until /relay on takes it back", async () => {
	const a = await s.noted();
	await a.ask("save the session", "saved");
	const b = await s.noted({ waitOnline: false, sessionManager: SessionManager.open(a.session.sessionFile!, s.workspace.sessionDir) });
	expect(b.id).toBe(a.id);
	await waitConn(2, 4410);
	await sleep(150);
	const takenOver = "Relay is offline: another pi process took over this session (close code 4410); /relay on retries.";
	expect([s.relay.upgrades.length, await statusLine(a), await statusLine(b)]).toEqual([2, takenOver, "Relay is online as device laptop."]);
	setReplies(b, "b got it");
	await s.relay.pushAck(a.id, { text: "for whoever holds it" });
	expect([s.relay.connections[1]!.frames.filter((f) => f.type === "ack").length, a.sent.length, b.sent.length]).toEqual([1, 0, 1]);
	await a.ask("/relay on");
	await waitConn(3, 4410);
	await sleep(150);
	expect([s.relay.upgrades.length, await statusLine(b)]).toEqual([3, takenOver]);
});

it("answers ping with pong over the daemon relay IPC", async () => {
	const h = await s.online();
	const first = s.relay.online(h.id)!;
	for (let i = 0; i < 4; i++) {
		s.relay.send(h.id, { type: "ping", at: new Date().toISOString() });
		await sleep(20);
	}
	expect([first.frames.filter((f) => f.type === "pong").length, s.relay.connections.length]).toEqual([4, 1]);
});

it("stops cleanly when the server rejects auth (4401)", async () => {
	s.relay.authorized = false;
	const h = await s.noted({ waitOnline: false });
	await waitFor(() => s.relay.sessionRequests.length === 1, 5_000, "auth reject");
	await sleep(150);
	expect(await statusLine(h)).toContain("4401");
});
