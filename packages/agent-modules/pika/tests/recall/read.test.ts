import { expect, it } from "vitest";
import { BUDGET, PREAMBLE } from "../../recall/format.ts";
import { recallSuite } from "./support/runtime.ts";

const env = recallSuite({ base: "/pika" });
const SUMMARY = {
	id: "s-1", device: "d-1", deviceName: "Laptop", project: "pi-extensions", cwd: "/home/me/pi-extensions", title: "Fix the parser",
	startedAt: "2026-10-30T09:00:00.000Z", lastAt: "2026-10-30T10:30:00.000Z", durationMs: 5_400_000, entryCount: 60, models: ["gpt-6.1-sol", "claude-x"],
	tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, cost: 0.5, childCount: 1, parentSessionId: "s-0",
};
const turn = (index: number, extra: Record<string, unknown> = {}) => ({
	index, startSeq: index * 10, endSeq: index * 10 + 9, userText: `prompt ${index}`, at: `2026-10-30T09:${String(index % 60).padStart(2, "0")}:00.000Z`,
	durationMs: 1000, modelCalls: 1, toolCalls: 0, toolErrors: 0, cost: 0, tokens: {}, finalText: `answer ${index}`, ...extra,
});
const tool = (turnIndex: number, seq: number, name: string, summary: string, extra: Record<string, unknown> = {}) =>
	({ kind: "tool", seq, turn: turnIndex, callId: `c${seq}`, name, isError: false, summary, ...extra });

function serve(turns: ReturnType<typeof turn>[], records: unknown[], children: unknown[] = []): void {
	env.pika.routes.set("sessions/s-1", { body: { ...SUMMARY, children: [] } });
	env.pika.routes.set("sessions/s-1/trace", { body: { sessionId: "s-1", turns: turns.map(({ finalText: _, ...rest }) => rest), records, children } });
	env.pika.routes.set("sessions/s-1/turns", { body: { items: turns, nextCursor: null } });
}

it("reads an overview: the session, its children, and every turn with its tool calls", async () => {
	const many = Array.from({ length: 33 }, (_, i) => tool(1, 20 + i, "read", `src/file${i}.ts`));
	serve([turn(0, { customType: "relay-message" }), turn(1)], [
		{ kind: "llm", seq: 1, turn: 0, toolCalls: 2 },
		tool(0, 2, "bash", "npm test", { isError: true }),
		tool(0, 3, "Agent", "recon: map the parser", { childSessionId: "c-1" }),
		...many,
	], [{ sessionId: "c-1", agentType: "recon", description: "map the parser", kind: "subagent", title: "Map it" }, { sessionId: "c-2", kind: "herder-step", title: "Step 2" }]);
	const result = await env.call("recall_read", { sessionId: "s-1" });
	expect(result.isError).toBe(false);
	for (const path of ["sessions/s-1", "sessions/s-1/trace", "sessions/s-1/turns"]) {
		expect(env.pika.requestsTo(path)).toHaveLength(1);
	}
	expect(env.pika.requestsTo("sessions/s-1/turns")[0]!.query.get("limit")).toBe("100");
	expect(result.text).toBe([
		PREAMBLE, 'Session s-1: "Fix the parser"', "Project pi-extensions · cwd /home/me/pi-extensions · device Laptop",
		"Started 2026-10-30 09:00 UTC · last active 2026-10-30 10:30 UTC · models gpt-6.1-sol, claude-x · 2 turns",
		"Parent session s-0", "Child sessions (2):", "  - c-1 · recon · map the parser", "  - c-2 · herder-step · Step 2", "",
		"## Turn 0 · 2026-10-30 09:00 UTC · seq 0–9", "Message (relay-message): prompt 0",
		"Tool calls (2, 1 failed):", "  bash npm test [error]", "  Agent recon: map the parser → child session c-1", "Final answer: answer 0", "",
		"## Turn 1 · 2026-10-30 09:01 UTC · seq 10–19", "User: prompt 1", "Tool calls (33):",
		...many.slice(0, 30).map((r) => `  read ${r.summary}`), "  … 3 more tool calls", "Final answer: answer 1", "",
		"Shown turns 0 to 1 of 2: the end of the session.",
		"Read the entries around a point with recall_read({ sessionId, seq }), using a seq from a turn's range.",
	].join("\n"));
	expect(result.details).toEqual({ sessionId: "s-1", turns: [0, 1] });
});

