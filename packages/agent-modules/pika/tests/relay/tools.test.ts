import { expect, it } from "vitest";
import { NOTICE_TYPE, timing, UNANSWERED } from "../../relay/protocol.ts";
import type { FakeRelay } from "./support/relay-server.ts";
import { appendReplies, type Harness, queueToolCall, relaySuite, runTool, setReplies, sleep, statusLines, type ToolArgs, toolResults, waitFor, waitReply } from "./support/runtime.ts";

const ANSWER_HINT = "Any answer arrives as a new [relay] message after your current turn ends, never during it: do not sleep or poll for it. End your turn now, telling your user what you are waiting for if that helps.";
const s = relaySuite();
const send = (h: Harness, args: ToolArgs, p = "send", after?: string) => runTool(h, "relay_send", args, p, after);
const room = (h: Harness, args: ToolArgs, p = "room") => runTool(h, "relay_room", args, p);
const list = (h: Harness, args: ToolArgs, p = "list") => runTool(h, "relay_list", args, p);

it("lists the other online sessions, with filters", async () => {
	const [a, b] = [await s.online(), await s.online()];
	await b.ask("Review the parser", "b ready");
	const line = new RegExp(`^${b.id} · laptop · project project · "Review the parser" · idle · relay-test/test · online \\d+s$`);
	expect([(await list(a, {}, "who is online?")).text.split("\n"), (await list(a, { query: "PARSER", project: "project", device: "laptop" }, "find parser")).text.split("\n"), await list(a, { device: "desktop" }, "desktop?"), s.relay.sessionRequests.length > 0]).toEqual([
		["1 online pi session:", expect.stringMatching(line)], ["1 online pi session matching:", expect.stringMatching(line)], { text: "No other pi session is online that matches.", isError: false }, true,
	]);
});

it("shows each device by its name, and filters by the device name or id, ignoring case", async () => {
	s.relay.device = "7f9c2ba4-e88f-4a1b-9a3c-0d2f6e1b5c47"; s.relay.deviceName = "Minhu's MacBook Pro";
	const [a, b] = [await s.online(), await s.online()];
	const [all, byName, byId, partial] = [await list(a, {}, "all"), await list(a, { device: "minhu's macbook PRO" }, "by name"), await list(a, { device: "7F9C2BA4-E88F-4A1B-9A3C-0D2F6E1B5C47" }, "by id"), await list(a, { device: "Minhu" }, "partial")];
	const line = new RegExp(`^${b.id} · Minhu's MacBook Pro · project project · untitled · idle · relay-test/test · online \\d+s$`);
	setReplies(b, "b got it");
	const sent = await send(a, { to: b.id, text: "hello" });
	await waitReply(b, "b got it");
	expect([all.text.split("\n")[1], byName.text.split("\n"), byId.text.split("\n"), partial, sent.text, (b.session.messages.find((m) => m.role === "custom") as { content: string } | undefined)?.content.split("\n")[0]]).toEqual([
		expect.stringMatching(line), ["1 online pi session matching:", expect.stringMatching(line)], ["1 online pi session matching:", expect.stringMatching(line)],
		{ text: "No other pi session is online that matches.", isError: false }, expect.stringMatching(new RegExp(`^Delivered message msg-1 to pi session ${b.id} on Minhu's MacBook Pro\\. `)),
		`[relay] Message msg-1 from pi session ${a.id} ("all") on Minhu's MacBook Pro, project project:`,
	]);
});

