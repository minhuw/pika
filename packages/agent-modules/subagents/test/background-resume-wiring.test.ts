import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

vi.mock("../src/output-file.js", async () => ({
	...(await vi.importActual<typeof import("../src/output-file.js")>("../src/output-file.js")),
	createOutputFilePath: vi.fn(() => "/tmp/fake-subagent.output"),
	writeInitialEntry: vi.fn(),
	ensureOutputFile: vi.fn(),
	streamToOutputFile: vi.fn(() => vi.fn()),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { ensureOutputFile, streamToOutputFile, writeInitialEntry } from "../src/output-file.js";
import {
	agentIdOf,
	type BootedExtension,
	bootExtension,
	ctx,
	flushTick,
	mockSession,
	textOf,
	writeFiles,
} from "./helpers/suite-a-fixtures.js";

describe("Agent tool — background resume wiring", () => {
	let booted: BootedExtension;
	let context: any;
	let session: any;

	beforeEach(() => {
		booted = bootExtension(subagentsExtension, { settings: { schedulingEnabled: false }, trackEmitted: true });
		context = ctx({ cwd: booted.hermetic!.dir, sessionManager: { getSessionId: vi.fn(() => "session-1"), getBranch: vi.fn(() => []) } });
		session = mockSession({
			messages: [
				{ role: "user", content: "first task" },
				{ role: "assistant", content: [{ type: "text", text: "first answer" }] },
				{ role: "user", content: "tool result" },
			],
		});
		vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
			await Promise.resolve();
			options.onSessionCreated?.(session);
			return { responseText: "done", session, aborted: false, steered: false };
		});
		vi.mocked(resumeAgent).mockResolvedValue({ text: "resumed answer" } as any);
	});

	afterEach(async () => {
		await booted.shutdown();
		vi.clearAllMocks();
	});

	const callAgent = (id: string, params: Record<string, unknown>, signal?: AbortSignal) =>
		booted.tools.get("Agent").execute(id, params, signal, undefined, context);

	async function spawnSettled(type = "worker") {
		const res = await callAgent("spawn-call", {
			prompt: "first task",
			description: "First task",
			subagent_type: type,
			run_in_background: true,
		});
		const id = agentIdOf(res);
		await flushTick();
		return id;
	}

	it("does not tie a detached resume to the tool-call AbortSignal", async () => {
		const id = await spawnSettled();
		let runSignal: AbortSignal | undefined;
		vi.mocked(resumeAgent).mockImplementation((_s: any, _p: any, opts: any) => {
			runSignal = opts.signal;
			return new Promise(() => {});
		});

		const toolAbort = new AbortController();
		await callAgent(
			"resume-call",
			{ prompt: "keep going", description: "Keep going", subagent_type: "worker", resume: id, run_in_background: true },
			toolAbort.signal,
		);
		expect(runSignal).toBeDefined();
		expect(runSignal!.aborted).toBe(false);

		toolAbort.abort();
		await flushTick();
		expect(runSignal!.aborted).toBe(false);
	});

	it("appends to existing transcript anchored past prior messages without truncating", async () => {
		const id = await spawnSettled();
		vi.mocked(writeInitialEntry).mockClear();
		vi.mocked(streamToOutputFile).mockClear();

		await callAgent("resume-call", {
			prompt: "keep going",
			description: "Keep going",
			subagent_type: "worker",
			resume: id,
			run_in_background: true,
		});
		expect(writeInitialEntry).not.toHaveBeenCalled();
		expect(ensureOutputFile).toHaveBeenCalled();
		expect(streamToOutputFile).toHaveBeenCalledTimes(1);
		expect(vi.mocked(streamToOutputFile).mock.calls[0][4]).toBe(3);
	});

	it("reports the record's own type (not caller's ignored subagent_type) and refuses overlapping background resumes", async () => {
		writeFiles(process.env.PI_CODING_AGENT_DIR!, { "agents/reconr.md": "---\ndescription: reconr agent\n---\n\nrecon." });
		const id = await spawnSettled("worker");

		booted.emitted.length = 0;
		const res = await callAgent("resume-call", {
			prompt: "keep going",
			description: "Different description",
			subagent_type: "reconr",
			resume: id,
			run_in_background: true,
		});
		const created = booted.emitted.find((e) => e.event === "subagents:created");
		expect(created?.payload).toMatchObject({ type: "worker", id });
		expect(textOf(res)).toContain("Type: worker");

		const id2 = await spawnSettled();
		vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
		vi.mocked(resumeAgent).mockClear();
		const params = { prompt: "keep going", description: "Keep going", subagent_type: "worker", resume: id2, run_in_background: true };
		await callAgent("resume-1", params);
		const second = await callAgent("resume-2", params);
		expect(resumeAgent).toHaveBeenCalledTimes(1);
		expect(textOf(second)).toContain("still running");
		expect(textOf(second)).toContain("steer_subagent");
	});

	it("resumes inline in foreground when run_in_background is false", async () => {
		const id = await spawnSettled();
		vi.mocked(resumeAgent).mockResolvedValue({ text: "inline answer" } as any);
		const res = await callAgent("resume-call", {
			prompt: "keep going",
			description: "Keep going",
			subagent_type: "worker",
			resume: id,
			run_in_background: false,
		});
		expect(textOf(res)).toContain("inline answer");
		expect(textOf(res)).not.toContain("You will be notified");
	});

	it.each([
		[{ aborted: true }, ["task is unfinished"]],
		[{ steered: true }, ["task may be unfinished"]],
		["user-stopped", ["STOPPED BY THE USER", "task is unfinished"]],
	] as const)("discloses an incomplete foreground resume (%j)", async (outcome, notes) => {
		const id = await spawnSettled();
		const controller = new AbortController();
		if (outcome === "user-stopped") {
			vi.mocked(resumeAgent).mockImplementation(async () => {
				controller.abort();
				return { text: "partial answer" } as any;
			});
		} else {
			vi.mocked(resumeAgent).mockResolvedValue({ text: "partial answer", ...outcome } as any);
		}
		const result = await callAgent(
			"resume-limit",
			{ prompt: "continue", description: "Resume task", subagent_type: "worker", resume: id, run_in_background: false, max_turns: 1 },
			outcome === "user-stopped" ? controller.signal : undefined,
		);
		expect(textOf(result)).toContain("partial answer");
		for (const note of notes) expect(textOf(result)).toContain(note);
	});

	it.each([true, false])("passes effective max_turns=7 on resume (run_in_background=%s) (#368)", async (runInBackground) => {
		const id = await spawnSettled();
		vi.mocked(resumeAgent).mockClear();
		await callAgent("resume-call", {
			prompt: "keep going",
			description: "Keep going",
			subagent_type: "worker",
			resume: id,
			run_in_background: runInBackground,
			max_turns: 7,
		});
		if (runInBackground) await flushTick();
		expect(resumeAgent).toHaveBeenCalledTimes(1);
		const opts = vi.mocked(resumeAgent).mock.calls[0][2];
		expect(opts.maxTurns).toBe(7);
		if (runInBackground) expect(typeof opts.onTurnEnd).toBe("function");
	});
});
