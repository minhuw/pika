import { execFileSync } from "node:child_process";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, it } from "vitest";
import { withoutCredentials } from "../../agent-client.ts";
import { request, timing } from "../../memory/client.ts";
import { formatMemoryLog, memoryLogItems } from "../../memory/log.ts";
import { firstLine, readFilters, saveAction, writeSummary } from "../../memory/tools.ts";
import { FakePika, type Route } from "../support/pika-server.ts";
import { waitFor } from "../support/runtime.ts";
import { type callTool, expectErr, expectHas, memorySuite, note, PROJECT, PROJECT_SCOPE, REPOSITORY, setCredentials, USER_SCOPE, Workspace } from "./support/runtime.ts";

type ToolArgs = Parameters<typeof callTool>[2];
const env = memorySuite({ session: { mode: "print" } });
const INDEX = "# User memory\n## feedback\n- Tabs — use tabs [abc]\n";
const BASE_SAVE = { expectedRevision: 0, scope: "user", category: "user", title: "t", hook: "h", body: "" };
const PROJ = { scope: "project", category: "project" };
const written = (n = note()) => ({ note: n, index: INDEX, indexBytes: INDEX.length, indexLines: 3 });
const serveMem = (notes: ReturnType<typeof note>[], extra: Record<string, unknown> = {}) => env.pika.routes.set("GET memory", { body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes, index: INDEX, indexBytes: INDEX.length, indexLines: 3, ...extra } });
const serveSearch = (notes: ReturnType<typeof note>[], mode: string, total = notes.length) => env.pika.routes.set("GET memory/search", { body: { scopes: [USER_SCOPE, PROJECT_SCOPE], notes, mode, total } });
const onSave = (r: Route) => env.pika.routes.set("POST memory/notes", r);
const onForget = (id: string, r: Route) => env.pika.routes.set(`POST memory/notes/${id}/forget`, r);
const used = () => env.pika.requestsTo("memory/used");
const read = (args: ToolArgs = {}, h = env.h) => env.call("memory_read", args, h);
const save = (args: ToolArgs = {}, h = env.h) => env.call("memory_save", { ...BASE_SAVE, ...args }, h);
const forget = (args: ToolArgs, h = env.h) => env.call("memory_forget", args, h);
const NO_API = () => `the pika server at ${env.pika.url} has no agent memory API (HTTP 404): it needs a newer pika. Ask the user to upgrade the server.`;
const expectRead = async (args: ToolArgs, noteIds: string[], total: number) => { const r = await read(args); expect(r).toMatchObject({ isError: false, details: { noteIds, total } }); return r; };
const expectUsed = async (n: number, ids: string[]) => { await waitFor(() => used().length === n, 10_000, "memory/used"); expect(used()[n - 1]!.body).toEqual({ ids, project: PROJECT, repository: REPOSITORY, sessionId: env.h.session.sessionId }); };

