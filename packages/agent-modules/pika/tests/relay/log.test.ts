import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { RECEIVED_TYPE, timing } from "../../relay/protocol.ts";
import { formatRelayLog, type LogItem, logItems, SENT_TYPE } from "../../relay/viewer.ts";
import type { FakeRelay } from "./support/relay-server.ts";
import { Notes, queueToolCall as callTool, relaySuite, sleep, texts, waitFor, type Harness } from "./support/runtime.ts";

let relay: FakeRelay;
const { online } = relaySuite({ beforeEach: (s) => { relay = s.relay; } });

const sentData = (h: Harness) => h.session.sessionManager.getBranch().flatMap((entry) => entry.type === "custom" && entry.customType === SENT_TYPE ? [entry.data] : []);

it("records every message the server accepted as a relay-sent entry, from the tools and /relay send, and nothing for a failed one", async () => {
	const notes = new Notes();
	const a = await online({ ui: notes.context() });
	const b = await online();
	const target = b.session.sessionId;
	relay.recorded.add("offline-session");
	await a.session.prompt("/relay join ops");
	await b.session.prompt("/relay join ops");
	b.faux.setResponses([fauxAssistantMessage("joined")]);
	await b.session.prompt("join ops");
	b.faux.setResponses([fauxAssistantMessage("b got it"), fauxAssistantMessage("b saw the mention")]);

	callTool(a, "relay_send", { to: target, text: "Check the build", urgent: true, replyTo: "m-0" });
	await a.session.prompt("ask b");
	await waitFor(() => texts(b.session, "assistant").includes("b got it"), 5_000, "b's turn");
	callTool(a, "relay_send", { to: "offline-session", text: "later" });
	await a.session.prompt("queue one");
	callTool(a, "relay_room", { action: "send", room: "#ops", text: "status", mentions: [target] });
	await a.session.prompt("post");
	await waitFor(() => texts(b.session, "assistant").includes("b saw the mention"), 5_000, "b's mention turn");
	await a.session.prompt("/relay send offline-session from the user");
	expect(notes.last?.type).toBe("info");

	// Rejected, too large, and unanswered sends leave no entry.
	callTool(a, "relay_send", { to: "nobody", text: "hi" });
	await a.session.prompt("unknown");
	callTool(a, "relay_send", { to: target, text: "x".repeat(32 * 1024 + 1) });
	await a.session.prompt("too large");
	relay.onSend = () => "none";
	timing.sentTimeoutMs = 300;
	callTool(a, "relay_send", { to: target, text: "lost" });
	await a.session.prompt("timeout");
	relay.onSend = undefined;
	await a.session.prompt("/relay send nobody hi");
	expect(notes.last?.type).toBe("error");

	const at = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
	expect(sentData(a)).toEqual([
		{ id: "msg-1", to: target, label: "join ops on laptop · project", text: "Check the build", replyTo: "m-0", urgent: true, status: "delivered", at },
		{ id: "msg-2", to: "offline-session", label: "offline-session", text: "later", urgent: false, status: "queued", at },
		{ id: "msg-3", room: "ops", mentions: [target], text: "status", urgent: false, status: "delivered", at },
		{ id: "msg-4", to: "offline-session", label: "offline-session", text: "from the user", urgent: false, status: "queued", at },
	]);
	expect(a.session.messages.some((message) => (message as { customType?: string }).customType === SENT_TYPE)).toBe(false);
	expect(a.errors).toEqual([]);
}, 20_000);

it("/relay log works headlessly and reports empty branches", async () => {
	const notes = new Notes();
	const h = await online({ ui: notes.context() });
	await h.session.prompt("/relay log");
	expect(notes.last).toEqual({ type: "info", message: "No relay messages on this branch." });

	relay.recorded.add("peer");
	callTool(h, "relay_send", { to: "peer", text: "hello" });
	await h.session.prompt("send");
	await h.session.prompt("/relay log");
	expect(notes.last?.type).toBe("info");
	expect(notes.last?.message).toContain("Relay log (1 message):");
	expect(notes.last?.message).toContain("hello");

	// A message on another branch does not count.
	h.session.sessionManager.branch(h.session.sessionManager.getEntries()[0]!.id);
	await h.session.prompt("/relay log");
	expect(notes.last).toEqual({ type: "info", message: "No relay messages on this branch." });
});

