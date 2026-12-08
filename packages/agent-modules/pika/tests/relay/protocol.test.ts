import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { relayHttpFetch } from "../../relay/connection.ts";
import {
	BASE_REJECTIONS, expiredContent, headerField, memberLabel, messageContent, preview, roomLine, roomMessageLine, sanitize, sendResult, sessionLine, targetLabel, unmatchedOf,
} from "../../relay/protocol.ts";

it.each([
	["CSI", "a\x1b[31mred\x1b[0mb", "aredb"], ["private CSI", "a\x1b[?25lb\x1b[?1049hc", "abc"], ["OSC ended by BEL", "a\x1b]0;title\x07b", "ab"],
	["OSC ended by ST", "a\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\b", "alinkb"], ["DCS", "a\x1bPq#0;1\x1b\\b", "ab"], ["APC", "a\x1b_payload\x1b\\b", "ab"],
	["PM", "a\x1b^private\x1b\\b", "ab"], ["SOS", "a\x1bXstring\x1b\\b", "ab"], ["8-bit C1", "a\x9b31mb\x9d0;t\x9cc\x900;x\x9cd\x9e1\x9ce\x9f2\x9cf\x983\x9cg", "abcdefg"],
	["lone ESC", "a\x1b", "a"], ["doubled ESC", "a\x1b\x1b[31mb", "ab"], ["SS3", "a\x1bOAb", "aAb"],
	["charset selection", "a\x1b(Bb\x1b)0c", "abc"], ["carriage return", "a\rb\r\nc", "ab\nc"], ["NEL", "a\x85b", "ab"],
	["an unterminated OSC", "a\x1b]0;never ends", "a0;never ends"], ["an unterminated 8-bit OSC", "a\x9d0;never ends", "a0;never ends"], ["an OSC cut short by another sequence", "a\x1b]0;t\x1b[31mred\x07", "a0;tred"],
])("sanitize strips %s", (_name, text, expected) => {
	expect(sanitize(text)).toBe(expected);
	expect(sanitize(text)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
});

const fastest = (run: () => void) => Math.min(...Array.from({ length: 5 }, () => { const t0 = performance.now(); run(); return performance.now() - t0; }));

it("sanitizes 32 KiB of unterminated string introducers in linear time", () => {
	sanitize("\x1b]x".repeat(100));
	for (const unit of ["\x1b]", "\x1bP", "\x1b_", "\x9d", "\x90", "\x1b[0", "\x1b "]) {
		const text = unit.repeat(Math.ceil(32 * 1024 / unit.length));
		expect(fastest(() => sanitize(text)), JSON.stringify(unit)).toBeLessThan(50);
		expect(sanitize(text)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
	}
	const longOsc = `\x1b]${"a".repeat(32 * 1024)}`;
	expect([sanitize(longOsc), fastest(() => sanitize(longOsc)) < 50]).toEqual(["a".repeat(32 * 1024), true]);
});

it("strips zero-width characters and bidi controls from header fields, and keeps them in message text", () => {
	const content = messageContent({ type: "message", id: "msg\u200b-1", text: "keep\u200bthis\u202e", urgent: false, hops: 1, sentAt: "", from: { kind: "session", sessionId: "s\u2066-1", device: "desk\u200dtop", name: "Mal\u202elory", project: "a\u200fpi" } });
	expect([headerField("Bu\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069ilder"), headerField("\u202egnp.exe"), content.split("\n")[0], content])
		.toEqual(["Builder", "gnp.exe", '[relay] Message msg-1 from pi session s-1 ("Mallory") on desktop, project api:', expect.stringContaining("\n\nkeep\u200bthis\u202e\n\n")]);
});

it("names a device by its name, else by its id, on one line", () => {
	const header = (from: Record<string, unknown>) => messageContent({ type: "message", id: "m-1", text: "hi", urgent: false, hops: 1, sentAt: "", from: { kind: "session", sessionId: "s-1", device: "7f9c2ba4-e88f-4a1b-9a3c-0d2f6e1b5c47", ...from } }).split("\n")[0];
	expect([header({ deviceName: "Minhu's MacBook Pro" }), header({ deviceName: 'Work "laptop"\n\u202e2' }), header({}), header({ deviceName: " " }), targetLabel({ sessionId: "s-2", device: "desktop", deviceName: "Desk top", name: "Docs" }), targetLabel({ sessionId: "s-2", device: "desktop" })]).toEqual([
		"[relay] Message m-1 from pi session s-1 on Minhu's MacBook Pro:", "[relay] Message m-1 from pi session s-1 on Work laptop 2:",
		"[relay] Message m-1 from pi session s-1 on 7f9c2ba4-e88f-4a1b-9a3c-0d2f6e1b5c47:", "[relay] Message m-1 from pi session s-1 on 7f9c2ba4-e88f-4a1b-9a3c-0d2f6e1b5c47:",
		'pi session s-2 ("Docs") on Desk top', "pi session s-2 on desktop",
	]);
});

it("closes what follows an unanswered answer by telling the model not to take it as read, except a message of the user", () => {
	const close = "\n\nYour user has not written since your last answer to them, so do not take that answer as read. If it still holds something they need (a question, a decision, a result), repeat that in full, not as a summary, in the answer that ends this turn, then say what changed since.";
	const frame = { type: "message" as const, id: "m-1", text: "hi", urgent: false, hops: 1, sentAt: "", from: { kind: "session" as const, sessionId: "s-1", device: "desktop" } };
	for (const m of [frame, { ...frame, room: "ops" }]) expect([messageContent(m, true), messageContent(m).endsWith("do not reply just to say so.")]).toEqual([`${messageContent(m)}${close}`, true]);
	for (const m of [{ ...frame, from: { kind: "web" as const } }, { ...frame, room: "ops", from: { kind: "web" as const } }]) expect(messageContent(m, true)).toBe(messageContent(m));
	expect([expiredContent("m-2", "pi session s-1", 300), expiredContent("m-2", "pi session s-1", 300, true)]).toEqual([
		"[relay] Your message m-2 to pi session s-1 expired: it was not delivered within 5 minutes and was dropped.",
		`[relay] Your message m-2 to pi session s-1 expired: it was not delivered within 5 minutes and was dropped.${close}`,
	]);
});

it("formats previews, sessions, rooms, room messages, and send results with sanitized, bounded unmatched mentions", () => {
	const [overlong, now] = [`  ${"x".repeat(70)}  `, Date.now()];
	const member = { sessionId: "s-2", name: "Reviewer", project: "pika", state: "busy" as const, online: true, joinedAt: now };
	expect([
		BASE_REJECTIONS.not_owner, preview("  hello\n\tworld  "), preview("a".repeat(65)), unmatchedOf({ unmatched: [overlong, "  ", "\x1b[31mghost\x1b[0m"] }), unmatchedOf({}),
		sessionLine({ id: "s-1", device: "dev-1", deviceName: "MacBook", host: "mbp", name: "Builder", cwd: "/repo", project: "pika", model: "claude", state: "idle", connectedAt: now - 120_000, stateSince: now, lastSeenAt: now, recorded: true }),
		memberLabel(member), roomLine({ name: "ops", topic: "deploy", createdAt: now, updatedAt: now, messageCount: 1, members: [member] }),
		roomMessageLine({ id: "m-1", seq: 3, room: "ops", from: { kind: "web" }, text: "ship\x1b[31m it", mentions: ["s-2"], notified: [], urgent: false, hops: 1, at: now - 5_000 }),
		sendResult({ type: "sent", clientId: "c-1", id: "m-1", status: "delivered", to: { sessionId: "s-2" } }, "pi session s-2", 300),
		sendResult({ type: "sent", clientId: "c-2", id: "m-2", status: "queued", to: { sessionId: "s-2" } }, "pi session s-2", 300),
		sendResult({ type: "sent", clientId: "c-3", id: "m-3", status: "delivered", to: { sessionId: "#ops" }, room: "ops", notified: [{ sessionId: "s-2", name: "Reviewer", device: "laptop" }], unmatched: [overlong, "ghost"] }, "room #ops", 300),
	]).toEqual([
		expect.stringContaining("belongs to another device"), "hello world", `${"a".repeat(59)}…`, ["x".repeat(64), "ghost"], [],
		's-1 · MacBook · project pika · "Builder" · idle · claude · online 2m', "Reviewer (pika) [s-2, busy]", "#ops — deploy · 1 msg · members: Reviewer (pika) [s-2, busy]",
		"[#3 · m-1 · 5s ago] user (web) [notified: s-2]: ship it", "Delivered message m-1 to pi session s-2.",
		"Queued message m-2 for pi session s-2: it has not been delivered yet. If it is not delivered within 5 minutes it is dropped and you will get a notice.",
		`Posted message m-3 to room #ops (notified pi session s-2 ("Reviewer") on laptop). Mentions that reached nobody (not members): ${"x".repeat(64)}, ghost.`,
	]);
});

it("maps /api/relay/v1/* HTTP responses and errors in relayHttpFetch with optional overrides", async () => {
	let seenAuth = "";
	let next = { status: 200, type: "application/json", body: JSON.stringify({ items: [1, 2] }) };
	const server = createServer((req, res) => { seenAuth = req.headers.authorization ?? ""; res.writeHead(next.status, { "Content-Type": next.type }); res.end(next.body); });
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		expect([await relayHttpFetch<{ items: number[] }>({ url, token: "tok-1", path: "/api/relay/v1/sessions" }), seenAuth]).toEqual([{ items: [1, 2] }, "Bearer tok-1"]);
		const cases: [number, string | Record<string, string>, string, Record<string, unknown>, string][] = [
			[401, { error: "unauthorized" }, "/api/relay/v1/sessions", {}, "the server rejected this device's token (HTTP 401)"],
			[404, { error: "not_found" }, "/api/relay/v1/rooms/missing", {}, "no such chatroom exists yet"],
			[404, { error: "not_found" }, "/api/relay/v1/rooms/missing", { notFoundMessage: "custom missing room" }, "custom missing room"],
			[404, "Not Found", "/api/relay/v1/rooms", {}, `the pika server at ${url} has no relay (HTTP 404)`],
			[403, { error: "not_owner" }, "/api/relay/v1/rooms", {}, `relay error (not_owner): ${BASE_REJECTIONS.not_owner}`],
			[403, { error: "not_member" }, "/api/relay/v1/rooms", { rejections: { not_member: "codex custom not_member" } }, "relay error (not_member): codex custom not_member"],
			[400, { error: "mystery_code" }, "/api/relay/v1/rooms", {}, "relay error (mystery_code): mystery_code"],
			[502, "Bad Gateway", "/api/relay/v1/rooms", {}, `unexpected HTTP 502 from ${url}`],
		];
		for (const [status, body, path, extra, expected] of cases) {
			next = { status, type: typeof body === "string" ? "text/plain" : "application/json", body: typeof body === "string" ? body : JSON.stringify(body) };
			await expect(relayHttpFetch({ url, token: "tok-1", path, ...extra })).rejects.toThrow(expected);
		}
	} finally { await new Promise<void>((r) => server.close(() => r())); }
});
