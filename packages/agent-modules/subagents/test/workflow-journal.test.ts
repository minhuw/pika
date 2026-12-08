import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { appendJournal, journalKey, readJournal, type WorkflowJournalEntry } from "../src/workflow/journal.js";
import type { WorkflowSpawnRequest, WorkflowSpawnResult } from "../src/workflow/runtime.js";
import { agentEntries, createTempDirs, runWorkflowBody as run, stubWorkflowHost } from "./helpers/suite-b-fixtures.js";

const stubHost = (reply?: (r: WorkflowSpawnRequest) => WorkflowSpawnResult) =>
	stubWorkflowHost((req) => (reply ? reply(req) : { ok: true, text: `live:${req.prompt}` }));

function recorder() {
	const entries: WorkflowJournalEntry[] = [];
	return { entries, append: (entry: WorkflowJournalEntry) => entries.push(entry) };
}

describe("journalKey", () => {
	it("is stable for identical calls and separates differing prompt/config", () => {
		expect(journalKey({ prompt: "a" })).toBe(journalKey({ prompt: "a" }));
		expect(journalKey({ prompt: "a" })).not.toBe(journalKey({ prompt: "b" }));
		expect(journalKey({ prompt: "a", label: "x" })).toBe(journalKey({ prompt: "a", label: "x" }));

		const base = { prompt: "audit" };
		const keys = new Set([
			journalKey(base),
			journalKey({ ...base, model: "haiku" }),
			journalKey({ ...base, agentType: "recon" }),
			journalKey({ ...base, effort: "high" }),
			journalKey({ ...base, isolation: "worktree" }),
			journalKey({ ...base, gate: "npm test" }),
			journalKey({ ...base, label: "one" }),
		]);
		expect(keys.size).toBe(7);
	});
});

describe("journal files", () => {
	const tmp = createTempDirs("wf-journal-");
	let dir: string;
	beforeEach(() => {
		dir = tmp.dir();
	});
	afterEach(() => tmp.cleanup());

	it("round-trips entries in position order, handles missing/torn/junk files", () => {
		const path = join(dir, "run.jsonl");
		appendJournal(path, { index: 1, key: "k1", ok: true, text: "second" });
		appendJournal(path, { index: 0, key: "k0", ok: true, text: "first" });
		expect(readJournal(path)).toEqual([
			{ index: 0, key: "k0", ok: true, text: "first" },
			{ index: 1, key: "k1", ok: true, text: "second" },
		]);
		expect(readJournal(join(dir, "nope.jsonl"))).toEqual([]);

		const torn = join(dir, "torn.jsonl");
		appendJournal(torn, { index: 0, key: "k0", ok: true, text: "kept" });
		writeFileSync(torn, `${readFileSync(torn, "utf-8")}{"index":1,"key":"k1"`, "utf-8");
		expect(readJournal(torn)).toEqual([{ index: 0, key: "k0", ok: true, text: "kept" }]);

		const junk = join(dir, "junk.jsonl");
		writeFileSync(junk, '{"index":"one","key":"k","ok":true}\n[]\nnull\n', "utf-8");
		expect(readJournal(junk)).toEqual([]);
	});
});

