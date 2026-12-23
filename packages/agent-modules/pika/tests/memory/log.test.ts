import { describe, expect, it } from "vitest";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { DREAM_ENTRY, type DreamRecord, PIN_ENTRY } from "../../memory/entries.ts";
import { formatMemoryLog, indexNotes, type MemoryLogItem, memoryLogItems } from "../../memory/log.ts";
import { currentDream, dream, expectHas, LEASE_ID, note, PROJECT, REPOSITORY, useDreamEnv } from "./support/dream.ts";
import { callTool } from "./support/runtime.ts";

const INDEX = "# User memory\n## feedback\n- Tabs — use tabs [abc]\n# Project memory: my-project\n## project\n- Pitfall — run npm ci first [def]\n- Flaky — retry upload.test [ghi]\n";
const SAVE_ARGS = { expectedRevision: 0, scope: "project", category: "project", title: "Pitfall", hook: "run npm ci first", body: "Tests need node_modules.\nWhy: CI failed.", reason: "found it" };
const DREAM: DreamRecord = {
	leaseId: "lease-1", mode: "manual", outcome: "completed", reason: "finished", startedAt: "2026-11-10T09:10:00.000Z", endedAt: "2026-11-10T09:12:00.000Z", scope: PROJECT,
	sessions: ["s-1", "s-2"], batches: 1, notesChanged: 2, discarded: 1, uncertain: 0, turns: 4, tokens: 1234, childSessionId: "dream-1", model: "memory-test/test",
	changes: [{ noteId: "n-1", revision: 1, action: "save", created: true }, { noteId: "n-2", revision: 3, action: "forget", created: false }],
};
let n = 0;
const entry = (fields: object, timestamp = "2026-11-10T09:00:00.000Z"): SessionEntry => ({ id: `e${++n}`, parentId: null, timestamp, ...fields }) as SessionEntry;
const custom = (customType: string, data: unknown, timestamp?: string) => entry({ type: "custom", customType, data }, timestamp);
const assistant = (...calls: Record<string, unknown>[]) => entry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "calling" }, ...calls.map((c) => ({ type: "toolCall", ...c }))] } }, "2026-11-10T09:05:00.000Z");
const result = (toolCallId: string, text: string, fields: { isError?: boolean; details?: unknown } = {}) =>
	entry({ type: "message", message: { role: "toolResult", toolCallId, toolName: "memory", content: [{ type: "text", text }], isError: fields.isError ?? false, ...(fields.details !== undefined ? { details: fields.details } : {}), timestamp: 0 } });

