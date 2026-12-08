import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.js";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { type BootedExtension, bootExtension, ctx, execAgent, makeRunResult, mockResolvedRun } from "./helpers/suite-a-fixtures.js";

describe("background completion notification wiring", () => {
	let booted: BootedExtension | undefined;

	afterEach(async () => {
		await booted?.shutdown();
		booted = undefined;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	const boot = () => {
		vi.useFakeTimers();
		booted = bootExtension(subagentsExtension, { settings: { schedulingEnabled: false, outputTranscript: false } });
		return booted;
	};

	const spawnBg = (b: BootedExtension, id: string, description: string) =>
		execAgent(
			b.tools,
			{ prompt: "reply done", description, subagent_type: "worker", run_in_background: true },
			{ id, context: ctx({ cwd: "/tmp", sessionManager: { getSessionId: vi.fn(() => "session-1"), getBranch: vi.fn(() => []) } }) },
		);

	it("steers an individual completion after the result-consumption hold", async () => {
		mockResolvedRun(runAgent);
		const b = boot();
		await spawnBg(b, "individual-call", "individual child");
		await vi.advanceTimersByTimeAsync(200);

		expect(b.pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(b.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ customType: "subagent-notification", content: expect.stringContaining("individual child") }),
			{ deliverAs: "steer", triggerTurn: true },
		);
	});

	it("batches completions that settle together into one steering message and delivers instant completions once", async () => {
		let settleRuns!: () => void;
		const runsSettled = new Promise<void>((r) => {
			settleRuns = r;
		});
		vi.mocked(runAgent).mockImplementation(async () => {
			await runsSettled;
			return makeRunResult();
		});
		const b1 = boot();
		await Promise.all([spawnBg(b1, "batch-call-1", "first batched child"), spawnBg(b1, "batch-call-2", "second batched child")]);
		settleRuns();
		await vi.advanceTimersByTimeAsync(200);

		expect(b1.pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(b1.pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "subagent-notification",
				content: expect.stringContaining("2 background tasks finished"),
				details: expect.objectContaining({
					description: "first batched child",
					others: [expect.objectContaining({ description: "second batched child" })],
				}),
			}),
			{ deliverAs: "steer", triggerTurn: true },
		);
		await b1.shutdown();
		booted = undefined;

		mockResolvedRun(runAgent);
		const b2 = boot();
		await Promise.all([spawnBg(b2, "instant-call-1", "first instant child"), spawnBg(b2, "instant-call-2", "second instant child")]);
		await vi.advanceTimersByTimeAsync(1_000);
		expect(b2.pi.sendMessage).toHaveBeenCalledTimes(1);
	});
});
