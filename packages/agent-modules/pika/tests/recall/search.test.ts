import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PREAMBLE } from "../../recall/format.ts";
import { PROJECT_CONFIG } from "../../repository.ts";
import { git } from "../support/runtime.ts";
import { recallSuite } from "./support/runtime.ts";

const env = recallSuite({ autoStart: false });
const GROUPS = [
	{
		sessionId: "s-1", sessionTitle: "Fix the  parser\nbug", project: "pi-extensions", lastAt: "2026-10-30T09:15:00.000Z", matches: 12,
		hits: [
			{ sessionId: "s-1", sessionTitle: "Fix the parser bug", seq: 41, entryId: "e41", kind: "assistant", snippet: "we &lt;b&gt;<mark>refactor</mark> the <mark>parser</mark> &amp; tokenizer &quot;now&quot; &#39;ok&#39; &#x2713;", at: "2026-10-30T09:00:00.000Z" },
			{ sessionId: "s-1-child", sessionTitle: "Fix the parser bug", seq: 7, entryId: "e7", kind: "tool-result", snippet: "<mark>parser</mark>.ts:\n  12 lines", at: "2026-10-29T08:00:00.000Z" },
		],
	},
	{ sessionId: "s-2", sessionTitle: "", matches: 1, hits: [{ sessionId: "s-2", sessionTitle: "", seq: 0, entryId: "e0", kind: "user", snippet: "the <mark>parser</mark>", at: "2026-01-02T00:00:00.000Z" }] },
];

it("searches sessions via daemon IPC, excluding the current session, and formats the hits", async () => {
	env.pika.routes.set("search", { body: { items: GROUPS, nextCursor: null } });
	const h = await env.session();
	const result = await env.call("recall_search", { query: 'parser "refactor it"' }, h);
	expect(result.isError).toBe(false);
	const [request] = env.pika.requestsTo("search");
	expect(Object.fromEntries(request!.query)).toEqual({ q: 'parser "refactor it"', group: "session", sort: "relevance", limit: "8", exclude: h.session.sessionId });
	expect(result.text).toBe([
		PREAMBLE,
		'2 past sessions match "parser \\"refactor it\\"" in every project, best match first:', "",
		'1. "Fix the parser bug"',
		"   sessionId s-1 · project pi-extensions · last active 2026-10-30 · 12 matches",
		'   - assistant · seq 41 · 2026-10-30: we <b>«refactor» the «parser» & tokenizer "now" \'ok\' ✓',
		"   - tool-result · seq 7 · in child session s-1-child · 2026-10-29: «parser».ts: 12 lines", "",
		'2. "untitled"',
		"   sessionId s-2 · project unknown · last active unknown · 1 match",
		"   - user · seq 0 · 2026-01-02: the «parser»", "",
		"Read a session with recall_read({ sessionId }) for its overview and turns, or recall_read({ sessionId, seq }) for the entries around a hit.",
	].join("\n"));
	expect(result.details).toEqual({ query: 'parser "refactor it"', sort: "relevance", limit: 8, sessionIds: ["s-1", "s-2"] });
});

it("passes sort and limit, says when nothing matches, and rejects limits outside 1 to 20", async () => {
	env.pika.routes.set("search", { body: { items: [], nextCursor: null } });
	const h = await env.session();
	const result = await env.call("recall_search", { query: "nothing", sort: "newest", limit: 20 }, h);
	expect(Object.fromEntries(env.pika.requestsTo("search")[0]!.query)).toMatchObject({ sort: "newest", limit: "20" });
	expect(result).toMatchObject({ isError: false, text: `${PREAMBLE}\nNo past session matches "nothing" in every project.` });
	expect((await env.call("recall_search", { query: "x", limit: 50 }, h)).isError).toBe(true);
	expect(env.pika.requests).toHaveLength(1);

	const blankOpts = await env.call("recall_search", { query: "nothing", scope: "", project: " ", sort: "", limit: 0 }, h);
	expect(blankOpts.isError).toBe(false);
	expect(Object.fromEntries(env.pika.requestsTo("search")[1]!.query)).toMatchObject({ sort: "relevance", limit: "8" });
});

it("resolves scope project via git project identity (explicit project wins) and falls back to cwd basename", async () => {
	env.pika.routes.set("search", { body: { items: [], nextCursor: null } });
	git(env.workspace.cwd, "init", "-q");
	await mkdir(join(env.workspace.cwd, ".pi", "pika"), { recursive: true });
	await writeFile(join(env.workspace.cwd, PROJECT_CONFIG), JSON.stringify({ project: "the-repo" }));
	const h = await env.session();
	const scoped = await env.call("recall_search", { query: "x", scope: "project" }, h);
	for (const args of [{ query: "x", scope: "project", project: "other" }, { query: "x", project: "named" }, { query: "x", scope: "all" }] as Record<string, string>[]) {
		await env.call("recall_search", args, h);
	}
	expect(scoped.text).toContain('No past session matches "x" in project the-repo.');
	expect(scoped.details).toMatchObject({ project: "the-repo" });

	const plainDir = join(env.workspace.root, "plain-project");
	await mkdir(plainDir, { recursive: true });
	const hPlain = await env.session({ cwd: plainDir });
	await env.call("recall_search", { query: "x", scope: "project" }, hPlain);
	expect(env.pika.requestsTo("search").map((r) => r.query.get("project"))).toEqual(["the-repo", "other", "named", null, "plain-project"]);
});

it("registers every tool in every mode, with prompt guidance, even without daemon IPC", async () => {
	env.workspace.disableDaemon();
	const h = await env.session({ mode: "print" });
	expect(h.session.getActiveToolNames()).toEqual(expect.arrayContaining(["recall_search", "recall_read", "recall_herder"]));
	for (const snippet of ["recall_search", "Use recall_search when the user refers to earlier work", "Use recall_herder when the user asks how an earlier Herder run went"]) {
		expect(h.session.systemPrompt).toContain(snippet);
	}
});