it("uses zero-filled optional arguments to read and page the overview, then inspect details", async () => {
	serve(Array.from({ length: 25 }, (_, i) => turn(i, { finalText: `answer ${i} ${"x".repeat(1_500)}` })), []);
	env.pika.routes.set("sessions/s-1/entries", (req) => {
		const seq = Number(req.query.get("from"));
		return { body: { items: [{ seq, type: "message", raw: { type: "message", message: { role: "user", content: `entry ${seq}` } } }] } };
	});
	const first = await env.call("recall_read", { sessionId: "s-1", fromTurn: 0, seq: 0 });
	expect(first.isError).toBe(false);
	expect(first.text).toContain("## Turn 0 ·");
	expect(first.text).toContain("seq: 0 was treated as an unused placeholder");
	expect(env.pika.requestsTo("sessions/s-1/entries")).toHaveLength(0);
	const next = (first.details as { next: { fromTurn: number } }).next.fromTurn;
	expect(next).toBeGreaterThan(0);

	const later = await env.call("recall_read", { sessionId: "s-1", fromTurn: next, seq: 0 });
	expect(later.isError).toBe(false);
	expect(later.text).toContain(`## Turn ${next} ·`);
	expect(later.text).not.toContain(`## Turn ${next - 1} ·`);

	const details = await env.call("recall_read", { sessionId: "s-1", fromTurn: 0, seq: 13 });
	expect(details).toMatchObject({ isError: false, details: { sessionId: "s-1", seq: 13 } });
	expect(details.text).toContain("entries 9 to 21 around seq 13");
	expect(details.text).toContain("fromTurn: 0 was treated as an unused placeholder");

	const zero = await env.call("recall_read", { sessionId: "s-1", seq: 0 });
	expect(zero.isError).toBe(false);
	expect(zero.text).toContain("entries 0 to 8 around seq 0");
	expect(zero.text).toContain("entry 0");

	const zeroFromSeq = await env.call("recall_read", { sessionId: "s-1", fromSeq: 0 });
	expect(zeroFromSeq.isError).toBe(false);
	expect(zeroFromSeq.text).toContain("entries 0 to 12");
	expect(zeroFromSeq.text).not.toContain("around seq");
	expect(zeroFromSeq.details).toMatchObject({ sessionId: "s-1", fromSeq: 0 });

	const zeroPair = await env.call("recall_read", { sessionId: "s-1", seq: 0, fromSeq: 0 });
	expect(zeroPair.isError).toBe(false);
	expect(zeroPair.text).toContain("## Turn 0 ·");
	expect(zeroPair.text).toContain("seq: 0 and fromSeq: 0 were treated as an unused placeholder");

	const zeroTriple = await env.call("recall_read", { sessionId: "s-1", seq: 0, fromSeq: 0, fromTurn: 0 });
	expect(zeroTriple.isError).toBe(false);
	expect(zeroTriple.text).toContain("## Turn 0 ·");

	const fromSeqWithZeroTurn = await env.call("recall_read", { sessionId: "s-1", fromSeq: 10, fromTurn: 0 });
	expect(fromSeqWithZeroTurn.isError).toBe(false);
	expect(fromSeqWithZeroTurn.text).toContain("entries 10 to 22");
	expect(fromSeqWithZeroTurn.text).not.toContain("around seq");
	expect(fromSeqWithZeroTurn.text).toContain("fromTurn: 0 was treated as an unused placeholder");
	expect(fromSeqWithZeroTurn.details).toMatchObject({ sessionId: "s-1", fromSeq: 10 });

	const before = env.pika.requests.length;
	const conflict = await env.call("recall_read", { sessionId: "s-1", fromTurn: 2, seq: 13 });
	expect(conflict.isError).toBe(true);
	expect(conflict.text).toContain("choose either seq for entries or fromTurn for an overview");
	const conflictFromSeq = await env.call("recall_read", { sessionId: "s-1", fromSeq: 5, seq: 13 });
	expect(conflictFromSeq.isError).toBe(true);
	const conflictFromSeqTurn = await env.call("recall_read", { sessionId: "s-1", fromSeq: 5, fromTurn: 2 });
	expect(conflictFromSeqTurn.isError).toBe(true);
	expect(env.pika.requests).toHaveLength(before);

	// Blank strings for optional range parameters are omitted before validation.
	const blankRange = await env.call("recall_read", { sessionId: "s-1", seq: "", fromSeq: " ", fromTurn: "" });
	expect(blankRange.isError).toBe(false);
	expect(blankRange.text).toContain("## Turn 0 ·");
	expect(blankRange.text).not.toContain("placeholder");
});