it("reports every outcome of relay_send and keeps them for relay_status", async () => {
	const [a, b] = [await s.online(), await s.online()];
	s.relay.recorded.add("offline-session");
	timing.sentTimeoutMs = 300;
	setReplies(b, "b got it");
	expect(await send(a, { to: b.id, text: "Can you check the build?" }, "ask b", "asked b")).toEqual({ text: `Delivered message msg-1 to pi session ${b.id} on laptop. ${ANSWER_HINT}`, isError: false });
	await waitReply(b, "b got it");
	expect(await send(a, { to: "offline-session", text: "later" }, "queue one")).toEqual({ text: `Queued message msg-2 for pi session offline-session: it has not been delivered yet. If it is not delivered within 5 minutes it is dropped and you will get a notice. ${ANSWER_HINT}`, isError: false });
	for (const [args, prompt, onSend, text] of [
		[{ to: "nobody", text: "hi" }, "unknown", undefined, "relay rejected the message (unknown_session): no online or recorded pi session has that name or id; call relay_list for the online sessions."],
		[{ to: a.id, text: "me" }, "self", undefined, "relay rejected the message (self): that is this session's own name or id."],
		[{ to: b.id, text: "spam" }, "rate", () => ({ status: "rejected", reason: "rate_limited" }), "relay rejected the message (rate_limited): this session sent too many messages in the last minute; wait before sending more."],
		[{ to: b.id, text: "lost" }, "timeout", () => "none", "relay_send failed: the server did not answer within 1 s; the message may or may not have been accepted."],
		[{ to: b.id, text: "x".repeat(32 * 1024 + 1) }, "too large", undefined, "relay rejected the message (too_large): the text is 32769 bytes, and the limit is 32768."],
	] as [ToolArgs, string, FakeRelay["onSend"], string][]) { s.relay.onSend = onSend; expect(await send(a, args, prompt)).toEqual({ text, isError: true }); }
	s.relay.onSend = undefined;
	await runTool(a, "relay_status", {}, "status");
	expect([statusLines(a), (await runTool(a, "relay_status", { id: "msg-2" }, "status of one")).text]).toEqual([
		[`(no id) to pi session ${b.id}: rejected (too_large): "${"x".repeat(59)}…"`, `(no id) to pi session ${b.id}: unknown (timeout): "lost"`, `(no id) to pi session ${b.id}: rejected (rate_limited): "spam"`, `(no id) to pi session ${a.id}: rejected (self): "me"`, '(no id) to pi session nobody: rejected (unknown_session): "hi"', 'msg-2 to pi session offline-session: queued: "later"', `msg-1 to pi session ${b.id} on laptop: delivered: "Can you check the build?"`],
		expect.stringMatching(/^msg-2 to pi session offline-session: queued, sent \d+s ago: "later"$/),
	]);
}, 20_000);

it("explains that relay_send needs a connection", async () => {
	const a = await s.noted();
	await a.ask("/relay off");
	expect([await send(a, { to: "someone", text: "hi" }), await list(a, {})]).toEqual([
		{ text: "This session is not connected to pika relay: relay is off for this session (/relay off); /relay on reconnects it.", isError: true },
		{ text: "relay is offline in this session: relay is off for this session (/relay off); /relay on reconnects it", isError: true },
	]);
});

it("wakes the sender with a notice when a message expires, and records delivery silently", async () => {
	const a = await s.online();
	s.relay.recorded.add("offline-session");
	await send(a, { to: "offline-session", text: "first" }, "send one");
	await send(a, { to: "offline-session", text: "second" }, "send two");
	const before = a.sent.length;
	const to: Record<string, string> = { sessionId: "offline-session", device: "desktop", name: "Docs" };
	const sendStatus = (msgId: string, status: string, target = to) => s.relay.send(a.id, { type: "status", id: msgId, status, to: target, at: new Date().toISOString() });
	sendStatus("msg-1", "delivered");
	await sleep(300);
	expect(a.sent.length).toBe(before);
	appendReplies(a, "noted the expiry");
	sendStatus("msg-2", "expired");
	await waitReply(a, "noted the expiry");
	sendStatus("msg-2", "expired", { sessionId: "offline-session" });
	await sleep(300);
	await runTool(a, "relay_status", {}, "status");
	expect([a.sent.slice(before), statusLines(a)]).toEqual([
		[{ message: { customType: NOTICE_TYPE, display: true, content: `[relay] Your message msg-2 to pi session offline-session ("Docs") on desktop expired: it was not delivered within 5 minutes and was dropped.\n\n${UNANSWERED}`, details: expect.objectContaining({ id: "msg-2", status: "expired" }) }, options: { deliverAs: "steer", triggerTurn: true } }],
		['msg-2 to pi session offline-session ("Docs") on desktop: expired: "second"', 'msg-1 to pi session offline-session ("Docs") on desktop: delivered: "first"'],
	]);
});

