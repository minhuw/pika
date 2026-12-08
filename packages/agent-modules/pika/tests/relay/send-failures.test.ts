import { expect, it } from "vitest";
import { RelayConnection, RequestError } from "../../relay/connection.ts";
import { type HelloSession, RELAY_VERSION, timing } from "../../relay/protocol.ts";
import { TOKEN } from "./support/relay-server.ts";
import { queueToolCall, relaySuite, runTool, setReplies, sleep, statusLines, toolResults, waitFor, waitOnline } from "./support/runtime.ts";

const connections: RelayConnection[] = [];
const s = relaySuite({ beforeCleanup: () => { for (const c of connections.splice(0)) c.close(); } });
const pendingCount = (c: RelayConnection) => (c as unknown as { pending: Map<string, unknown> }).pending.size;
const makeConn = (hello: () => HelloSession) => { const c = new RelayConnection({ url: s.relay.url, token: TOKEN }, { hello, onMessage() {}, onStatus() {}, onChange() {} }); connections.push(c); return c; };
const connect = async (id = "bare-session") => { const c = makeConn(() => ({ id, cwd: "/tmp", project: "project", host: "host", state: "idle", relayVersion: RELAY_VERSION })); c.start(); await waitFor(() => c.online, 5_000, "online"); return c; };

it("records a message whose connection closed before the server answered as unknown", async () => {
	const a = await s.online();
	s.relay.recorded.add("peer");
	s.relay.onSend = (_f, c) => (c.ws.terminate(), "none");
	expect(await runTool(a, "relay_send", { to: "peer", text: "dropped" }, "send")).toEqual({ text: "relay_send failed: the relay connection closed before the server answered; the message may or may not have been accepted.", isError: true });
	s.relay.onSend = undefined;
	await waitOnline(s.relay, a.id);
	s.relay.onSend = () => "none";
	timing.sentTimeoutMs = 200;
	expect((await runTool(a, "relay_room", { action: "send", room: "ops", text: "late" }, "post")).isError).toBe(true);
	await runTool(a, "relay_status", {}, "status");
	expect(statusLines(a)).toEqual(['(no id) to room #ops: unknown (timeout): "late"', '(no id) to pi session peer: unknown (closed): "dropped"']);
});

it("rejects a request at once and leaves nothing pending when the connection is not online", async () => {
	const c = makeConn(() => { throw new Error("never connects"); });
	const error = await c.request({ to: "peer", text: "hi", hops: 1 }).catch((e: unknown) => e);
	expect([error instanceof RequestError, pendingCount(c)]).toEqual([true, 0]);
	expect(error).toMatchObject({ outcome: "unsent", code: "not_online", message: "the relay connection is not online" });
});

it("rejects promptly when the signal aborts, clearing the pending entry and its timer", async () => {
	const c = await connect();
	s.relay.onSend = () => "none";
	timing.sentTimeoutMs = 10_000;
	const controller = new AbortController();
	const request = c.request({ to: "peer", text: "hi", hops: 1 }, controller.signal);
	await waitFor(() => s.relay.frames("bare-session", "send").length === 1, 5_000, "send frame");
	expect(pendingCount(c)).toBe(1);
	const started = Date.now();
	controller.abort();
	expect([await request.catch((e: unknown) => e), Date.now() - started < 500, pendingCount(c)]).toEqual([expect.objectContaining({ outcome: "unknown", code: "cancelled" }), true, 0]);
	expect([await c.request({ to: "peer", text: "never", hops: 1 }, AbortSignal.abort()).catch((e: unknown) => e), s.relay.frames("bare-session", "send").length, pendingCount(c)])
		.toEqual([expect.objectContaining({ outcome: "unsent", code: "cancelled" }), 1, 0]);
	s.relay.onSend = undefined;
	s.relay.recorded.add("peer");
	const later = new AbortController();
	expect(await c.request({ to: "peer", text: "ok", hops: 1 }, later.signal)).toMatchObject({ status: "queued" });
	later.abort();
	expect(pendingCount(c)).toBe(0);
});

it("records an aborted relay_send as unknown (cancelled) without waiting for the sent timeout", async () => {
	const a = await s.online();
	timing.sentTimeoutMs = 10_000;
	s.relay.onSend = () => "none";
	queueToolCall(a, "relay_send", { to: "peer", text: "abandoned" });
	const prompt = a.ask("send");
	await waitFor(() => s.relay.frames(a.id, "send").length === 1, 5_000, "send frame");
	const started = Date.now();
	await a.session.abort();
	await prompt;
	await waitFor(() => toolResults(a, "relay_send").length === 1, 2_000, "tool result");
	expect([Date.now() - started < 2_000, toolResults(a, "relay_send")[0]]).toEqual([
		true, { text: "relay_send failed: the send was cancelled before the server answered; the message may or may not have been accepted.", isError: true },
	]);
	setReplies(a);
	await runTool(a, "relay_status", {}, "status");
	await sleep(50);
	expect(statusLines(a)).toEqual(['(no id) to pi session peer: unknown (cancelled): "abandoned"']);
});