it("stops an overview at the budget, cuts single oversized turns, and pages through turns with cursors", async () => {
	serve(Array.from({ length: 40 }, (_, i) => turn(i, { finalText: `answer ${i} ${"x".repeat(1_500)}` })), []);
	const first = await env.call("recall_read", { sessionId: "s-1" });
	expect(first.text.length).toBeLessThan(BUDGET + 2_000);
	const next = (first.details as { next: { fromTurn: number } }).next.fromTurn;
	expect(next).toBeGreaterThan(5);
	expect(next).toBeLessThan(40);
	expect(first.text).toContain(`Shown turns 0 to ${next - 1} of 40. Continue with recall_read({ sessionId: "s-1", fromTurn: ${next} }).`);
	const second = await env.call("recall_read", { sessionId: "s-1", fromTurn: next });
	expect(second.text).toContain(`## Turn ${next} ·`);
	expect(second.text).not.toContain(`## Turn ${next - 1} ·`);
	expect((await env.call("recall_read", { sessionId: "s-1", fromTurn: 99 })).text).toContain("No turn 99: the session has 40 turns (0 to 39).");

	serve([turn(0, { userText: "y".repeat(50_000), finalText: "z".repeat(50_000) }), turn(1)], []);
	const huge = await env.call("recall_read", { sessionId: "s-1" });
	expect(huge.text).toContain("## Turn 0 ·");
	expect(huge.text.length).toBeLessThan(BUDGET + 1_000);
	expect(huge.text).toContain('Continue with recall_read({ sessionId: "s-1", fromTurn: 1 }).');

	const all = Array.from({ length: 250 }, (_, i) => turn(i));
	env.pika.routes.set("sessions/s-1", { body: SUMMARY });
	env.pika.routes.set("sessions/s-1/trace", { body: { sessionId: "s-1", turns: all, records: [], children: [] } });
	env.pika.routes.set("sessions/s-1/turns", (req) => {
		const hasFrom = req.query.has("from");
		const hasCursor = req.query.has("cursor");
		if (hasFrom && hasCursor) return { status: 400, body: { error: "bad_request" } };
		const start = Number(req.query.get("cursor") ?? req.query.get("from") ?? 0);
		const end = start + Number(req.query.get("limit"));
		return { body: { items: all.slice(start, end), nextCursor: end < all.length ? String(end) : null } };
	});
	const beforeTurns = env.pika.requestsTo("sessions/s-1/turns").length;
	const paged = await env.call("recall_read", { sessionId: "s-1", fromTurn: 230 });
	const sent = env.pika.requestsTo("sessions/s-1/turns").slice(beforeTurns);
	expect(sent.map((r) => ({ from: r.query.get("from"), cursor: r.query.get("cursor") }))).toEqual([{ from: "230", cursor: null }]);
	expect(paged.text).toContain("## Turn 230 ·");
	expect(paged.text).toContain("Shown turns 230 to 249 of 250: the end of the session.");

	// When fromTurn spans multiple server pages, page 1 sends `from` only and page 2+ sends `cursor` only (never both).
	const beforeMulti = env.pika.requestsTo("sessions/s-1/turns").length;
	const multi = await env.call("recall_read", { sessionId: "s-1", fromTurn: 50 });
	const multiSent = env.pika.requestsTo("sessions/s-1/turns").slice(beforeMulti);
	expect(multiSent.length).toBeGreaterThanOrEqual(2);
	expect(multiSent[0]!.query.get("from")).toBe("50");
	expect(multiSent[0]!.query.get("cursor")).toBeNull();
	expect(multiSent[1]!.query.get("from")).toBeNull();
	expect(multiSent[1]!.query.get("cursor")).toBe("150");
	expect(multi.isError).toBe(false);
	expect(multi.text).toContain("## Turn 50 ·");
});

