import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isKnownEvent, makeEvent } from "../../src/journal/events.ts";
import { Journal, journalFs, readJournal } from "../../src/journal/journal.ts";
import { useTempDirs } from "../support/git-fixture.ts";

const tempDir = useTempDirs("herder-journal-");
const journalPath = () => join(tempDir(), "journal.jsonl");
afterEach(() => vi.restoreAllMocks());

describe("journal", () => {
	it("round-trips appended events and reads missing journals as empty", () => {
		expect(readJournal(journalPath())).toEqual([]);
		const journal = new Journal(journalPath());
		const started = journal.append({ t: "run.started", runId: "20260101-000000-abcd", title: "t", base: "b", runtime: "0.1.0", repo: "/r" });
		const decision = journal.append({ t: "decision.recorded", question: "line\nbreak?", answer: "yes" });
		expect(started).toMatchObject({ v: 1, t: "run.started", title: "t" });
		expect(Number.isNaN(Date.parse(started.at))).toBe(false);
		expect(journal.read()).toEqual([started, decision]);
		expect(readFileSync(journal.path, "utf8").split("\n")).toHaveLength(3);
	});

	it("notifies append listeners after the line is durable until they unsubscribe", () => {
		const journal = new Journal(journalPath()), seen: string[] = [];
		const off = journal.onAppend((event) => seen.push(`${event.t}:${readJournal(journal.path).length}`));
		journal.onAppend(() => { throw new Error("listener failure"); });
		journal.append({ t: "decision.recorded", question: "q", answer: "a" });
		off();
		journal.append({ t: "decision.recorded", question: "q2", answer: "a2" });
		expect(seen).toEqual(["decision.recorded:1"]);
		expect(journal.read()).toHaveLength(2);
	});

	it("fsyncs the written file on every append", () => {
		const journal = new Journal(journalPath()), log: Array<[string, number]> = [];
		const { writeSync, fsyncSync } = journalFs;
		vi.spyOn(journalFs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
			log.push(["write", fd]);
			return (writeSync as (...args: unknown[]) => number)(fd, ...rest);
		}) as typeof writeSync);
		vi.spyOn(journalFs, "fsyncSync").mockImplementation((fd) => { log.push(["fsync", fd]); fsyncSync(fd); });
		for (let i = 0; i < 3; i++) {
			log.length = 0;
			journal.append({ t: "plan.updated", sha256: String(i) });
			const written = log.findLastIndex(([call]) => call === "write");
			expect(written).toBeGreaterThanOrEqual(0);
			expect(log.slice(written + 1)).toContainEqual(["fsync", log[written]![1]]);
		}
		expect(journal.read()).toHaveLength(3);
	});

	it.each([["without newline", '{"v":1,"t":"plan.updated","at":"x","sha2'], ["with newline", "{not json\n"]])("ignores a torn final line (%s)", (_label, tail) => {
		const path = journalPath(), first = new Journal(path).append({ t: "plan.updated", sha256: "a" });
		appendFileSync(path, tail);
		expect(readJournal(path)).toEqual([first]);
	});

	it("truncates a torn tail before appending instead of gluing onto it", () => {
		const path = journalPath(), first = new Journal(path).append({ t: "plan.updated", sha256: "a" });
		appendFileSync(path, '{"v":1,"t":"plan.upd');
		const second = new Journal(path).append({ t: "plan.updated", sha256: "b" });
		expect(readJournal(path)).toEqual([first, second]);
		expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
		appendFileSync(path, "garbage\n");
		const third = new Journal(path).append({ t: "plan.updated", sha256: "c" });
		expect(readJournal(path)).toEqual([first, second, third]);
	});

	it("fails closed on corruption before the final line", () => {
		const path = journalPath(), event = makeEvent({ t: "plan.updated", sha256: "a" });
		writeFileSync(path, `${JSON.stringify(event)}\n{oops\n${JSON.stringify(event)}\n`);
		expect(() => readJournal(path)).toThrow(/corrupt at line 2/);
		expect(() => new Journal(path).append({ t: "plan.updated", sha256: "b" })).toThrow(/corrupt at line 2/);
	});

	it("ignores unknown event types and keeps unknown fields", () => {
		const path = journalPath(), known = { ...makeEvent({ t: "plan.updated", sha256: "a" }), extra: { nested: true } };
		writeFileSync(path, [JSON.stringify({ v: 1, t: "future.event", at: "x", payload: 1 }), JSON.stringify([1, 2]), "", JSON.stringify(known), ""].join("\n"));
		expect(readJournal(path)).toEqual([known]);
		expect(isKnownEvent(known)).toBe(true);
		expect(isKnownEvent({ v: 1, t: "plan.updated" })).toBe(false);
	});

	it("fails closed on events from a newer schema version", () => {
		const path = journalPath(), event = makeEvent({ t: "plan.updated", sha256: "a" });
		for (const newer of [{ ...event, v: 2 }, { v: 2, t: "future.event", at: "x" }]) {
			writeFileSync(path, `${JSON.stringify(event)}\n${JSON.stringify(newer)}\n`);
			expect(() => readJournal(path)).toThrow(/journal .* line 2 was written by a newer Herder version \(schema 2; this version supports 1\)/);
			expect(() => new Journal(path).append({ t: "plan.updated", sha256: "b" })).toThrow(/newer Herder version/);
		}
	});
});
