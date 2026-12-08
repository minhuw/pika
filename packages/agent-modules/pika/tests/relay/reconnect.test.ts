import { expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { RelayConnection } from "../../relay/connection.ts";
import { timing } from "../../relay/protocol.ts";
import { FakeRelay, TOKEN } from "./support/relay-server.ts";
import { type NotedHarness, relayStatus, relaySuite, setCredentials, setReplies, sleep, waitFor, waitOnline } from "./support/runtime.ts";

const s = relaySuite({ beforeEach: () => { Object.assign(timing, { backoffBaseMs: 100, backoffMaxMs: 800 }); } });
const statusLine = async (h: NotedHarness) => (await h.note()).message.split("\n")[0];
const sendPings = async (id: string, count = 6) => { for (let i = 0; i < count; i++) { s.relay.send(id, { type: "ping", at: new Date().toISOString() }); await sleep(150); } };
const waitConn = (n: number, closedCode?: number) => waitFor(() => s.relay.connections.length === n && s.relay.connections[n - 1]!.welcomed && (closedCode === undefined || s.relay.connections[n - 2]!.closed?.code === closedCode), 5_000, `conn #${n}`);

it("schedules reconnects with doubling, jittered delays up to the maximum", async () => {
	const closed = await new FakeRelay().start();
	const url = closed.url;
	await closed.stop();
	const delays: number[] = [];
	const conn = new RelayConnection({ url, token: TOKEN }, { hello: () => { throw new Error("never connects"); }, onMessage() {}, onStatus() {}, onChange: (st) => { if (st.kind === "retrying") delays.push(st.at - Date.now()); } });
	conn.start();
	try { await waitFor(() => delays.length >= 6, 10_000, "six retries"); } finally { conn.close(); }
	const bases = [100, 200, 400, 800, 800, 800];
	for (const [i, d] of delays.slice(0, 6).entries()) {
		expect(d, `delay ${i + 1} of ${delays.join(", ")}`).toBeGreaterThanOrEqual(bases[i]! * (1 - timing.jitter) - 2);
		expect(d, `delay ${i + 1} of ${delays.join(", ")}`).toBeLessThanOrEqual(Math.min(800, bases[i]! * (1 + timing.jitter)) + 2);
	}
	expect(conn.state).toEqual({ kind: "closed" });
}, 20_000);

it("keeps reconnecting while the server refuses the hello with a transient code", async () => {
	s.relay.onHello = () => 1011;
	await s.open();
	await waitFor(() => s.relay.upgrades.length >= 4, 10_000, "four attempts");
});

it.each([
	{ code: 4401, reason: "the server revoked this device's token" }, { code: 4403, reason: "this session id belongs to another device" },
	{ code: 4409, reason: "this session is already online from another device" }, { code: 4410, reason: "another pi process took over this session" },
	{ code: 4503, reason: "relay was turned off on the server" },
])("stops after close code $code until /relay on or new credentials", async ({ code, reason }) => {
	let refuse = true;
	s.relay.onHello = () => refuse ? code : undefined;
	const h = await s.noted({ waitOnline: false });
	await waitFor(() => s.relay.connections.length === 1 && s.relay.connections[0]!.closed !== undefined, 5_000, "close");
	await sleep(600);
	expect([s.relay.upgrades.length, await statusLine(h)]).toEqual([1, `Relay is offline: ${reason} (close code ${code}); /relay on retries.`]);
	await h.ask("/relay on");
	await waitFor(() => s.relay.upgrades.length === 2 && s.relay.connections[1]?.closed !== undefined, 5_000, "second close");
	refuse = false;
	setCredentials(s.relay.url, { token: TOKEN });
	await sleep(300);
	expect(s.relay.upgrades).toHaveLength(2);
	s.relay.tokens.add("new-token");
	setCredentials(s.relay.url, { token: "new-token" });
	await waitOnline(s.relay, h.id);
	expect(s.relay.upgrades.at(-1)!.authorization).toBe("Bearer new-token");
});

it("keeps reconnecting after other close codes, such as 4429", async () => {
	s.relay.close((await s.online()).id, 4429);
	await waitConn(2);
});

it("stops after another pi process takes over the session, until /relay on takes it back", async () => {
	const a = await s.noted();
	await a.ask("save the session", "saved");
	const b = await s.noted({ waitOnline: false, sessionManager: SessionManager.open(a.session.sessionFile!, s.workspace.sessionDir) });
	expect(b.id).toBe(a.id);
	await waitConn(2, 4410);
	await sleep(600);
	const takenOver = "Relay is offline: another pi process took over this session (close code 4410); /relay on retries.";
	expect([s.relay.upgrades.length, await statusLine(a), await statusLine(b)]).toEqual([2, takenOver, "Relay is online as device laptop."]);
	setReplies(b, "b got it");
	await s.relay.pushAck(a.id, { text: "for whoever holds it" });
	expect([s.relay.connections[1]!.frames.filter((f) => f.type === "ack").length, a.sent.length, b.sent.length]).toEqual([1, 0, 1]);
	await a.ask("/relay on");
	await waitConn(3, 4410);
	await sleep(600);
	expect([s.relay.upgrades.length, await statusLine(b)]).toEqual([3, takenOver]);
});

it("keeps its own reconnect online when the abandoned socket later receives 4410", async () => {
	timing.deadAfterMs = 500;
	const h = await s.online();
	const first = s.relay.online(h.id)!;
	first.ws._socket.pause();
	await waitConn(2);
	expect(first.closed).toBeUndefined();
	first.ws._socket.resume();
	await waitFor(() => first.closed !== undefined, 5_000, "old socket close");
	await sendPings(h.id);
	expect([relayStatus(h.id), s.relay.online(h.id), s.relay.upgrades.length]).toEqual(["online", s.relay.connections[1], 2]);
});

it("answers ping with pong and treats a silent connection as dead", async () => {
	timing.deadAfterMs = 400;
	const h = await s.online();
	const first = s.relay.online(h.id)!;
	await sendPings(h.id);
	expect([first.frames.filter((f) => f.type === "pong").length, s.relay.connections.length]).toEqual([6, 1]);
	await waitFor(() => s.relay.connections.length === 2 && s.relay.connections[1]!.welcomed && first.closed !== undefined, 5_000, "dead reconnect");
});

it("stops when the server refuses the upgrade for the token", async () => {
	setCredentials(s.relay.url, { token: "unknown-token" });
	const h = await s.noted({ waitOnline: false });
	await waitFor(() => s.relay.sessionRequests.length === 1, 5_000, "token check");
	const attempts = s.relay.upgrades.length;
	await sleep(600);
	expect([s.relay.upgrades.length, s.relay.sessionRequests.length, await statusLine(h)]).toEqual([attempts, 1, "Relay is offline: the server rejected this device's token (HTTP 401); run /pika login again; /relay on retries."]);
});