it("reads the entries around a seq as text, cuts long entries at the budget, and reports ends or missing seqs", async () => {
	env.pika.routes.set("sessions/s-1", { body: SUMMARY });
	const at = "2026-10-30T09:05:00.000Z";
	const entry = (seq: number, type: string, raw: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
		({ seq, id: `e${seq}`, type, timestamp: at, raw: { type, ...raw }, ...extra });
	env.pika.routes.set("sessions/s-1/entries", {
		body: {
			items: [
				entry(37, "model_change", { provider: "magpie", modelId: "gpt-6.1-sol" }),
				entry(38, "message", { message: { role: "user", content: [{ type: "text", text: "Fix the parser" }, { type: "image", data: "", mimeType: "image/png" }] } }),
				entry(39, "message", { message: { role: "assistant", model: "gpt-6.1-sol", content: [{ type: "thinking", thinking: "Look at the tokenizer" }, { type: "text", text: "Running the tests." }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }] } }),
				entry(40, "message", { message: { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: true, content: [{ type: "text", text: "1 failed" }] } }),
				entry(41, "compaction", { summary: "We fixed X.", tokensBefore: 5000 }),
				entry(42, "custom_message", { customType: "relay-message", content: "hello from laptop", display: true }),
				entry(43, "branch_summary", { summary: "Tried approach A." }),
				entry(44, "custom", { customType: "pi-extensions.session-link", data: { kind: "subagent" } }),
				entry(45, "session_info", { name: "Parser" }),
				entry(46, "label", { targetId: "e38", label: "checkpoint" }, { truncated: true }),
			],
		},
	});
	const result = await env.call("recall_read", { sessionId: "s-1", seq: 41 });
	expect(Object.fromEntries(env.pika.requestsTo("sessions/s-1/entries")[0]!.query)).toEqual({ from: "37", to: "49", limit: "13" });
	const w = "2026-10-30 09:05 UTC";
	expect(result.text).toBe([
		PREAMBLE, 'Session s-1: "Fix the parser", entries 37 to 49 around seq 41', "",
		`[seq 37 · ${w} · model changed to magpie/gpt-6.1-sol]`, "",
		`[seq 38 · ${w} · user]`, "Fix the parser", "[image]", "",
		`[seq 39 · ${w} · assistant (gpt-6.1-sol)]`, "(thinking) Look at the tokenizer", "Running the tests.", '→ tool call bash {"command":"npm test"}', "",
		`[seq 40 · ${w} · tool result bash [error]]`, "1 failed", "",
		`[seq 41 · ${w} · compaction, 5000 tokens before]`, "We fixed X.", "",
		`[seq 42 · ${w} · message relay-message]`, "hello from laptop", "",
		`[seq 43 · ${w} · branch summary]`, "Tried approach A.", "",
		`[seq 44 · ${w} · extension data pi-extensions.session-link]`, '{"kind":"subagent"}', "",
		`[seq 45 · ${w} · session named "Parser"]`, "",
		`[seq 46 · ${w} · label (cut by the server)]`, '{"targetId":"e38","label":"checkpoint"}', "",
		'Continue after seq 46 with recall_read({ sessionId: "s-1", fromSeq: 47 }).',
	].join("\n"));
	expect(result.details).toEqual({ sessionId: "s-1", seq: 41, next: { fromSeq: 47 } });

	env.pika.routes.set("sessions/s-1", { body: { ...SUMMARY, entryCount: 12 } });
	const big = (seq: number) => ({ seq, id: `e${seq}`, type: "message", raw: { type: "message", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "r".repeat(100_000) }] } } });
	env.pika.routes.set("sessions/s-1/entries", (req) => {
		const from = Number(req.query.get("from"));
		if (from >= 12) return { body: { items: [] } };
		if (from === 0) return { body: { items: Array.from({ length: 12 }, (_, seq) => big(seq)) } };
		return { body: { items: [{ seq: 11, id: "e11", type: "message", raw: { type: "message", message: { role: "user", content: "last" } } }] } };
	});
	const cut = await env.call("recall_read", { sessionId: "s-1", seq: 2 });
	expect(Object.fromEntries(env.pika.requestsTo("sessions/s-1/entries")[1]!.query)).toMatchObject({ from: "0", to: "10" });
	expect(cut.text.length).toBeLessThan(BUDGET + 1_000);
	const shown = cut.text.match(/\[seq \d+ ·/g)!.length;
	expect(shown).toBeGreaterThan(1);
	expect(shown).toBeLessThan(12);
	expect(cut.text).toContain(`Continue after seq ${shown - 1} with recall_read({ sessionId: "s-1", fromSeq: ${shown} }).`);
	expect((await env.call("recall_read", { sessionId: "s-1", seq: 11 })).text.endsWith("[seq 11 · user]\nlast\n\nSeq 11 is the last entry of the session.")).toBe(true);
	expect((await env.call("recall_read", { sessionId: "s-1", seq: 30 })).text).toBe(
		`${PREAMBLE}\nSession s-1: "Fix the parser", entries 26 to 38 around seq 30\n\nNo entries there: the session has 12 entries (seq 0 to 11).`,
	);
});

