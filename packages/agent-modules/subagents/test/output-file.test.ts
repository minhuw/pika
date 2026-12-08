import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeCwd, streamToOutputFile, writeInitialEntry } from "../src/output-file.js";
import { createTempDirs } from "./helpers/suite-b-fixtures.js";

describe("encodeCwd", () => {
	it.each([
		["/home/user/project", "home-user-project"],
		["/", ""],
		["C:\\Users\\foo\\project", "Users-foo-project"],
		["c:\\foo", "foo"],
		["C:/Users/foo/project", "Users-foo-project"],
		["\\\\server\\share\\project", "server-share-project"],
		["/home\\user/project", "home-user-project"],
		["///foo", "foo"],
		["", ""],
		["foo/bar", "foo-bar"],
	])("encodes %j -> %j", (input, expected) => expect(encodeCwd(input)).toBe(expected));
});

function makeFakeSession(initialMessages: unknown[] = [{ role: "user", content: "go" }]) {
	let messages: unknown[] = [...initialMessages];
	let cb: ((event: unknown) => void) | null = null;
	return {
		get messages() {
			return messages;
		},
		subscribe(fn: (event: unknown) => void) {
			cb = fn;
			return () => {
				cb = null;
			};
		},
		push: (...msgs: unknown[]) => messages.push(...msgs),
		replaceAll: (msgs: unknown[]) => (messages = msgs),
		fire: (event: unknown) => cb?.(event),
		isSubscribed: () => cb !== null,
	};
}

const microtask = () => Promise.resolve();
const assistant = (text: string, extra: Record<string, unknown> = {}) => ({
	role: "assistant",
	content: [{ type: "text", text }],
	...extra,
});

describe("streamToOutputFile", () => {
	const temps = createTempDirs("stream-out-test-");
	let outPath: string;

	beforeEach(() => {
		outPath = join(temps.dir(), "agent.output");
		writeInitialEntry(outPath, "agent-1", "do the thing", "/work");
	});

	afterEach(() => temps.cleanup());

	const readEntries = (): Array<Record<string, unknown>> =>
		readFileSync(outPath, "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));

	const attach = (initial?: unknown[], startIdx?: number) => {
		const session = makeFakeSession(initial);
		const cleanup = streamToOutputFile(session as never, outPath, "agent-1", "/work", startIdx);
		return { session, cleanup };
	};

	it("waits for turn_end, ignores other events, tags message types, and avoids duplicates", () => {
		const { session } = attach([{ role: "user", content: "do the thing" }]);
		session.push(
			assistant("thinking"),
			{ role: "user", content: "follow-up" },
			{ role: "tool", content: [{ type: "tool_result", content: "x" }] },
		);
		for (const type of ["message_start", "tool_call", "message_end"]) session.fire({ type });
		expect(readEntries()).toHaveLength(1);

		session.fire({ type: "turn_end" });
		session.fire({ type: "turn_end" });
		const entries = readEntries();
		expect(entries.map((e) => e.type)).toEqual(["user", "assistant", "user", "toolResult"]);
		expect(entries.every((e) => e.agentId === "agent-1" && e.isSidechain === true && e.cwd === "/work")).toBe(true);

		session.push(assistant("two"));
		session.fire({ type: "turn_end" });
		expect(readEntries()).toHaveLength(5);
	});

	it("resumes streaming after compaction shrinks messages (#145)", async () => {
		const { session } = attach();
		session.push(assistant("one"), { role: "user", content: "q2" }, assistant("two"));
		session.fire({ type: "turn_end" });

		session.fire({ type: "compaction_start", reason: "manual" });
		session.replaceAll([{ role: "user", content: "summary of earlier turns" }, assistant("two")]);
		session.fire({ type: "compaction_end", reason: "manual", aborted: false, result: { summary: "s" } });
		await microtask();

		session.push(assistant("AFTER"));
		session.fire({ type: "turn_end" });
		const entries = readEntries();
		expect(entries).toHaveLength(5);
		expect(JSON.stringify(entries.at(-1))).toContain("AFTER");
	});

	it("flushes unwritten tail on compaction_start and re-anchors after overflow-retry trim (#145)", async () => {
		const { session } = attach();
		session.push(assistant("tail-before-compact"));
		expect(readEntries()).toHaveLength(1);
		session.fire({ type: "compaction_start", reason: "overflow" });
		expect(JSON.stringify(readEntries().at(-1))).toContain("tail-before-compact");

		session.replaceAll([{ role: "user", content: "summary" }, assistant("err", { stopReason: "error" })]);
		session.fire({ type: "compaction_end", reason: "overflow", aborted: false, result: { summary: "s" }, willRetry: true });
		session.replaceAll([{ role: "user", content: "summary" }]);
		await microtask();

		session.push(assistant("RETRY-ANSWER"));
		session.fire({ type: "turn_end" });
		expect(JSON.stringify(readEntries().at(-1))).toContain("RETRY-ANSWER");
	});

	it("does not re-anchor on aborted or failed compaction (#145)", async () => {
		const { session } = attach();
		session.fire({ type: "compaction_start", reason: "manual" });
		session.fire({ type: "compaction_end", reason: "manual", aborted: true, result: undefined });
		session.fire({ type: "compaction_end", reason: "manual", aborted: false, result: undefined, errorMessage: "boom" });
		await microtask();

		session.push(assistant("still-streaming"));
		session.fire({ type: "turn_end" });
		const entries = readEntries();
		expect(entries).toHaveLength(2);
		expect(JSON.stringify(entries.at(-1))).toContain("still-streaming");
	});

	it("cleanup() flushes trailing messages and detaches subscription", () => {
		const { session, cleanup } = attach();
		session.push(assistant("tail"));
		expect(readEntries()).toHaveLength(1);

		cleanup();
		expect(readEntries()).toHaveLength(2);
		expect(session.isSubscribed()).toBe(false);

		session.push(assistant("ghost"));
		session.fire({ type: "turn_end" });
		expect(readEntries()).toHaveLength(2);
	});

	it("starts at the given index so a resume appends only its own turns", () => {
		const prior = [
			{ role: "user", content: "do the thing" },
			assistant("first answer"),
			{ role: "user", content: "and again" },
			assistant("second answer"),
		];
		const { session } = attach(prior, prior.length);
		session.push({ role: "user", content: "keep going" }, assistant("third answer"));
		session.fire({ type: "turn_end" });

		const entries = readEntries();
		expect(entries).toHaveLength(3);
		const body = JSON.stringify(entries);
		expect(body).toContain("keep going");
		expect(body).toContain("third answer");
		expect(body).not.toContain("first answer");
		expect(body).not.toContain("second answer");
	});
});