describe("memoryLogItems & formatMemoryLog", () => {
	it("reads pins, pairs memory tool calls with their results, reads dream entries, and skips what it cannot read", () => {
		const items = memoryLogItems([
			custom(PIN_ENTRY, { index: INDEX, fetchedAt: "2026-11-10T08:59:00.000Z", project: PROJECT, repository: REPOSITORY, extra: 1 }),
			custom(PIN_ENTRY, { index: null, fetchedAt: "", error: "pika is not logged in to a server" }, "2026-11-10T09:01:00.000Z"),
			custom(PIN_ENTRY, { index: 42, fetchedAt: "2026-11-10T09:00:00.000Z" }), custom(PIN_ENTRY, undefined),
			entry({ type: "message", message: { role: "user", content: "hello", timestamp: 0 } }),
			assistant({ id: "c1", name: "memory_read", arguments: { query: "npm" } }, { id: "c2", name: "memory_save", arguments: SAVE_ARGS }, { id: "c3", name: "read", arguments: { path: "x" } }, { name: "memory_forget", arguments: { id: "no call id" } }, { id: "c4", name: "memory_forget", arguments: "not an object" }),
			result("c1", "read it", { details: { noteIds: ["def"], total: 3 } }), result("c2", "refused", { isError: true }), result("c3", "a file"), result("unknown", "no call"), result("c1", "a second result"),
			custom(DREAM_ENTRY, DREAM, "2026-11-10T09:13:00.000Z"),
			custom(DREAM_ENTRY, { outcome: "failed", sessions: ["s-1", 3], changes: [{ noteId: "n-9", action: "weird", title: "Kept" }, "junk"], batches: "two" }, "2026-11-10T09:14:00.000Z"),
			custom(DREAM_ENTRY, { reason: "no outcome" }), custom("relay-sent", { id: "msg-1", text: "not memory" }),
		]);
		expect(items).toEqual<MemoryLogItem[]>([
			{ kind: "pin", at: "2026-11-10T08:59:00.000Z", pin: { index: INDEX, fetchedAt: "2026-11-10T08:59:00.000Z", project: PROJECT, repository: REPOSITORY } },
			{ kind: "pin", at: "2026-11-10T09:01:00.000Z", pin: { index: null, fetchedAt: "", error: "pika is not logged in to a server" } },
			{ kind: "call", at: "2026-11-10T09:05:00.000Z", tool: "memory_read", id: "c1", args: { query: "npm" }, result: { text: "read it", isError: false, details: { noteIds: ["def"], total: 3 } } },
			{ kind: "call", at: "2026-11-10T09:05:00.000Z", tool: "memory_save", id: "c2", args: SAVE_ARGS, result: { text: "refused", isError: true } },
			{ kind: "call", at: "2026-11-10T09:05:00.000Z", tool: "memory_forget", id: "c4", args: {} },
			{ kind: "dream", at: "2026-11-10T09:12:00.000Z", dream: DREAM },
			{ kind: "dream", at: "2026-11-10T09:14:00.000Z", dream: { leaseId: "", mode: "", outcome: "failed", reason: "", startedAt: "", endedAt: "", sessions: ["s-1"], batches: 0, notesChanged: 0, discarded: 0, uncertain: 0, turns: 0, tokens: 0, model: "", changes: [{ noteId: "n-9", revision: 0, action: "save", created: false }] } as unknown as DreamRecord },
		]);
		expectHas(formatMemoryLog(items), ["session start: 3 notes", 'memory_read "npm" -> 1 note', "memory_save Pitfall (project) -> error: refused", "dream completed: 2 notes changed"]);
		const roomCall = memoryLogItems([
			assistant({ id: "c-room", name: "memory_save", arguments: { ...SAVE_ARGS, scope: "room", room: "ops", title: "Room rule" } }),
			result("c-room", "Created", { details: { note: { revision: 1, scope: { key: "room:ops", kind: "room", label: "ops" } } } }),
		]);
		expect(formatMemoryLog(roomCall)).toContain("memory_save Room rule (room #ops) -> created · rev 1 · room #ops");
	});
	it("counts one note for every `- ` line of the index, not its headings", () => {
		expect([indexNotes(INDEX), indexNotes(""), indexNotes("# User memory\n## user\n-not a note\n- Role — who [a]")]).toEqual([3, 0, 1]);
	});
	it("strips terminal sequences and control characters in formatted output", () => {
		const evil = "\x1b]0;pwned\x07\x1b[2J\x07\x1b[31m";
		expectHas(formatMemoryLog(memoryLogItems([
			custom(PIN_ENTRY, { index: `- Tabs${evil} — hook [a]\n`, fetchedAt: "2026-11-10T09:00:00.000Z", project: `p${evil}`, error: `e${evil}` }),
			assistant({ id: "c1", name: "memory_save", arguments: { ...SAVE_ARGS, title: `T${evil}`, body: `b${evil}` } }),
			result("c1", `Created${evil}`, { details: { note: { revision: 1, scope: { kind: "project", label: `L${evil}` } } } }),
		])), ["created · rev 1 · project L"], [/[\x00-\x08\x0b-\x1f\x7f-\x9f]/]);
	});
});

