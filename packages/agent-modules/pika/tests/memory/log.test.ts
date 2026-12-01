import { describe, expect, it } from "vitest";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { currentDream } from "../../memory/dream/index.ts";
import { DREAM_ENTRY, type DreamRecord, PIN_ENTRY } from "../../memory/entries.ts";
import { formatMemoryLog, indexNotes, type MemoryLogItem, memoryLogItems } from "../../memory/log.ts";
import { dream, LEASE_ID, RecordingUI, releases, SAVE, until, useDreamEnv } from "./support/dream.ts";
import { callTool, note, PROJECT, REPOSITORY } from "./support/runtime.ts";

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
const assistant = (...calls: Record<string, unknown>[]) =>
	entry({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "calling" }, ...calls.map((call) => ({ type: "toolCall", ...call }))] } }, "2026-11-10T09:05:00.000Z");
const result = (toolCallId: string, text: string, fields: { isError?: boolean; details?: unknown } = {}) =>
	entry({ type: "message", message: { role: "toolResult", toolCallId, toolName: "memory", content: [{ type: "text", text }], isError: fields.isError ?? false, ...(fields.details !== undefined ? { details: fields.details } : {}), timestamp: 0 } });

describe("memoryLogItems & formatMemoryLog", () => {
	it("reads pins, pairs memory tool calls with their results, reads dream entries, and skips what it cannot read", () => {
		const items = memoryLogItems([
			custom(PIN_ENTRY, { index: INDEX, fetchedAt: "2026-11-10T08:59:00.000Z", project: PROJECT, repository: REPOSITORY, extra: 1 }),
			custom(PIN_ENTRY, { index: null, fetchedAt: "", error: "pika is not logged in to a server" }, "2026-11-10T09:01:00.000Z"),
			custom(PIN_ENTRY, { index: 42, fetchedAt: "2026-11-10T09:00:00.000Z" }),
			custom(PIN_ENTRY, undefined),
			entry({ type: "message", message: { role: "user", content: "hello", timestamp: 0 } }),
			assistant(
				{ id: "c1", name: "memory_read", arguments: { query: "npm" } },
				{ id: "c2", name: "memory_save", arguments: SAVE_ARGS },
				{ id: "c3", name: "read", arguments: { path: "x" } },
				{ name: "memory_forget", arguments: { id: "no call id" } },
				{ id: "c4", name: "memory_forget", arguments: "not an object" },
			),
			result("c1", "read it", { details: { noteIds: ["def"], total: 3 } }),
			result("c2", "refused", { isError: true }),
			result("c3", "a file"),
			result("unknown", "no call"),
			result("c1", "a second result"),
			custom(DREAM_ENTRY, DREAM, "2026-11-10T09:13:00.000Z"),
			custom(DREAM_ENTRY, { outcome: "failed", sessions: ["s-1", 3], changes: [{ noteId: "n-9", action: "weird", title: "Kept" }, "junk"], batches: "two" }, "2026-11-10T09:14:00.000Z"),
			custom(DREAM_ENTRY, { reason: "no outcome" }),
			custom("relay-sent", { id: "msg-1", text: "not memory" }),
		]);
		expect(items).toEqual<MemoryLogItem[]>([
			{ kind: "pin", at: "2026-11-10T08:59:00.000Z", pin: { index: INDEX, fetchedAt: "2026-11-10T08:59:00.000Z", project: PROJECT, repository: REPOSITORY } },
			{ kind: "pin", at: "2026-11-10T09:01:00.000Z", pin: { index: null, fetchedAt: "", error: "pika is not logged in to a server" } },
			{ kind: "call", at: "2026-11-10T09:05:00.000Z", tool: "memory_read", id: "c1", args: { query: "npm" }, result: { text: "read it", isError: false, details: { noteIds: ["def"], total: 3 } } },
			{ kind: "call", at: "2026-11-10T09:05:00.000Z", tool: "memory_save", id: "c2", args: SAVE_ARGS, result: { text: "refused", isError: true } },
			{ kind: "call", at: "2026-11-10T09:05:00.000Z", tool: "memory_forget", id: "c4", args: {} },
			{ kind: "dream", at: "2026-11-10T09:12:00.000Z", dream: DREAM },
			{
				kind: "dream", at: "2026-11-10T09:14:00.000Z", dream: {
					leaseId: "", mode: "", outcome: "failed", reason: "", startedAt: "", endedAt: "", sessions: ["s-1"], batches: 0, notesChanged: 0, discarded: 0, uncertain: 0, turns: 0, tokens: 0, model: "",
					changes: [{ noteId: "n-9", revision: 0, action: "save", created: false, title: "Kept" }],
				} as unknown as DreamRecord,
			},
		]);

		const formatted = formatMemoryLog(items);
		expect(formatted).toContain("session start: 3 notes");
		expect(formatted).toContain('memory_read "npm" -> 1 note');
		expect(formatted).toContain("memory_save Pitfall (project) -> error: refused");
		expect(formatted).toContain("dream completed: 2 notes changed");
	});

	it("counts one note for every `- ` line of the index, not its headings", () => {
		expect(indexNotes(INDEX)).toBe(3);
		expect(indexNotes("")).toBe(0);
		expect(indexNotes("# User memory\n## user\n-not a note\n- Role — who [a]")).toBe(1);
	});

	it("strips terminal sequences and control characters in formatted output", () => {
		const evil = "\x1b]0;pwned\x07\x1b[2J\x07\x1b[31m";
		const items = memoryLogItems([
			custom(PIN_ENTRY, { index: `- Tabs${evil} — hook [a]\n`, fetchedAt: "2026-11-10T09:00:00.000Z", project: `p${evil}`, error: `e${evil}` }),
			assistant({ id: "c1", name: "memory_save", arguments: { ...SAVE_ARGS, title: `T${evil}`, body: `b${evil}` } }),
			result("c1", `Created${evil}`, { details: { note: { revision: 1, scope: { kind: "project", label: `L${evil}` } } } }),
		]);
		const formatted = formatMemoryLog(items);
		expect(formatted).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
		expect(formatted).toContain("created · rev 1 · project L");
	});
});