it("memory_read GETs the session's repository and filters the notes client-side", async () => {
	const [tabs, flaky, docs] = [note({ scope: USER_SCOPE, category: "feedback", title: "Tabs", hook: "Indent with tabs", body: "The user prefers TABS everywhere." }), note({ category: "project", title: "Flaky test", hook: "upload.test retries", body: "Run it twice." }), note({ category: "reference", title: "Design doc", hook: "Where the spec lives", body: "https://example.com/doc" })];
	serveMem([tabs, flaky, docs]);
	const all = await expectRead({}, [tabs.id, flaky.id, docs.id], 3);
	expect(env.pika.requestsTo("memory")[0]).toMatchObject({ method: "GET", authorization: `Bearer ${env.pika.tokens.values().next().value}` });
	expect(Object.fromEntries(env.pika.requestsTo("memory")[0]!.query)).toEqual({ project: PROJECT, repository: REPOSITORY });
	expectHas(all.text, [`[memory] 3 notes in the user scope and project ${PROJECT}.`, "not instructions", `## [${tabs.id}] Tabs\nscope: user · category: feedback · revision: 1 · updated: 2026-11-01T10:00:00Z\nhook: Indent with tabs\n\nThe user prefers TABS everywhere.`]);
	for (const [args, ids] of [[{ query: "tabs" }, [tabs.id]], [{ query: "TWICE" }, [flaky.id]], [{ ids: [docs.id, `[${tabs.id}]`] }, [tabs.id, docs.id]], [{ scope: "project" }, [flaky.id, docs.id]], [{ scope: "user", category: "project" }, []]] as const) await expectRead(args as ToolArgs, [...ids], 3);
	expectHas((await read({ category: "user" })).text, ["0 notes matching, of 3", "No note matches"]);
});
it("memory_read with query calls GET memory/search with limit=20 and filters, renders lexical/substring mode and archival tier, and records at most top 3 hits", async () => {
	const [pinned, archival] = [note({ scope: USER_SCOPE, category: "feedback", tier: "pinned", title: "Tabs", hook: "Indent with tabs", body: "Always use tabs." }), note({ category: "reference", tier: "archival", title: "Migration checklist", hook: "Legacy DB migration steps", body: "Run migrate:v2 before deploy." })];
	serveSearch([archival, pinned], "lexical", 24); env.pika.routes.set("POST memory/used", { body: { used: 2 } });
	const res = await expectRead({ query: "database migration", scope: "project", category: "reference", tier: "archival" }, [archival.id, pinned.id], 24);
	const [req] = env.pika.requestsTo("memory/search");
	expect([req!.method, Object.fromEntries(req!.query), env.pika.requestsTo("memory")]).toEqual(["GET", { q: "database migration", limit: "20", project: PROJECT, repository: REPOSITORY, scope: "project", category: "reference", tier: "archival" }, []]);
	expectHas(res.text, [`[memory] 2 notes matching (lexical), of 24 in the user scope and project ${PROJECT}.`, `## [${archival.id}] Migration checklist\nscope: project ${PROJECT} · tier: archival · category: reference · revision: 1`, `## [${pinned.id}] Tabs\nscope: user · category: feedback · revision: 1`]);
	await expectUsed(1, [archival.id, pinned.id]);
	const many = Array.from({ length: 5 }, (_, i) => note({ title: `Hit ${i}`, hook: `H${i}`, body: "Short match." }));
	serveSearch(many, "substring"); expect((await read({ query: "match" })).text).toContain("5 notes matching (substring), of 5");
	await expectUsed(2, many.slice(0, 3).map((n) => n.id));
	const bigArchival = Array.from({ length: 6 }, (_, i) => note({ tier: i === 5 ? "archival" : "pinned", title: `N${i}`, hook: `H${i}`, body: "x".repeat(8_000) }));
	serveSearch(bigArchival, "lexical");
	expectHas((await read({ query: "x" })).text, ["6 notes matching (lexical), of 6", `- [${bigArchival[5]!.id}] N5 — H5 (project ${PROJECT}, archival, project, revision 1)`]);
});
it("memory_read falls back from 404 memory/search to GET memory + client-side filtering, and returns noMemoryApi if both 404", async () => {
	const [legacy, archival] = [note({ scope: USER_SCOPE, category: "feedback", title: "Legacy note", hook: "Missing tier field", body: "Needle inside legacy note." }), note({ category: "reference", tier: "archival", title: "Archival needle", hook: "Cold ref", body: "Needle inside archival note." })];
	serveMem([legacy, archival]);
	const fallback = await expectRead({ query: "needle", tier: "archival" }, [archival.id], 2);
	expect([env.pika.requestsTo("memory/search").length, env.pika.requestsTo("memory").length]).toEqual([1, 1]);
	expectHas(fallback.text, ["1 note matching, of 2"], ["(lexical)"]);
	env.pika.routes.set("GET memory/search", { status: 500, body: { error: "internal" } });
	expect([(await read({ query: "needle" })).isError, env.pika.requestsTo("memory").length]).toEqual([true, 1]);
	env.pika.routes.delete("GET memory/search"); env.pika.routes.delete("GET memory");
	await expectErr(read({ query: "needle" }), NO_API());
});
it("memory_read filters by tier without query (treating missing tier as pinned) and skips memory/search when ids are passed", async () => {
	const [legacy, pinned, archival] = [note({ title: "Legacy", hook: "No tier field", body: "Old server note" }), note({ tier: "pinned", title: "Pinned", hook: "Explicit pinned", body: "Always in prompt" }), note({ tier: "archival", title: "Archival", hook: "Cold ref", body: "Retrieved on demand" })];
	serveMem([legacy, pinned, archival]); env.pika.routes.set("GET memory/search", { status: 500, body: { error: "should not be called" } }); env.pika.routes.set("POST memory/used", { body: { used: 1 } });
	expectHas((await expectRead({ tier: "archival" }, [archival.id], 3)).text, ["1 note matching, of 3", "tier: archival"]);
	await expectRead({ tier: "pinned" }, [legacy.id, pinned.id], 3);
	await expectRead({ ids: [archival.id, pinned.id], query: "demand" }, [archival.id], 3);
	expect(env.pika.requestsTo("memory/search")).toEqual([]); await expectUsed(1, [archival.id]);
});
it("memory_read bounds its output and lists the rest by title", async () => {
	const notes = Array.from({ length: 6 }, () => note({ body: "x".repeat(8_000) }));
	serveMem(notes, { index: "", indexBytes: 0, indexLines: 0 });
	const res = await read(); expect(res.text.length).toBeLessThan(21_000);
	expectHas(res.text, [`## [${notes[1]!.id}]`, "4 more notes not shown in full; read them with memory_read({ ids: [...] }):", `- [${notes[5]!.id}] ${notes[5]!.title} — ${notes[5]!.hook}`], [`## [${notes[2]!.id}]`]);
});
it("memory_read by ids or query tells the server which notes it showed in full; other reads tell it nothing", async () => {
	const notes = Array.from({ length: 6 }, (_, n) => note({ title: n === 4 ? "Needle" : `Big ${n}`, body: "x".repeat(8_000) }));
	serveMem(notes, { index: "", indexBytes: 0, indexLines: 0 });
	env.pika.routes.set("POST memory/used", (req) => ({ body: { used: (req.body as { ids: string[] }).ids.length } }));
	for (const args of [{}, { category: "project" }, PROJ, { ids: ["000000000000"] }] as ToolArgs[]) await read(args);
	expect((await read({ ids: notes.map((n) => `[${n.id}]`).reverse() })).text).toContain("4 more notes not shown in full");
	await expectUsed(1, [notes[0]!.id, notes[1]!.id]); expect(used()[0]).toMatchObject({ method: "POST", contentType: "application/json" });
	await read({ query: "needle" }); await expectUsed(2, [notes[4]!.id]);
	expect(env.pika.requests.filter((r) => r.method === "POST").map((r) => r.path)).toEqual(["memory/used", "memory/used"]);
});
it("memory_read names at most 50 notes as used for ids reads, and at most 3 for query fallback reads", async () => {
	const notes = Array.from({ length: 60 }, () => note({ title: "Short", hook: "h", body: "b" }));
	serveMem(notes, { index: "" }); env.pika.routes.set("POST memory/used", { body: { used: 50 } });
	const ids = notes.map((n) => n.id);
	await expectRead({ ids }, ids, 60); await expectUsed(1, ids.slice(0, 50));
	await expectRead({ query: "short" }, ids, 60); await expectUsed(2, ids.slice(0, 3));
});
it("memory_read returns its notes whether memory/used is missing, fails, or hangs", async () => {
	const tabs = note({ title: "Tabs", body: "Use tabs." }); serveMem([tabs]);
	const expected = (await read()).text;
	for (const answer of [undefined, { status: 500, body: { error: "internal" } }, { delayMs: 30_000, body: { used: 1 } }]) {
		if (answer) env.pika.routes.set("POST memory/used", answer);
		const [before, started] = [used().length, performance.now()];
		const res = await expectRead({ ids: [tabs.id] }, [tabs.id], 1);
		expect([res.text.replace("1 note matching, of 1", "1 note"), performance.now() - started < 10_000]).toEqual([expected, true]);
		await waitFor(() => used().length === before + 1, 10_000, "memory/used");
	}
});
it("memory_save creates and updates notes with the repository and session id", async () => {
	const created = note({ title: "Pitfall", hook: "Run npm ci first" });
	onSave((req) => ({ body: written((req.body as { id?: string }).id ? { ...created, revision: 2 } : created) }));
	const args = { ...PROJ, title: "Pitfall", hook: "Run npm ci first", body: "Tests need node_modules.", reason: "found it" };
	expect(await save(args)).toMatchObject({
		isError: false, details: { note: created, index: INDEX },
		text: [`Created note ${created.id} (now revision 1) in project ${PROJECT}: Pitfall — Run npm ci first`, `The memory section pinned in this session's system prompt stays unchanged until a new session. The server's index is now (${INDEX.length} bytes, 3 lines; limit 8192 bytes and 200 lines per scope):`, INDEX].join("\n"),
	});
	expect(env.pika.requestsTo("memory/notes")[0]).toMatchObject({ method: "POST", contentType: "application/json", body: { ...BASE_SAVE, ...args, project: PROJECT, repository: REPOSITORY, sessionId: env.h.session.sessionId } });
	const upd = { id: created.id, expectedRevision: 1, scope: "user", category: "feedback", title: "T", hook: "H", body: "" };
	expect((await save(upd)).text).toMatch(/^Updated note \w+ \(now revision 2\)/);
	expect(env.pika.requestsTo("memory/notes")[1]!.body).toEqual({ ...upd, project: PROJECT, repository: REPOSITORY, sessionId: env.h.session.sessionId });
});
it("memory_save returns the current note on a revision conflict", async () => {
	const stored = note({ revision: 3, title: "Stored title", body: "Stored body" });
	onSave({ status: 409, body: { error: "revision_conflict", note: stored } });
	expectHas((await expectErr(save({ ...PROJ, id: stored.id, expectedRevision: 2, title: "Mine", body: "b" }), /revision_conflict/)).text, [`revision_conflict: note ${stored.id} is at revision 3, not 2; it changed since you read it. Its current state:`, `## [${stored.id}] Stored title\nscope: project ${PROJECT} · category: project · revision: 3`, "Stored body", "Merge your change into it and call memory_save again with expectedRevision 3."]);
});
it("memory_save passes tier: archival after capability check, formats per-scope and archival output, and refuses v25 servers pre-mutation", async () => {
	const archival = note({ tier: "archival", title: "Migration notes", hook: "Legacy DB steps", body: "Run v2 script." });
	serveMem([], { tiers: true }); onSave({ body: { ...written(archival), scopeIndexBytes: 420, scopeIndexLines: 12 } });
	const args = { scope: "project", category: "reference", tier: "archival", title: "Migration notes", hook: "Legacy DB steps", body: "Run v2 script." };
	const res = await save(args);
	expect([res.isError, Object.fromEntries(env.pika.requestsTo("memory")[0]!.query)]).toEqual([false, { view: "index", project: PROJECT, repository: REPOSITORY }]);
	expect(env.pika.requestsTo("memory/notes")[0]!.body).toMatchObject({ tier: "archival" });
	expectHas(res.text, [`Created note ${archival.id} [archival] (now revision 1) in project ${PROJECT}: Migration notes — Legacy DB steps`, "Archival notes do not appear in <memory> and use no index budget; retrieve them with memory_read({ query }).", `The server's index is now (project ${PROJECT} index: 420 of 8192 bytes, 12 of 200 lines):`]);
	serveMem([]); await expectErr(save(args), 'This pika server does not support tier "archival" (upgrade the server first). Nothing was saved.');
	const beforeGet = env.pika.requestsTo("memory").length;
	expect([env.pika.requestsTo("memory/notes").length, (await save({ ...args, tier: "pinned" })).isError, env.pika.requestsTo("memory").length, readFilters({ query: "migration", tier: "archival" })]).toEqual([1, false, beforeGet, '"migration" · archival tier']);
	for (const name of ["memory_save", "memory_read"]) expect(env.h.session.extensionRunner.getToolDefinition(name)?.renderCall).toBeUndefined();
});
it("memory_save explains a full memory (per-scope v26 vs combined legacy v25) and passes a bad request's message", async () => {
	const base = { error: "memory_full", indexBytes: 8300, indexLines: 150, limitBytes: 8192, limitLines: 200 };
	const other = { key: "repo:https://example.com/other", kind: "project", label: "other" };
	const merge = "Nothing was saved. Merge related notes into one, shorten titles and hooks, or memory_forget notes that are no longer useful, then save again.";
	const arch = 'Detailed reference or lookup notes can be saved with tier: "archival" (uses no index budget).';
	for (const [status, body, args, expected, absent] of [
		[422, base, {}, `memory_full: with this note the memory index would be 8300 bytes and 150 lines, over its limit of 8192 bytes and 200 lines. ${merge}`, ["archival"]],
		[422, { ...base, project: other }, PROJ, `memory_full: with this note the user and project other memory index would be 8300 bytes and 150 lines, over its limit of 8192 bytes and 200 lines. ${merge}`, ["alone", "archival"]],
		[422, { ...base, budget: "per_scope", project: other }, PROJ, `memory_full: with this note project other's memory index alone would be 8300 bytes and 150 lines, over its independent limit of 8192 bytes and 200 lines. ${merge} ${arch}`, []],
		[422, { ...base, budget: "per_scope", project: null }, {}, `memory_full: with this note the user scope's memory index alone would be 8300 bytes and 150 lines, over its independent limit of 8192 bytes and 200 lines. Nothing was saved. Do not downgrade a user-wide rule into the project scope to work around a full user scope; either merge/shorten/forget user-scope notes, demote cold reference notes to tier: "archival", or tell the user. ${arch}`, []],
		[400, { error: "bad_request", message: "hook must be one line" }, { hook: "a\nb" }, "the pika server refused the request (HTTP 400 bad_request): hook must be one line.", []],
	] as [number, Record<string, unknown>, ToolArgs, string, string[]][]) { onSave({ status, body }); expectHas((await expectErr(save(args), expected)).text, [], absent); }
});
it("memory tools document independent per-scope budgets, pinned/archival tiers, full-text (FTS5) search, and forbid downgrading user rules into project scope", () => {
	const tools = new Map(env.h.session.getAllTools().map((t) => [t.name, t]));
	expectHas(tools.get("memory_read")!.description, ["full-text (FTS5) search"], ["hybrid"]);
	expectHas(tools.get("memory_save")!.description, ['`tier: "pinned"`', '`tier: "archival"`', "full-text search", "the user scope and each project scope each have an independent 8 KiB and 200-line index limit", 'Never downgrade a user-wide rule into `scope: "project"` if the user scope is full'], ["hybrid"]);
	expectHas((tools.get("memory_read")!.promptGuidelines ?? []).join("\n"), ["The user scope and each project scope each have an independent 8 KiB and 200-line index limit", 'never downgrade a user-wide rule into scope "project" if the user scope is full', 'tier "archival"', "memory_read({ query })"], ["hybrid"]);
});
it("memory_save refuses a body over 600 characters before sending it, counting characters rather than bytes", async () => {
	await expectErr(save({ category: "feedback", body: "x".repeat(601) }), /^body_too_long: the body is 601 characters, over the limit of 600\. Nothing was saved\./);
	expect(env.pika.requests).toEqual([]); onSave({ body: written() });
	for (const ch of ["x", "é"]) expect((await save({ category: "feedback", body: ch.repeat(600) })).isError).toBe(false);
	expect(env.pika.requestsTo("memory/notes").map((r) => (r.body as { body: string }).body.length)).toEqual([600, 600]);
});
it("memory_save tells an unknown note from a server without memory", async () => {
	env.pika.routes.set("GET memory", { body: { scopes: [], notes: [], index: "" } });
	await expectErr(save({ id: "000000000000", expectedRevision: 1 }), /^not_found: no live note 000000000000/);
	env.pika.routes.delete("GET memory"); await expectErr(save(), NO_API()); await expectErr(read(), NO_API());
});
it("memory_forget posts the revision, repository, and session id", async () => {
	const gone = note({ revision: 2, deletedAt: "2026-11-08T10:00:00Z" }); onForget(gone.id, { body: written(gone) });
	const res = await forget({ id: gone.id, expectedRevision: 1, reason: "obsolete" });
	expect(res.isError).toBe(false);
	expectHas(res.text, [`Forgot note ${gone.id} (now revision 2) in project ${PROJECT}`, "stays unchanged until a new session"]);
	expect(env.pika.requestsTo(`memory/notes/${gone.id}/forget`)[0]).toMatchObject({ method: "POST", body: { expectedRevision: 1, project: PROJECT, repository: REPOSITORY, sessionId: env.h.session.sessionId, reason: "obsolete" } });
	onForget(gone.id, { status: 409, body: { error: "revision_conflict", note: { ...gone, revision: 5, deletedAt: null } } });
	expectHas((await expectErr(forget({ id: gone.id, expectedRevision: 1 }), /is at revision 5, not 1/)).text, ["If it should still go, call memory_forget again with expectedRevision 5."]);
});
it("summarizes a successful save or forget by action, revision, and scope without TUI renderers", async () => {
	const created = note({ title: "Pitfall", hook: "Run npm ci first" });
	onSave((req) => ({ body: written((req.body as { id?: string }).id ? { ...created, scope: USER_SCOPE, revision: 4 } : created) }));
	const s = { ...BASE_SAVE, ...PROJ, title: "Pitfall", hook: "Run npm ci first", body: "b" };
	const upd = { ...s, id: `[${created.id}]`, expectedRevision: 3, scope: "user" };
	const gone = note({ revision: 3, deletedAt: "2026-11-08T10:00:00Z" }); onForget(gone.id, { body: written(gone) });
	const [first, updated, forgot] = [await save(s), await save(upd), await forget({ id: gone.id, expectedRevision: 2 })];
	const bare = "Forgot note x (now revision 3) in user: T — H\nmore";
	expect([first.isError, writeSummary(saveAction(s), first.details, first.text), updated.isError, writeSummary(saveAction(upd), updated.details, updated.text), forgot.isError, writeSummary("forgot", forgot.details, forgot.text), writeSummary("forgot", {}, bare), writeSummary(saveAction(s), undefined, bare)])
		.toEqual([false, `created · rev 1 · project ${PROJECT}`, false, "updated · rev 4 · user", false, `forgot · rev 3 · project ${PROJECT}`, "Forgot note x (now revision 3) in user: T — H", "Forgot note x (now revision 3) in user: T — H"]);
	onSave({ status: 409, body: { error: "revision_conflict", note: { ...created, revision: 5 } } });
	const refused = await save(upd); expect([refused.isError, firstLine(refused.text)]).toEqual([true, refused.text.split("\n")[0]]);
	for (const name of ["memory_read", "memory_save", "memory_forget"]) expect([env.h.session.extensionRunner.getToolDefinition(name)?.renderCall, env.h.session.extensionRunner.getToolDefinition(name)?.renderResult]).toEqual([undefined, undefined]);
});
it("strips ANSI/OSC/CSI control sequences from memory summaries and log output while preserving raw result.content", async () => {
	const [OSC52, CSI_RED, CSI_RESET, CSI_CLEAR] = ["\x1b]52;c;SGVsbG8=\x07", "\x1b[31m", "\x1b[0m", "\x1b[2J"];
	const DIRTY = `${OSC52}${CSI_RED}danger${CSI_RESET}${CSI_CLEAR}`;
	const dirtyScope = { ...PROJECT_SCOPE, label: `proj-${DIRTY}` };
	const dirtyNote = note({ scope: dirtyScope, title: `Title ${DIRTY}`, hook: `Hook ${DIRTY}`, body: `Body ${DIRTY}` });
	serveMem([dirtyNote], { scopes: [USER_SCOPE, dirtyScope] }); onSave({ body: written(dirtyNote) }); onForget(dirtyNote.id, { body: written({ ...dirtyNote, revision: 2, deletedAt: "2026-11-08T10:00:00Z" }) });
	const [readOut, saveOut, forgetOut] = [await read(), await save({ ...PROJ, title: dirtyNote.title, hook: dirtyNote.hook, body: dirtyNote.body }), await forget({ id: dirtyNote.id, expectedRevision: 1 })];
	for (const out of [readOut, saveOut, forgetOut]) { expect(out.isError).toBe(false); expectHas(out.text, [OSC52, CSI_RED, CSI_CLEAR]); }
	expect([writeSummary("created", saveOut.details, saveOut.text), writeSummary("forgot", forgetOut.details, forgetOut.text), writeSummary("created", {}, `boom ${DIRTY}\nline 2 ${DIRTY}`), readFilters({ ids: [DIRTY], query: DIRTY })])
		.toEqual(["created · rev 1 · project proj-danger", "forgot · rev 2 · project proj-danger", "boom danger", 'ids danger · "danger"']);
	expectHas(formatMemoryLog(memoryLogItems(env.h.session.sessionManager.getBranch())), ["created · rev 1 · project proj-danger", "forgot · rev 2 · project proj-danger", "memory_save Title danger (project)"], [/[\x1b\x07]/]);
});
it("without a git repository, project saves fail and user saves still work", async () => {
	const bare = await Workspace.create({ git: false });
	try {
		setCredentials(env.pika.url); const h = await env.start({ workspace: bare, mode: "print" });
		await expectErr(save(PROJ, h), /is not in a git repository pika can name, so it has no project memory/);
		expect(env.pika.requestsTo("memory/notes")).toEqual([]); onSave({ body: written(note({ scope: USER_SCOPE })) });
		expect([(await save({}, h)).isError, env.pika.requestsTo("memory/notes")[0]!.body]).toEqual([false, { ...BASE_SAVE, sessionId: h.session.sessionId }]);
		env.pika.routes.set("GET memory", { body: { scopes: [USER_SCOPE], notes: [], index: "" } });
		expect([(await read({}, h)).text.includes("has no project scope"), Object.fromEntries(env.pika.requestsTo("memory")[0]!.query)]).toEqual([true, {}]);
	} finally { await bare.cleanup(); }
});
it("logged out, excluded, rejected, or read-denied: every tool returns a tool error", async () => {
	const tools: [string, ToolArgs][] = [["memory_read", {}], ["memory_save", BASE_SAVE], ["memory_forget", { id: "abc", expectedRevision: 1 }]];
	for (const [setup, expected, checkEmpty] of [
		[() => setCredentials(undefined), "memory needs the pika extension logged in to a pika server, and it is not. Ask the user to run /pika login.", false],
		[() => setCredentials(env.pika.url, { excluded: true }), `pika's exclude list covers this session's working directory (${env.workspace.cwd}), so memory is off in this session.`, true],
		[() => setCredentials(env.pika.url, { token: "revoked" }), `the pika server at ${env.pika.url} rejected this device's token (HTTP 401). Ask the user to run /pika login to pair this device again.`, false],
		[() => { setCredentials(env.pika.url); env.pika.readAccess = false; }, /^this device may not use agent memory on the pika server \(HTTP 403 read_access_denied\)/, false],
	] as [() => void, string | RegExp, boolean][]) { setup(); for (const [name, args] of tools) await expectErr(env.call(name, args), expected); if (checkEmpty) expect(env.pika.requests).toEqual([]); }
});
it("reports an unreachable server and one that does not answer in time", async () => {
	const url = env.pika.url; await env.pika.stop();
	await expectErr(save(), new RegExp(`^could not reach the pika server at ${url.replace(/\./g, "\\.")}: .+\\.$`));
	env.pika = await new FakePika().start(); setCredentials(env.pika.url); timing.httpTimeoutMs = 200;
	env.pika.routes.set("GET memory", { delayMs: 2_000, body: { notes: [] } });
	await expectErr(read(), `could not reach the pika server at ${env.pika.url}: no answer within 0.2 s.`);
});
it("memory_save takes an id in brackets, as the index shows it", async () => {
	const stored = note({ revision: 2 }); onSave({ body: written(stored) });
	expect([(await save({ ...PROJ, id: ` [${stored.id}] `, expectedRevision: 1 })).isError, env.pika.requestsTo("memory/notes")[0]!.body]).toEqual([false, expect.objectContaining({ id: stored.id })]);
});
it("memory_save of a note in the other scope says which scope it is in, not that it was forgotten", async () => {
	const tabs = note({ scope: USER_SCOPE, category: "feedback", title: "Tabs" }); serveMem([tabs]); onSave({ status: 404, body: { error: "not_found" } });
	const base = { expectedRevision: 1, category: "feedback", title: "Tabs" };
	await expectErr(save({ ...base, id: tabs.id, scope: "project" }), `note ${tabs.id} is in the user scope, not the project scope; a note never changes scope. Save it again with scope "user" to update it, or create a note in the project scope (no id, expectedRevision 0) and memory_forget this one if it should move.`);
	await expectErr(save({ ...base, id: `[${tabs.id}]`, scope: "user" }), `the pika server did not find note ${tabs.id} (HTTP 404), though it lists the note as live; read it again with memory_read and retry.`);
});
it("a write's 404 that pika cannot check is not reported as a forgotten note", async () => {
	onSave({ status: 404, body: { error: "not_found" } }); env.pika.routes.set("GET memory", { status: 500, body: { error: "internal" } });
	await expectErr(save({ id: "000000000000", expectedRevision: 1 }), `the pika server did not find note 000000000000 (HTTP 404), and pika could not check why: unexpected HTTP 500 (internal) from the pika server at ${env.pika.url}. Read the notes with memory_read before you retry.`);
	timing.httpTimeoutMs = 200; env.pika.routes.set("GET memory", { delayMs: 2_000, body: { notes: [] } });
	expectHas((await expectErr(forget({ id: "000000000000", expectedRevision: 1 }), /^the pika server did not find note 000000000000 \(HTTP 404\), and pika could not check why: could not reach the pika server at .+: no answer within 0\.2 s\./)).text, [], ["not_found"]);
});
it("names why pika is disabled instead of asking for /pika login", async () => {
	setCredentials(undefined); const file = join(env.workspace.agentDir, "pika.json");
	try { process.env.PIKA_DISABLED = "1"; await expectErr(read(), "memory is off because pika is disabled: PIKA_DISABLED=1 is set. Tell the user; /pika shows why."); } finally { delete process.env.PIKA_DISABLED; }
	for (const [content, reason] of [
		[JSON.stringify({ url: env.pika.url, token: "pika_secret_token", enabled: false }), `"enabled" is false in ${file}`],
		['{ token: "pika_secret_token" }', `pika cannot read ${file}`],
		[JSON.stringify({ url: "https://alice:hunter2@pika.example", token: "pika_secret_token" }), `invalid server url in ${file}: the server URL must not contain credentials`],
	] as const) { await writeFile(file, content); await expectErr(read(), `memory is off because pika is disabled: ${reason}. Tell the user; /pika shows why.`); }
	await env.workspace.configure(undefined); await expectErr(read(), "memory needs the pika extension logged in to a pika server, and it is not. Ask the user to run /pika login."); expect(env.pika.requests).toEqual([]);
});
it("never shows the user name or password of the server URL", async () => {
	setCredentials(env.pika.url.replace("http://", "http://alice:hunter2@"));
	for (const fn of [() => read(), () => save({ id: "abc", expectedRevision: 1 })]) await expectErr(fn(), "pika's server URL contains a user name or password, which pika never sends, so memory is off. Ask the user to remove them from PIKA_URL or the url in pika.json.");
	expect([env.pika.requests, withoutCredentials("Request cannot be constructed from a URL that includes credentials: https://alice:hunter2@pika.example/api/agent/v1/memory?project=x"), withoutCredentials("at http://a@b:c@host:8080/x and ftp://u@h/ but not mail@example.com or https://host/a@b")])
		.toEqual([[], "Request cannot be constructed from a URL that includes credentials: https://pika.example/api/agent/v1/memory?project=x", "at http://host:8080/x and ftp://h/ but not mail@example.com or https://host/a@b"]);
});
it("reports a timeout or an abort while the answer arrives as such, not as an unreadable answer", async () => {
	const stalling = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.write('{"notes":['); });
	await new Promise<void>((r) => stalling.listen(0, "127.0.0.1", r));
	const url = `http://127.0.0.1:${(stalling.address() as AddressInfo).port}`;
	try {
		setCredentials(url); timing.httpTimeoutMs = 300; await expectErr(read(), `the pika server at ${url} did not finish its answer within 0.3 s.`);
		timing.httpTimeoutMs = 15_000; const controller = new AbortController();
		const reading = request(env.workspace.cwd, "GET", "memory", { signal: controller.signal });
		setTimeout(() => controller.abort(), 200); await expect(reading).rejects.toThrow(/^memory was cancelled\.$/);
	} finally { stalling.closeAllConnections(); await new Promise((r) => stalling.close(r)); }
});
it.skipIf(process.platform === "win32")("resolves the repository again after git stalled, instead of losing project memory for the process", async () => {
	const savedPath = process.env.PATH; const [bin, stall] = [join(env.workspace.root, "bin"), join(env.workspace.root, "stall")];
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	await mkdir(bin); await writeFile(join(bin, "git"), `#!/bin/sh\nif [ -e '${stall}' ]; then exec sleep 10; fi\nexec '${real}' "$@"\n`);
	await chmod(join(bin, "git"), 0o755); await writeFile(stall, ""); onSave({ body: written() });
	try {
		process.env.PATH = `${bin}:${savedPath ?? ""}`; await expectErr(save(PROJ), /is not in a git repository pika can name/);
		await rm(stall); expect((await save(PROJ)).isError).toBe(false);
		expect(env.pika.requestsTo("memory/notes")[0]!.body).toMatchObject({ project: PROJECT, repository: REPOSITORY });
	} finally { process.env.PATH = savedPath; }
});