it("/relay log includes incoming and sent messages with live status updates", async () => {
	const notes = new Notes();
	const a = await online({ ui: notes.context() });
	const id = a.session.sessionId;
	relay.recorded.add("offline-session");
	a.faux.setResponses([fauxAssistantMessage("on it")]);
	const received = relay.push(id, { text: "Please run the tests.\nThen report.", replyTo: "m-0" });
	await relay.waitForAck(id, received);
	await waitFor(() => texts(a.session, "assistant").includes("on it"), 5_000, "the turn");
	callTool(a, "relay_send", { to: "offline-session", text: "later" });
	await a.session.prompt("queue one");
	relay.send(id, { type: "status", id: "msg-2", status: "delivered", to: { sessionId: "offline-session" }, at: new Date().toISOString() });
	await sleep(100);

	await a.session.prompt("/relay log");
	expect(notes.last?.message).toContain("Relay log (2 messages):");
	expect(notes.last?.message).toContain("Please run the tests. Then report.");
	expect(notes.last?.message).toContain("delivered");
	expect(a.errors).toEqual([]);
});

describe("logItems & formatRelayLog", () => {
	const entry = (customType: string, data: unknown, timestamp = "2026-11-09T10:00:00.000Z"): SessionEntry =>
		({ type: "custom", customType, data, id: "e", parentId: null, timestamp }) as SessionEntry;

	it("reads received and sent entries in order, prefers a live status, and skips what it cannot read", () => {
		const items = logItems([
			entry(RECEIVED_TYPE, { id: "msg-1", from: { kind: "web" }, text: "hi\x1b[2J", urgent: true, room: "ops", at: "2026-11-09T10:01:00.000Z" }),
			{ type: "message", id: "m", parentId: null, timestamp: "", message: { role: "user", content: "x", timestamp: 0 } } as SessionEntry,
			entry("other", { text: "not relay" }),
			entry(SENT_TYPE, { id: "msg-2", to: "s-1", label: "Builder on laptop", text: "one", urgent: false, status: "queued", at: "2026-11-09T10:02:00.000Z" }),
			entry(SENT_TYPE, { id: "msg-3", room: "ops", mentions: ["s-1", "\x1b[2J"], text: "two", urgent: false, status: "delivered" }, "2026-11-09T10:03:00.000Z"),
			entry(SENT_TYPE, { id: "msg-4", to: "s-2", text: "three", status: "queued" }),
			entry(SENT_TYPE, { id: "msg-5", text: 42 }),
			entry(RECEIVED_TYPE, undefined),
		], (id) => id === "msg-2" ? "expired" : undefined);
		expect(items).toEqual<LogItem[]>([
			{ incoming: true, id: "msg-1", at: "2026-11-09T10:01:00.000Z", peer: "your user, from the pika web UI", room: "ops", urgent: true, text: "hi" },
			{ incoming: false, id: "msg-2", at: "2026-11-09T10:02:00.000Z", peer: "Builder on laptop", urgent: false, status: "expired", text: "one" },
			{ incoming: false, id: "msg-3", at: "2026-11-09T10:03:00.000Z", peer: "", room: "ops", mentions: ["s-1"], urgent: false, status: "delivered", text: "two" },
			{ incoming: false, id: "msg-4", at: "2026-11-09T10:00:00.000Z", peer: "s-2", urgent: false, status: "queued", text: "three" },
		]);
		const formatted = formatRelayLog(items);
		expect(formatted).toContain("← your user, from the pika web UI #ops");
		expect(formatted).toContain("→ Builder on laptop");
		expect(formatted).toContain("expired");
	});
});