describe("replay", () => {
	const twoAgents = 'const a = await agent("first");\nconst b = await agent("second");\nreturn [a, b];';

	it("records calls, replays identical runs, re-records replayed entries, marks cached rows, and runs empty journals live", async () => {
		const first = recorder();
		const r1 = await run(twoAgents, { host: stubHost().host, journal: first });
		expect(r1.status).toBe("completed");
		expect(first.entries).toEqual([
			{ index: 0, key: journalKey({ prompt: "first" }), ok: true, text: "live:first" },
			{ index: 1, key: journalKey({ prompt: "second" }), ok: true, text: "live:second" },
		]);

		const secondHost = stubHost();
		const secondJournal = recorder();
		const r2 = await run(twoAgents, {
			host: secondHost.host,
			journal: { entries: first.entries, append: secondJournal.append },
		});
		expect(r2).toMatchObject({ value: ["live:first", "live:second"], replayedCount: 2, agentCount: 2 });
		expect(secondHost.calls).toHaveLength(0);
		expect(secondJournal.entries).toEqual(first.entries);
		const doneReplayed = agentEntries(r2.progress).filter((e) => e.state === "done");
		expect(doneReplayed).toHaveLength(2);
		expect(doneReplayed.every((e) => e.cached === true)).toBe(true);

		const liveStub = stubHost();
		const rLive = await run(twoAgents, { host: liveStub.host, journal: { entries: [] } });
		expect(rLive.replayedCount).toBe(0);
		expect(liveStub.calls).toHaveLength(2);
		expect(
			agentEntries(rLive.progress)
				.filter((e) => e.state === "done")
				.some((e) => e.cached),
		).toBe(false);
	});

	it("stops replaying at first changed or failed call (prefix rule)", async () => {
		const first = recorder();
		await run(twoAgents, { host: stubHost().host, journal: first });
		const s1 = stubHost(() => ({ ok: true, text: "fresh" }));
		const rEdit = await run('const a = await agent("first");\nconst b = await agent("second, edited");\nreturn [a, b];', {
			host: s1.host,
			journal: { entries: first.entries },
		});
		expect(rEdit).toMatchObject({ value: ["live:first", "fresh"], replayedCount: 1 });
		expect(s1.calls.map((c) => c.prompt)).toEqual(["second, edited"]);

		const three = recorder();
		await run('await agent("one");\nawait agent("two");\nreturn await agent("three");', { host: stubHost().host, journal: three });
		const s2 = stubHost(() => ({ ok: true, text: "fresh" }));
		const rPrefix = await run('await agent("one");\nawait agent("two, edited");\nreturn await agent("three");', {
			host: s2.host,
			journal: { entries: three.entries },
		});
		expect(rPrefix.replayedCount).toBe(1);
		expect(s2.calls.map((c) => c.prompt)).toEqual(["two, edited", "three"]);

		const failRec = recorder();
		let attempt = 0;
		await run(twoAgents, {
			host: stubHost(() => (attempt++ === 1 ? { ok: false, error: "boom" } : { ok: true, text: "fine" })).host,
			journal: failRec,
		});
		expect(failRec.entries[1]).toEqual({ index: 1, key: failRec.entries[1].key, ok: false });
		const retryStub = stubHost(() => ({ ok: true, text: "retried" }));
		const rRetry = await run(twoAgents, { host: retryStub.host, journal: { entries: failRec.entries } });
		expect(rRetry).toMatchObject({ value: ["fine", "retried"], replayedCount: 1 });
		expect(retryStub.calls.map((c) => c.prompt)).toEqual(["second"]);
	});

	it("handles resume interactions and parallel fan-out replay", async () => {
		const body = 'await agent("first", { label: "a" });\nreturn await agent("follow up", { resume: "a" });';
		const resuming = stubWorkflowHost({
			includeOptional: true,
			reply: (req) => ({ ok: true, text: `live:${req.prompt}` }),
		}).host;
		const first = recorder();
		const one = await run(body, { host: resuming, journal: first });
		expect(one).toMatchObject({ status: "completed", value: "resumed:follow up" });
		expect(first.entries[1].resumed).toBe(true);

		const two = await run(body, { host: resuming, journal: { entries: first.entries } });
		expect(two).toMatchObject({ status: "completed", value: "resumed:follow up", replayedCount: 0 });

		const plain = recorder();
		await run('await agent("first", { label: "a" });\nreturn null;', { host: stubHost().host, journal: plain });
		const edited = await run('await agent("first", { label: "a" });\nreturn await agent("more", { resume: "a" });', {
			host: {
				...stubHost().host,
				async resumeAgent() {
					return { ok: true, text: "x" };
				},
			},
			journal: { entries: plain.entries },
		});
		expect(edited.status).toBe("failed");
		expect(edited.error).toContain("was replayed from the resume journal");
		expect(edited.error).toContain("Re-run without resumeFromRunId");

		const fanout = 'return await parallel([() => agent("a"), () => agent("b"), () => agent("c")]);';
		const fanRec = recorder();
		await run(fanout, { host: stubHost().host, journal: fanRec });
		const fanStub = stubHost();
		const fanReplay = await run(fanout, { host: fanStub.host, journal: { entries: fanRec.entries }, concurrency: 1 });
		expect(fanReplay.value).toEqual(["live:a", "live:b", "live:c"]);
		expect(fanStub.calls).toHaveLength(0);
	});
});