describe("in a session", () => {
	const env = useDreamEnv({ index: INDEX, defaultUi: false });
	const dreams = (entries: readonly SessionEntry[]) => entries.flatMap((e) => e.type === "custom" && e.customType === DREAM_ENTRY ? [e.data as DreamRecord] : []);

	describe("/memory log", () => {
		it("works headlessly and reports empty branches", async () => {
			const ui = new RecordingUI();
			const h = await env.start({ ui: ui.context() });
			await h.session.prompt("/memory log");
			expect(ui.notes.at(-1)).toEqual({ message: "No memory activity on this branch.", type: "info" });
			await h.session.prompt("/memory log now");
			expect(ui.notes.at(-1)).toEqual({ message: "Usage: /memory [status|dream|stop|log]", type: "error" });
		});

		it("lists the branch's pin and memory tool calls headlessly via notify", async () => {
			const created = note({ id: "n-1", title: "Pitfall", hook: "run npm ci first" });
			env.pika.routes.set("POST memory/notes", { body: { note: created, index: INDEX, indexBytes: INDEX.length, indexLines: 7 } });
			env.pika.routes.set("POST memory/notes/abc/forget", { status: 409, body: { error: "revision_conflict", note: note({ id: "abc", revision: 4 }) } });
			const ui = new RecordingUI();
			const h = await env.start({ ui: ui.context() });
			await callTool(h, "memory_save", SAVE_ARGS);
			await callTool(h, "memory_forget", { id: "abc", expectedRevision: 3 });

			await h.session.prompt("/memory log");
			expect(ui.notes.at(-1)?.type).toBe("info");
			expect(ui.notes.at(-1)?.message).toContain("Memory log (3 events):");
			expect(ui.notes.at(-1)?.message).toContain("memory_save Pitfall");
			expect(ui.notes.at(-1)?.message).toContain("memory_forget abc");

			h.session.sessionManager.resetLeaf();
			await h.session.prompt("/memory log");
			expect(ui.notes.at(-1)).toEqual({ message: "No memory activity on this branch.", type: "info" });
		});

		it("is offered in the completions and the usage", async () => {
			const ui = new RecordingUI();
			const h = await env.start({ ui: ui.context() });
			const command = h.session.extensionRunner.getCommand("memory")!;
			expect((await command.getArgumentCompletions!(""))!.map((item) => item.value)).toEqual(["status", "dream", "stop", "log"]);
			expect(await command.getArgumentCompletions!("l")).toEqual([{ value: "log", label: "log" }]);
			expect(await command.getArgumentCompletions!("log")).toBeNull();
			await h.session.prompt("/memory nap");
			expect(ui.notes.at(-1)).toEqual({ message: "Usage: /memory [status|dream|stop|log]", type: "error" });
		});
	});

	describe("the dream entry", () => {
		const ended = async (count = 1) => { await until(() => releases(env.pika).length === count, "the release"); await currentDream()?.done; };

		it("records how a completed, stopped, or failed dream ended in the session that asked for it, never for the model", async () => {
			const h = await env.start({ ui: new RecordingUI().context() });
			const child = await dream(h);
			await child.call("dream_save", SAVE);
			expect((await child.call("dream_commit", { sessions: ["s-past-1"] })).isError).toBe(false);
			child.emit({ type: "turn_end", toolCalls: true });
			child.finish();
			await ended();
			const iso = expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/);
			expect(dreams(h.session.sessionManager.getBranch())).toEqual([{
				leaseId: LEASE_ID, mode: "manual", outcome: "completed", reason: "finished", startedAt: iso, endedAt: currentDream()!.endedAt, scope: PROJECT,
				sessions: ["s-past-1"], batches: 1, notesChanged: 1, discarded: 0, uncertain: 0, turns: 1, tokens: 0, childSessionId: "dream-child-1", model: "memory-test/test",
				changes: [{ noteId: "aaaaaaaaaaaa", revision: 1, action: "save", created: true }],
			}]);
			expect(JSON.stringify(dreams(h.session.sessionManager.getBranch()))).not.toContain("Pitfall");

			await dream(h);
			await h.session.prompt("/memory stop");
			await ended(2);
			const failing = await dream(h);
			await failing.call("dream_save", SAVE);
			failing.finish({ stopReason: "error", errorMessage: "overloaded" });
			await ended(3);
			expect(dreams(h.session.sessionManager.getBranch()).slice(1).map(({ outcome, reason, batches, discarded }) => ({ outcome, reason, batches, discarded }))).toEqual([
				{ outcome: "aborted", reason: "stopped with /memory stop", batches: 0, discarded: 0 },
				{ outcome: "failed", reason: "its model failed: overloaded", batches: 0, discarded: 1 },
			]);
			expect(memoryLogItems(h.session.sessionManager.getBranch()).filter((item) => item.kind === "dream")).toHaveLength(3);

			await h.run("next");
			expect(h.session.messages.some((message) => (message as { customType?: string }).customType === DREAM_ENTRY)).toBe(false);
			expect(JSON.stringify(h.session.messages)).not.toContain(LEASE_ID);
		});

		it("records a dream that quitting stopped in the session file", async () => {
			const h = await env.start({ ui: new RecordingUI().context() });
			await h.run("one");
			const file = h.session.sessionManager.getSessionFile()!;
			await dream(h);
			await h.shutdown();
			await ended();
			expect(dreams(SessionManager.open(file).getEntries())).toEqual([expect.objectContaining({ outcome: "aborted", reason: "the session ended", leaseId: LEASE_ID })]);
		});

		it("records nothing once the user switched to another session", async () => {
			const h = await env.start({ ui: new RecordingUI().context() });
			await h.run("one");
			const file = h.session.sessionManager.getSessionFile()!;
			await dream(h);
			await h.runtime.newSession();
			await ended();
			expect(currentDream()).toMatchObject({ outcome: "aborted", reason: "the session ended" });
			expect(dreams(SessionManager.open(file).getEntries())).toEqual([]);
			expect(dreams(h.session.sessionManager.getEntries())).toEqual([]);
		});

		it("records nothing in a child session", async () => {
			const linked = SessionManager.create(env.workspace.cwd, env.workspace.sessionDir);
			linked.appendCustomEntry("pi-extensions.session-link", { kind: "subagent", parentSessionId: "parent" });
			const sessions = [await env.start({ sessionManager: linked }), await env.start({ bindAsChild: true })];
			for (const [index, h] of sessions.entries()) {
				(await dream(h)).finish();
				await ended(index + 1);
				expect(currentDream()).toMatchObject({ outcome: "completed" });
				expect(dreams(h.session.sessionManager.getEntries())).toEqual([]);
			}
		});
	});
});