describe("in a session", () => {
	const env = useDreamEnv({ index: INDEX });
	const dreams = (entries: readonly SessionEntry[]) => entries.flatMap((e) => e.type === "custom" && e.customType === DREAM_ENTRY ? [e.data as DreamRecord] : []);

	it("/memory log reports empty branches, lists branch activity, and is offered in completions and usage", async () => {
		env.pika.routes.set("POST memory/notes", { body: { note: note({ id: "n-1", title: "Pitfall", hook: "run npm ci first" }), index: INDEX, indexBytes: INDEX.length, indexLines: 7, scopeIndexBytes: INDEX.length, scopeIndexLines: 7 } });
		env.pika.routes.set("POST memory/notes/abc/forget", { status: 409, body: { error: "revision_conflict", details: { note: note({ id: "abc", revision: 4 }) } } });
		const h = await env.start();
		await env.cmd("log", h); expect(env.lastNote).toEqual({ message: "No memory activity on this branch.", type: "info" });
		await env.cmd("log now", h); expect(env.lastNote).toEqual({ message: "Usage: /memory [status|dream|stop|log]", type: "error" });
		await callTool(h, "memory_save", SAVE_ARGS); await callTool(h, "memory_forget", { id: "abc", expectedRevision: 3 });
		await env.cmd("log", h); expect(env.lastNote?.type).toBe("info");
		expectHas(env.lastMsg, ["Memory log (3 events):", "memory_save Pitfall", "memory_forget abc"]);
		h.session.sessionManager.resetLeaf();
		await env.cmd("log", h); expect(env.lastNote).toEqual({ message: "No memory activity on this branch.", type: "info" });
		const cmd = h.session.extensionRunner.getCommand("memory")!;
		expect([(await cmd.getArgumentCompletions!(""))!.map((i) => i.value), await cmd.getArgumentCompletions!("l"), await cmd.getArgumentCompletions!("log")]).toEqual([["status", "dream", "stop", "log"], [{ value: "log", label: "log" }], null]);
		await env.cmd("nap", h); expect(env.lastNote).toEqual({ message: "Usage: /memory [status|dream|stop|log]", type: "error" });
	});
	it("records completed, stopped, and failed dream entries in the session, never for the model", async () => {
		const h = await env.start(); const child = await dream(h);
		await child.save(); expect((await child.commit()).isError).toBe(false);
		child.turn(); child.finish(); await env.done();
		expect(dreams(h.session.sessionManager.getBranch())).toEqual([{
			leaseId: LEASE_ID, mode: "manual", outcome: "completed", reason: "finished", startedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/), endedAt: currentDream()!.endedAt,
			scope: PROJECT, sessions: ["s-past-1"], batches: 1, notesChanged: 1, discarded: 0, uncertain: 0, turns: 1, tokens: 0, childSessionId: "dream-child-1", model: "memory-test/test",
			changes: [{ noteId: "aaaaaaaaaaaa", revision: 1, action: "save", created: true }],
		}]);
		expect(JSON.stringify(dreams(h.session.sessionManager.getBranch()))).not.toContain("Pitfall");
		await dream(h); await env.cmd("stop", h); await env.done(2);
		const failing = await dream(h); await failing.save(); failing.finish({ stopReason: "error", errorMessage: "overloaded" }); await env.done(3);
		expect(dreams(h.session.sessionManager.getBranch()).slice(1).map(({ outcome, reason, batches, discarded }) => ({ outcome, reason, batches, discarded }))).toEqual([
			{ outcome: "aborted", reason: "stopped with /memory stop", batches: 0, discarded: 0 },
			{ outcome: "failed", reason: "its model failed: overloaded", batches: 0, discarded: 1 },
		]);
		expect(memoryLogItems(h.session.sessionManager.getBranch()).filter((i) => i.kind === "dream")).toHaveLength(3);
		await h.run("next");
		expect([h.session.messages.some((m) => (m as { customType?: string }).customType === DREAM_ENTRY), JSON.stringify(h.session.messages).includes(LEASE_ID)]).toEqual([false, false]);
	});
	it.each([
		["quitting records the aborted dream in the session file", async (h: Awaited<ReturnType<typeof env.start>>) => { await h.shutdown(); }, true],
		["switching to another session records nothing", async (h: Awaited<ReturnType<typeof env.start>>) => { await h.runtime.newSession(); }, false],
	])("%s", async (_label, act, expectSaved) => {
		const h = await env.start(); await h.run("one");
		const file = h.session.sessionManager.getSessionFile()!;
		await dream(h); await act(h); await env.done();
		expect(currentDream()).toMatchObject({ outcome: "aborted", reason: "the session ended" });
		expect(dreams(SessionManager.open(file).getEntries())).toEqual(expectSaved ? [expect.objectContaining({ outcome: "aborted", reason: "the session ended", leaseId: LEASE_ID })] : []);
		if (!expectSaved) expect(dreams(h.session.sessionManager.getEntries())).toEqual([]);
	});
	it("records nothing in a child session", async () => {
		const linked = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir);
		linked.appendCustomEntry("pi-extensions.session-link", { kind: "subagent", parentSessionId: "parent" });
		for (const [idx, h] of [await env.start({ sessionManager: linked, ui: undefined }), await env.start({ bindAsChild: true })].entries()) {
			(await dream(h)).finish(); await env.done(idx + 1);
			expect([currentDream()!.outcome, dreams(h.session.sessionManager.getEntries())]).toEqual(["completed", []]);
		}
	});
});