it("counts hops as informational metadata: user turns send 1 and relay turns send one more, without a chain limit", async () => {
	const a = await s.noted();
	s.relay.recorded.add("peer");
	const hops = () => s.relay.frames(a.id, "send").map((f) => f.hops);
	const pushHop = async (msgId: string, inHops: number, args: ToolArgs, count: number) => {
		queueToolCall(a, "relay_send", args);
		s.relay.push(a.id, { id: msgId, hops: inHops, from: { kind: "session", sessionId: "peer", device: "desktop" } });
		await waitFor(() => hops().length === count && !a.session.isStreaming, 5_000, msgId);
	};
	await send(a, { to: "peer", text: "from the user's turn" }, "tell the peer");
	expect(hops()).toEqual([1]);
	await pushHop("m-3", 3, { to: "peer", text: "answer", replyTo: "m-3" }, 2);
	expect([hops(), s.relay.frames(a.id, "send")[1]]).toEqual([[1, 4], expect.objectContaining({ replyTo: "m-3" })]);
	await pushHop("m-4", 1, { to: "peer", text: "again" }, 3);
	expect(hops()).toEqual([1, 4, 4]);
	await send(a, { to: "peer", text: "user again" }, "tell the peer again");
	expect([await a.note("/relay send peer hello from the user"), hops()]).toEqual([{ type: "info", message: expect.stringMatching(/^Queued message msg-\d+ for pi session peer: /) }, [1, 4, 4, 1, 1]]);
	await pushHop("m-128", 128, { to: "peer", text: "past the former default" }, 6);
	expect([hops().at(-1), s.relay.routed.at(-1), toolResults(a, "relay_send").at(-1)]).toEqual([129, expect.objectContaining({ to: "peer", text: "past the former default", hops: 129 }), { isError: false, text: expect.stringMatching(/^Queued message msg-\d+ for pi session peer: /) }]);
});

it("supports explicit chatrooms: only @mentioned members wake up, and any agent can read history via relay_room", async () => {
	const [a, b, c] = [await s.online(), await s.online(), await s.online()];
	await a.ask("/relay join #auth-sync Coordinate token changes");
	for (const m of [b, c]) await m.ask("/relay join auth-sync");
	expect((await send(a, { room: "auth-sync", text: "Started backend migration." }, "post status")).text).toContain("Posted message msg-1 to room #auth-sync (recorded in room history (no @mentions notified)).");
	await sleep(150);
	expect([b.sent.length, c.sent.length]).toEqual([0, 0]);
	setReplies(b, "b saw mention");
	expect((await send(a, { room: "auth-sync", text: "Please review the schema.", mentions: [b.id] }, "mention b")).text).toContain(`notified pi session ${b.id}`);
	await waitReply(b, "b saw mention");
	const history = (await room(c, { action: "history", room: "auth-sync" }, "read room history")).text;
	expect(c.sent).toHaveLength(0);
	for (const part of ["#auth-sync — Coordinate token changes · 2 msgs", "Started backend migration.", "Please review the schema."]) expect(history).toContain(part);
});

