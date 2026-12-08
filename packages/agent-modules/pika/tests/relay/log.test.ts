import { describe, expect, it } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { RECEIVED_TYPE, timing } from "../../relay/protocol.ts";
import { formatRelayLog, type LogItem, logItems, SENT_TYPE } from "../../relay/viewer.ts";
import { branchCustom, fakeEntries, relaySuite, runTool, setReplies, sleep, waitReply, type Harness } from "./support/runtime.ts";

const s = relaySuite();
const sentData = (h: Harness) => branchCustom(h, "custom", SENT_TYPE).map((e) => (e as { data: unknown }).data);

it("records every message the server accepted as a relay-sent entry, from the tools and /relay send, and nothing for a failed one", async () => {
	const [a, b] = [await s.noted(), await s.online()];
	s.relay.recorded.add("offline-session");
	for (const m of [a, b]) await m.ask("/relay join ops");
	await b.ask("join ops", "joined");
	setReplies(b, "b got it", "b saw the mention");
	await runTool(a, "relay_send", { to: b.id, text: "Check the build", urgent: true, replyTo: "m-0" }, "ask b");
	await waitReply(b, "b got it");
	await runTool(a, "relay_send", { to: "offline-session", text: "later" }, "queue one");
	await runTool(a, "relay_room", { action: "send", room: "#ops", text: "status", mentions: [b.id] }, "post");
	await waitReply(b, "b saw the mention");
	expect((await a.note("/relay send offline-session from the user")).type).toBe("info");
	await runTool(a, "relay_send", { to: "nobody", text: "hi" }, "unknown");
	await runTool(a, "relay_send", { to: b.id, text: "x".repeat(32 * 1024 + 1) }, "too large");
	s.relay.onSend = () => "none";
	timing.sentTimeoutMs = 300;
	await runTool(a, "relay_send", { to: b.id, text: "lost" }, "timeout");
	s.relay.onSend = undefined;
	expect((await a.note("/relay send nobody hi")).type).toBe("error");
	const at = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
	expect([sentData(a), a.session.messages.some((m) => (m as { customType?: string }).customType === SENT_TYPE)]).toEqual([[
		{ id: "msg-1", to: b.id, label: "join ops on laptop · project", text: "Check the build", replyTo: "m-0", urgent: true, status: "delivered", at },
		{ id: "msg-2", to: "offline-session", label: "offline-session", text: "later", urgent: false, status: "queued", at },
		{ id: "msg-3", room: "ops", mentions: [b.id], text: "status", urgent: false, status: "delivered", at },
		{ id: "msg-4", to: "offline-session", label: "offline-session", text: "from the user", urgent: false, status: "queued", at },
	], false]);
}, 20_000);

it("/relay log works headlessly and reports empty branches", async () => {
	const h = await s.noted();
	expect(await h.note("/relay log")).toEqual({ type: "info", message: "No relay messages on this branch." });
	s.relay.recorded.add("peer");
	await runTool(h, "relay_send", { to: "peer", text: "hello" }, "send");
	const note = await h.note("/relay log");
	h.session.sessionManager.branch(h.session.sessionManager.getEntries()[0]!.id);
	expect([note.type, note.message, note.message, await h.note("/relay log")]).toEqual([
		"info", expect.stringContaining("Relay log (1 message):"), expect.stringContaining("hello"), { type: "info", message: "No relay messages on this branch." },
	]);
});

it("/relay log includes incoming and sent messages with live status updates", async () => {
	const a = await s.noted();
	s.relay.recorded.add("offline-session");
	await s.pushReply(a, { text: "Please run the tests.\nThen report.", replyTo: "m-0" }, "on it");
	await runTool(a, "relay_send", { to: "offline-session", text: "later" }, "queue one");
	s.relay.send(a.id, { type: "status", id: "msg-2", status: "delivered", to: { sessionId: "offline-session" }, at: new Date().toISOString() });
	await sleep(100);
	const log = (await a.note("/relay log")).message;
	for (const part of ["Relay log (2 messages):", "Please run the tests. Then report.", "delivered"]) expect(log).toContain(part);
});

describe("logItems & formatRelayLog", () => {
	const entry = (customType: string, data: unknown, timestamp = "2026-11-09T10:00:00.000Z"): SessionEntry => ({ type: "custom", customType, data, id: "e", parentId: null, timestamp }) as SessionEntry;
	it("reads received and sent entries in order, prefers a live status, and skips what it cannot read", () => {
		const items = logItems([
			entry(RECEIVED_TYPE, { id: "msg-1", from: { kind: "web" }, text: "hi\x1b[2J", urgent: true, room: "ops", at: "2026-11-09T10:01:00.000Z" }),
			fakeEntries.user("x"), entry("other", { text: "not relay" }),
			entry(SENT_TYPE, { id: "msg-2", to: "s-1", label: "Builder on laptop", text: "one", urgent: false, status: "queued", at: "2026-11-09T10:02:00.000Z" }),
			entry(SENT_TYPE, { id: "msg-3", room: "ops", mentions: ["s-1", "\x1b[2J"], text: "two", urgent: false, status: "delivered" }, "2026-11-09T10:03:00.000Z"),
			entry(SENT_TYPE, { id: "msg-4", to: "s-2", text: "three", status: "queued" }), entry(SENT_TYPE, { id: "msg-5", text: 42 }), entry(RECEIVED_TYPE, undefined),
		], (id) => id === "msg-2" ? "expired" : undefined);
		expect(items).toEqual<LogItem[]>([
			{ incoming: true, id: "msg-1", at: "2026-11-09T10:01:00.000Z", peer: "your user, from the pika web UI", room: "ops", urgent: true, text: "hi" },
			{ incoming: false, id: "msg-2", at: "2026-11-09T10:02:00.000Z", peer: "Builder on laptop", urgent: false, status: "expired", text: "one" },
			{ incoming: false, id: "msg-3", at: "2026-11-09T10:03:00.000Z", peer: "", room: "ops", mentions: ["s-1"], urgent: false, status: "delivered", text: "two" },
			{ incoming: false, id: "msg-4", at: "2026-11-09T10:00:00.000Z", peer: "s-2", urgent: false, status: "queued", text: "three" },
		]);
		const formatted = formatRelayLog(items);
		for (const part of ["← your user, from the pika web UI #ops", "→ Builder on laptop", "expired"]) expect(formatted).toContain(part);
	});
});