it("handles budget-truncated entries, seq leading-context dropping, defensive empty-truncated pages, and truncated traces", async () => {
	const msg = (seq: number, text: string) => ({ seq, id: `e${seq}`, type: "message", raw: { type: "message", message: { role: "user", content: text } } });
	// 1. seq mode: initial [from..to] truncates before `seq` -> re-fetches [seq..seq+AFTER] directly and updates header `from`.
	env.pika.routes.set("sessions/s-1", { body: { ...SUMMARY, entryCount: 100 } });
	env.pika.routes.set("sessions/s-1/entries", (req) => {
		const from = Number(req.query.get("from"));
		if (from === 16) return { body: { items: [msg(16, "huge 16")], nextFrom: 17, truncatedByBudget: true } };
		return { body: { items: [msg(20, "target 20"), msg(21, "after 21")], nextFrom: 22, truncatedByBudget: true } };
	});
	const refetched = await env.call("recall_read", { sessionId: "s-1", seq: 20 });
	expect(refetched.isError).toBe(false);
	expect(refetched.text).toContain("entries 20 to 28 around seq 20");
	expect(refetched.text).toContain("target 20");
	expect(refetched.details).toEqual({ sessionId: "s-1", seq: 20, next: { fromSeq: 22 } });

	// 2. seq mode: leading context `< seq` exhausts local BUDGET -> drops `< seq` and updates header `from` to `seq`.
	// Each user message is clipped at TEXT_MAX = 6,000 chars, so 4 leading messages (24,000 chars) exceed BUDGET (20,000).
	const hugeMsg = (seq: number) => ({
		seq,
		id: `e${seq}`,
		type: "message",
		raw: { type: "message", message: { role: "user", content: [{ type: "text", text: `seq-${seq}-` + "z".repeat(12_000) }] } },
	});
	env.pika.routes.set("sessions/s-1/entries", {
		body: { items: [hugeMsg(6), hugeMsg(7), hugeMsg(8), hugeMsg(9), msg(10, "target-10-visible"), msg(11, "after-11")] },
	});
	const droppedLead = await env.call("recall_read", { sessionId: "s-1", seq: 10 });
	expect(droppedLead.text).toContain("entries 10 to 18 around seq 10");
	expect(droppedLead.text).toContain("target-10-visible");
	expect(droppedLead.text).not.toContain("[seq 6 ·");
	expect(droppedLead.details).toEqual({ sessionId: "s-1", seq: 10, next: { fromSeq: 12 } });

	// 3. seq mode on sparse/past-EOF seq (no entry >= seq): keeps [from..seq-1] context without dropping.
	env.pika.routes.set("sessions/s-1/entries", {
		body: { items: [hugeMsg(6), hugeMsg(7), hugeMsg(8), hugeMsg(9)] },
	});
	const sparseSeq = await env.call("recall_read", { sessionId: "s-1", seq: 10 });
	expect(sparseSeq.text).toContain("entries 6 to 18 around seq 10");
	expect(sparseSeq.text).toContain("[seq 6 ·");

	// 4. fromSeq mode with lagging session.entryCount still continues when truncatedByBudget is true.
	env.pika.routes.set("sessions/s-1", { body: { ...SUMMARY, entryCount: 11 } });
	env.pika.routes.set("sessions/s-1/entries", {
		body: { items: [msg(10, "entry 10")], nextFrom: 11, truncatedByBudget: true },
	});
	const lagging = await env.call("recall_read", { sessionId: "s-1", fromSeq: 10 });
	expect(lagging.text).toContain("entries 10 to 22");
	expect(lagging.text).not.toContain("around seq");
	expect(lagging.text).toContain('Continue after seq 10 with recall_read({ sessionId: "s-1", fromSeq: 11 }).');
	expect(lagging.details).toEqual({ sessionId: "s-1", fromSeq: 10, next: { fromSeq: 11 } });

	// 5. Defensive empty items with truncatedByBudget + nextFrom emits matching continuation prose & details.next.
	env.pika.routes.set("sessions/s-1/entries", {
		body: { items: [], nextFrom: 42, truncatedByBudget: true },
	});
	const emptyTrunc = await env.call("recall_read", { sessionId: "s-1", fromSeq: 30 });
	expect(emptyTrunc.text).toContain('Continue with recall_read({ sessionId: "s-1", fromSeq: 42 }).');
	expect(emptyTrunc.text).not.toContain("No entries there");
	expect(emptyTrunc.details).toEqual({ sessionId: "s-1", fromSeq: 30, next: { fromSeq: 42 } });

	// 6. Overview with truncated trace (total === undefined): zero "of undefined", handles L107, L129, L140-141.
	env.pika.routes.set("sessions/s-1", { body: SUMMARY });
	env.pika.routes.set("sessions/s-1/trace", { body: { sessionId: "s-1", turns: [turn(0)], records: [], children: [], truncated: true } });
	env.pika.routes.set("sessions/s-1/turns", { body: { items: [turn(20), turn(21)], nextCursor: null } });
	const truncOverview = await env.call("recall_read", { sessionId: "s-1", fromTurn: 20 });
	expect(truncOverview.isError).toBe(false);
	expect(truncOverview.text).toContain("turns (truncated)");
	expect(truncOverview.text).toContain("Shown turns 20 to 21: the end of the session.");
	expect(truncOverview.text).not.toContain("undefined");

	env.pika.routes.set("sessions/s-1/turns", { body: { items: [], nextCursor: null } });
	const truncPast = await env.call("recall_read", { sessionId: "s-1", fromTurn: 99 });
	expect(truncPast.text).toContain("No turn 99.");
	expect(truncPast.text).not.toContain("undefined");

	const truncEmpty = await env.call("recall_read", { sessionId: "s-1", fromTurn: 0 });
	expect(truncEmpty.text).toContain("The session has no turns.");
	expect(truncEmpty.text).not.toContain("undefined");

	// When trace.turns is missing and fromTurn > 0 with hasMore = false, total is undefined (never turns.count = 2).
	env.pika.routes.set("sessions/s-1/trace", { body: { sessionId: "s-1", records: [], children: [] } });
	env.pika.routes.set("sessions/s-1/turns", { body: { items: [turn(230), turn(231)], nextCursor: null } });
	const noTraceTurns = await env.call("recall_read", { sessionId: "s-1", fromTurn: 230 });
	expect(noTraceTurns.text).toContain("Shown turns 230 to 231: the end of the session.");
	expect(noTraceTurns.text).not.toContain("of 2");
	expect(noTraceTurns.text).not.toContain("undefined");
});