it("pages room history with before/limit and keeps hasMore and nextBefore in relay_room results", async () => {
	const a = await s.online();
	await a.ask("/relay join ops");
	for (let n = 1; n <= 5; n++) await room(a, { action: "send", room: "ops", text: `note ${n}` }, `post ${n}`);
	const detailOf = (message: unknown) => ((message as { details?: { detail?: { hasMore?: boolean; nextBefore?: number } } }).details?.detail ?? {});
	const lastToolDetails = () => detailOf(a.session.messages.filter((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "relay_room").at(-1));
	const first = await room(a, { action: "history", room: "ops", limit: 2 }, "history page 1");
	const firstDetail = lastToolDetails();
	expect([firstDetail.hasMore, firstDetail.nextBefore, first.text.split("\n").at(-1)]).toEqual([
		true, 4, 'More messages are kept: call relay_room with action "history", room "ops", and before 4 to read the previous page.',
	]);
	const second = await room(a, { action: "history", room: "ops", limit: 2, before: 4 }, "history page 2");
	const secondDetail = lastToolDetails();
	expect([secondDetail.hasMore, secondDetail.nextBefore, second.text.includes("note 2"), second.text.includes("note 3"), second.text.includes("note 4")]).toEqual([true, 2, true, true, false]);
	const third = await room(a, { action: "history", room: "ops", limit: 2, before: 2 }, "history page 3");
	const thirdDetail = lastToolDetails();
	expect([thirdDetail.hasMore, thirdDetail.nextBefore, third.text.includes("note 1"), third.text.includes("before")]).toEqual([false, undefined, true, false]);
});

it("rejects limit=0 and passes before=0 through to the history request", async () => {
	const a = await s.online();
	await a.ask("/relay join ops");
	const zeroLimit = await room(a, { action: "history", room: "ops", limit: 0 }, "zero limit");
	expect([zeroLimit.isError, zeroLimit.text]).toEqual([true, expect.stringContaining("limit")]);
	const ok = await room(a, { action: "history", room: "ops", limit: 5, before: 0 }, "zero before");
	expect(ok.isError).toBe(false);
	expect(s.relay.httpRequests.at(-1)?.path).toContain("before=0");
});

it("reports a malformed room list or session list as an error instead of an empty list", async () => {
	const a = await s.online();
	const original = s.relay.handleHttp.bind(s.relay);
	s.relay.handleHttp = ((options) => {
		const path = String(options.path ?? "");
		if (path === "/api/node/relay/rooms") return { ok: true, status: 200, data: { items: "not-an-array" } };
		if (path === "/api/node/relay/sessions") return { ok: true, status: 200, data: {} };
		if (path.startsWith("/api/node/relay/rooms/ops")) return { ok: true, status: 200, data: { room: { name: "ops" } } };
		return original(options);
	}) as typeof s.relay.handleHttp;
	try {
		const rooms = await room(a, { action: "list" }, "bad rooms");
		expect([rooms.isError, rooms.text]).toEqual([true, expect.stringContaining("malformed")]);
		const listResult = await list(a, {}, "bad sessions");
		expect([listResult.isError, listResult.text]).toEqual([true, expect.stringContaining("malformed")]);
		const history = await room(a, { action: "history", room: "ops" }, "bad history");
		expect([history.isError, history.text]).toEqual([true, expect.stringContaining("malformed")]);
	} finally {
		s.relay.handleHttp = original;
	}
});

it("reads a room whose name contains two dots", async () => {
	const a = await s.online();
	await a.ask("/relay join a..b");
	const hist = await room(a, { action: "history", room: "a..b" }, "dotted room");
	expect([hist.isError, hist.text]).toEqual([false, expect.stringContaining("#a..b")]);
});

it("refuses to create rooms named . or ..", async () => {
	const a = await s.noted();
	const before = s.relay.httpRequests.length;
	const results = [await a.note("/relay join ."), await a.note("/relay join ..")];
	expect(results).toEqual([
		{ type: "error", message: "room names `.` and `..` are not allowed" },
		{ type: "error", message: "room names `.` and `..` are not allowed" },
	]);
	expect([s.relay.rooms.has("."), s.relay.rooms.has(".."), s.relay.httpRequests.length]).toEqual([false, false, before]);
});

it("gives the model no way to join or leave a room: relay_room only lists, reads, and sends", async () => {
	const a = await s.online();
	const props = (a.session.extensionRunner.getToolDefinition("relay_room")!.parameters as { properties: Record<string, { anyOf?: { const: string }[] }> }).properties;
	expect([props.action!.anyOf!.map((o) => o.const), props.topic, (await room(a, { action: "join", room: "ops" }, "join ops")).isError, s.relay.rooms.size, await room(a, { action: "list" }, "list rooms")]).toEqual([["list", "history", "send"], undefined, true, 0, { text: "No active chatrooms; your user creates them with /relay join.", isError: false }]);
});

it("refuses a post to an unknown room or to a room this session is not a member of, and the server keeps nothing", async () => {
	const [a, b] = [await s.online(), await s.online()];
	s.relay.addRoom("ops", [b.id]);
	expect([await room(a, { action: "send", room: "nowhere", text: "hello" }, "nowhere"), await send(a, { room: "ops", text: "hello @all" }, "ops")]).toEqual([
		{ text: "relay rejected the message (unknown_room): no such chatroom; your user creates rooms with /relay join.", isError: true },
		{ text: "relay rejected the message (not_member): this session is not a member of that room; only your user can add it, with /relay join <room>.", isError: true },
	]);
	await runTool(a, "relay_status", {}, "status");
	await sleep(150);
	expect([s.relay.rooms.has("nowhere"), [...s.relay.rooms.get("ops")!.members], s.relay.rooms.get("ops")!.messages, statusLines(a), b.sent.length]).toEqual([false, [b.id], [], ['(no id) to room #ops: rejected (not_member): "hello @all"', '(no id) to room #nowhere: rejected (unknown_room): "hello"'], 0]);
});

it("says which mentions reached nobody, and never adds a session it mentions to the room", async () => {
	const [a, b, c] = [await s.online(), await s.online(), await s.online()];
	for (const m of [a, b]) await m.ask("/relay join ops");
	setReplies(b, "b saw the mention");
	const posted = await room(a, { action: "send", room: "ops", text: "@ghost please look", mentions: [b.id, c.id] }, "post");
	await waitReply(b, "b saw the mention");
	await sleep(150);
	appendReplies(b, "b saw the thanks");
	const thanked = await room(a, { action: "send", room: "ops", text: "thanks @all", mentions: [a.id] }, "thank");
	await waitReply(b, "b saw the thanks");
	expect([posted.isError, posted.text, posted.text, c.sent.length, [...s.relay.rooms.get("ops")!.members].sort(), thanked.text.includes("reached nobody")]).toEqual([
		false, expect.stringContaining(`notified pi session ${b.id}`), expect.stringContaining(`). Mentions that reached nobody (not members): ${c.id}, ghost. ${ANSWER_HINT}`), 0, [a.id, b.id].sort(), false,
	]);
});

it("treats blank or zero placeholder optional arguments as omitted across relay tools", async () => {
	const [a, b] = [await s.online(), await s.online()];
	for (const m of [a, b]) await m.ask("/relay join ops");
	setReplies(b, "b got direct");
	expect(await send(a, { to: b.id, room: "", replyTo: "  ", mentions: [""], urgent: false, text: "direct handoff" }, "direct")).toEqual({ text: `Delivered message msg-1 to pi session ${b.id} on laptop. ${ANSWER_HINT}`, isError: false });
	const frame = s.relay.frames(a.id, "send")[0];
	expect(frame).toMatchObject({ to: b.id, text: "direct handoff", hops: 1 });
	for (const k of ["room", "replyTo", "mentions"]) expect(frame).not.toHaveProperty(k);
	await waitReply(b, "b got direct");
	const viaTo = await send(a, { to: "#ops", room: "   ", replyTo: "", mentions: [], urgent: false, text: "room via to" }, "room via to");
	const before = s.relay.frames(a.id, "send").length;
	const blank = await send(a, { to: "  ", room: " # ", text: "nowhere" }, "blank");
	const hist = await room(b, { action: "history", room: "ops", after: 0, mentions: [], replyTo: "", text: "", urgent: false }, "history");
	expect([viaTo.isError, viaTo.text, blank, s.relay.frames(a.id, "send").length, hist.isError, hist.text, (await list(a, { device: " ", project: "", query: " " })).text.split("\n")[0], (await runTool(a, "relay_status", { id: " " }, "status")).text]).toEqual([
		false, expect.stringContaining("Posted message msg-2 to room #ops"), { text: "relay_send requires either `to` (a name or session id) or `room` (a chatroom name).", isError: true },
		before, false, expect.stringContaining("room via to"), "1 online pi session:", expect.stringContaining("msg-2 to room #ops: delivered"),
	]);
});
