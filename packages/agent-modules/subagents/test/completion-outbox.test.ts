import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompletionOutbox, NOTIFICATION_HOLD_MS, type OutboxItem, type OutboxMessage } from "../src/completion-outbox.js";
import type { NotificationDetails } from "../src/types.js";

const details = (id: string, others?: NotificationDetails[]): NotificationDetails => ({
	id,
	type: "worker",
	displayName: "Worker",
	description: `task ${id}`,
	status: "completed",
	toolUses: 0,
	turnCount: 1,
	totalTokens: 0,
	durationMs: 1,
	resultPreview: "",
	...(others ? { others } : {}),
});
const message = (id: string) => ({ content: `<done ${id}>`, details: details(id) });
const item = (id: string): OutboxItem => ({ ids: [id], build: () => message(id) });
const execItem = (id: string, executionId: string, content = executionId): OutboxItem => ({
	ids: [id],
	executionIds: [executionId],
	build: () => ({ content, details: { ...details(id), executionId } }),
});

describe("CompletionOutbox", () => {
	let running: boolean;
	let send: ReturnType<typeof vi.fn<(message: OutboxMessage) => void>>;
	let outbox: CompletionOutbox;
	const advance = (ms = NOTIFICATION_HOLD_MS) => vi.advanceTimersByTime(ms);

	beforeEach(() => {
		vi.useFakeTimers();
		running = false;
		send = vi.fn<(message: OutboxMessage) => void>();
		outbox = new CompletionOutbox(send, () => running);
	});

	afterEach(() => {
		outbox.dispose();
		vi.useRealTimers();
	});

	it("idle parent: holds for NOTIFICATION_HOLD_MS, folds arrivals inside hold, and drops on dispose", () => {
		outbox.add(item("a"));
		advance(NOTIFICATION_HOLD_MS - 1);
		expect(send).not.toHaveBeenCalled();
		advance(1);
		expect(send).toHaveBeenCalledExactlyOnceWith(message("a"));

		send.mockClear();
		outbox.add(item("a"));
		advance(150);
		outbox.add(item("b"));
		advance(NOTIFICATION_HOLD_MS - 150);
		expect(send).toHaveBeenCalledOnce();
		expect(send.mock.calls[0][0].content).toBe("2 background tasks finished.\n\n<done a>\n\n<done b>");

		send.mockClear();
		outbox.add(item("c"));
		outbox.dispose();
		advance();
		expect(send).not.toHaveBeenCalled();
	});

	it("busy parent: holds until turnEnd(toolUse), retries after error, and waits for agentEnd after abort or post-turn", () => {
		running = true;
		outbox.add(item("a"));
		outbox.add(item("b"));
		advance(60_000);
		expect(send).not.toHaveBeenCalled();
		outbox.onTurnEnd("toolUse");
		expect(send).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ details: expect.objectContaining({ id: "a", others: [details("b")] }) }),
		);

		for (const mode of ["aborted", "error", "post-turn"] as const) {
			send.mockClear();
			outbox.add(item("a"));
			if (mode === "aborted") {
				outbox.onTurnEnd("aborted");
				expect(send).not.toHaveBeenCalled();
				outbox.onAgentEnd();
				advance();
			} else if (mode === "error") {
				outbox.onTurnEnd("error");
				expect(send).not.toHaveBeenCalled();
				outbox.onTurnEnd("stop");
			} else {
				outbox.onAgentEnd();
				advance();
			}
			expect(send).toHaveBeenCalledOnce();
		}
	});

	it("cancel drops single/partial/all members, and flattens grouped details", () => {
		outbox.add(item("a"));
		outbox.add(item("b"));
		outbox.cancel("a");
		advance();
		expect(send).toHaveBeenCalledExactlyOnceWith(message("b"));

		send.mockClear();
		const buildPartial = vi.fn((ids: readonly string[]) => ({ content: ids.join(","), details: details(ids[0]) }));
		outbox.add({ ids: ["a", "b"], build: buildPartial });
		outbox.cancel("a");
		advance();
		expect(buildPartial).toHaveBeenCalledExactlyOnceWith(["b"], [undefined]);
		expect(send).toHaveBeenCalledExactlyOnceWith({ content: "b", details: details("b") });

		send.mockClear();
		const buildAllRead = vi.fn(() => message("a"));
		outbox.add({ ids: ["a", "b"], build: buildAllRead });
		outbox.cancel("a");
		outbox.cancel("b");
		advance();
		expect(buildAllRead).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();

		outbox.add({ ids: ["a", "b"], build: () => ({ content: "<group>", details: details("a", [details("b")]) }) });
		outbox.add(item("c"));
		advance();
		expect(send.mock.calls[0][0].details).toEqual({ ...details("a"), others: [details("b"), details("c")] });
	});

	it("replaces pending by id, tracks/deduplicates executionIds, cancels legacy entries, and survives throwing send", () => {
		outbox.add(item("a"));
		outbox.add({ ids: ["a"], build: () => ({ content: "<done a again>", details: details("a") }) });
		advance();
		expect(send).toHaveBeenCalledExactlyOnceWith({ content: "<done a again>", details: details("a") });

		send.mockClear();
		const repeated = { ids: ["a"], build: () => ({ content: "same", details: { ...details("a"), executionId: "run-a" } }) };
		outbox.add(repeated);
		outbox.onTurnEnd("stop");
		outbox.add(repeated);
		outbox.add({ ids: ["b"], build: () => ({ content: "b", details: { ...details("b"), executionId: "run-b" } }) });
		outbox.onTurnEnd("stop");
		expect([
			send.mock.calls[0][0].details.executionId,
			send.mock.calls[1][0].details.executionId,
			send.mock.calls[1][0].details.others![0].executionId,
		]).toEqual(["run-a", "run-a", "run-b"]);

		send.mockClear();
		outbox.add(execItem("a", "one"));
		outbox.add(execItem("a", "two"));
		outbox.add(execItem("a", "one"));
		outbox.cancel("a", "two");
		outbox.onTurnEnd("stop");
		expect(send).toHaveBeenCalledExactlyOnceWith({ content: "one", details: { ...details("a"), executionId: "one" } });
		outbox.add(execItem("a", "one"));
		outbox.onTurnEnd("stop");
		expect(send).toHaveBeenCalledTimes(2);

		send.mockClear();
		outbox.add(item("a"));
		outbox.add({ ids: ["a"], executionIds: ["new"], build: () => message("new") });
		outbox.add(item("a"));
		outbox.cancel("a", "new");
		outbox.onTurnEnd("stop");
		expect(send).not.toHaveBeenCalled();

		send.mockImplementation(() => {
			throw new Error("stale extension context");
		});
		outbox.add(item("a"));
		expect(() => advance()).not.toThrow();
	});
});
