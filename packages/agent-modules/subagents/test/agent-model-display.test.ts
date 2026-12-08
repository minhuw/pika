import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
	resumeAgent: vi.fn(),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import {
	type BootedExtension,
	bootExtension,
	ctx,
	execAgent,
	makeModelRegistry,
	makeRunResult,
	mockSession,
	writeFiles,
} from "./helpers/suite-a-fixtures.js";

const MODELS = [
	{ provider: "anthropic", id: "claude-opus-4-6", name: "Claude Opus 4.6" },
	{ provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
	{ provider: "magpie", id: "gpt-6-astra", name: "GPT-6 Astra" },
	{ provider: "magpie", id: "auto/gpt-6-astra", name: "GPT-6 Astra Auto" },
	{ provider: "openai", id: "gpt-6-astra", name: "GPT-6 Astra" },
];
const MODEL_NAMES: Record<string, string> = Object.fromEntries(MODELS.map((m) => [m.id, m.name]));

const childSession = (provider: string, id: string, thinkingLevel: string, name?: string) =>
	mockSession({ model: { provider, id, name: name ?? MODEL_NAMES[id] }, thinkingLevel });

let booted: BootedExtension;

const parentCtx = () =>
	ctx({
		cwd: booted.hermetic!.dir,
		model: MODELS[0],
		modelRegistry: makeModelRegistry(MODELS),
	});

const pinnedAgent = (frontmatter: string, name = "pinned") =>
	writeFiles(booted.hermetic!.dir, {
		[`.pi/agents/${name}.md`]: `---\ndescription: pins its own settings\n${frontmatter}---\n\nPinned.\n`,
	});

const mockRunSession = (provider: string, id: string, thinkingLevel: string, opts: { activity?: boolean; text?: string } = {}) =>
	vi.mocked(runAgent).mockImplementation(async (_c: any, _t: any, _p: any, options: any) => {
		if (opts.activity) options.onToolActivity?.({ type: "start", toolName: "Read" });
		const s = childSession(provider, id, thinkingLevel);
		options.onSessionCreated?.(s);
		return makeRunResult({ responseText: opts.text ?? "done", session: s });
	});

beforeEach(() => {
	vi.mocked(runAgent).mockClear();
	vi.mocked(resumeAgent).mockClear();
	booted = bootExtension(subagentsExtension);
});

afterEach(async () => {
	await booted.shutdown();
	registerAgents(new Map());
	vi.restoreAllMocks();
});

describe("Agent tool result — effective model & thinking display", () => {
	it("names inherited model (final and streaming), omits twin tag on replace-mode worker, and omits asked when honored", async () => {
		mockRunSession("anthropic", "claude-opus-4-6", "high", { activity: true });
		const onUpdate = vi.fn();
		const res = await execAgent(
			booted.tools,
			{ prompt: "go", description: "d", subagent_type: "worker", thinking: "high", run_in_background: false },
			{ id: "tc-1", onUpdate, context: parentCtx() },
		);
		expect(res.details.modelName).toBe("anthropic/claude-opus-4-6");
		expect(res.details.identity).toContain("anthropic/claude-opus-4-6");
		expect(res.details.identity).toContain("high");
		expect(res.details.identity).not.toContain("asked");
		expect(res.details.tags).not.toContain("twin");

		const streamed = onUpdate.mock.calls[0][0];
		expect(streamed.details.modelName).toBe("anthropic/claude-opus-4-6");
		expect(streamed.details.identity).toContain("anthropic/claude-opus-4-6");
	});

	it("discloses clamped thinking and file-pinned thinking (#182)", async () => {
		mockRunSession("anthropic", "claude-haiku-4-5", "high");
		const clamped = await execAgent(
			booted.tools,
			{ prompt: "go", description: "d", subagent_type: "worker", thinking: "max", run_in_background: false },
			{ id: "tc-3", onUpdate: vi.fn(), context: parentCtx() },
		);
		expect(clamped.details.identity).toContain("high (asked max)");

		pinnedAgent("thinking: low\n");
		vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}) as never);
		const bg = await execAgent(
			booted.tools,
			{ prompt: "go", description: "d", subagent_type: "pinned", thinking: "max", run_in_background: true },
			{ id: "tc-4", context: parentCtx() },
		);
		expect(bg.details.identity).toContain("low (asked max)");
	});

	it.each([
		[
			"pinned model without caller thinking",
			"pinned",
			"model: anthropic/claude-haiku-4-5\n",
			undefined,
			MODELS[1],
			undefined,
			"anthropic/claude-haiku-4-5",
			undefined,
		],
		[
			"custom advisor Astra pin over parent model & caller thinking",
			"advisor",
			"model: magpie/gpt-6-astra\nthinking: xhigh\n",
			"low",
			MODELS[2],
			"xhigh",
			"magpie/gpt-6-astra",
			"xhigh (asked low)",
		],
		[
			"custom recon.md overriding embedded Recon",
			"recon",
			"model: anthropic/claude-haiku-4-5\nthinking: low\n",
			"high",
			MODELS[1],
			"low",
			"anthropic/claude-haiku-4-5",
			"low (asked high)",
		],
	] as const)(
		"resolves %s",
		async (_label, name, fm, callerThinking, expectedModel, expectedThinking, expectedModelName, expectedIdentity) => {
			pinnedAgent(fm, name);
			vi.mocked(runAgent).mockResolvedValue({ responseText: "ok", aborted: false, steered: false } as never);
			const context = parentCtx();
			const result = await execAgent(
				booted.tools,
				{
					prompt: "go",
					description: "d",
					subagent_type: name,
					...(callerThinking ? { thinking: callerThinking } : {}),
					run_in_background: false,
				},
				{ id: `tc-${name}`, onUpdate: vi.fn(), context },
			);
			const [, calledType, , options] = vi.mocked(runAgent).mock.calls[0];
			expect(runAgent).toHaveBeenCalledOnce();
			expect(calledType).toBe(name);
			expect(options?.model).toBe(expectedModel);
			expect(options?.model).not.toBe(context.model);
			if (expectedThinking) expect(options?.thinkingLevel).toBe(expectedThinking);
			expect(options?.serviceTier).toBeUndefined();
			expect(result.isError).not.toBe(true);
			expect(result.details.modelName).toBe(expectedModelName);
			if (expectedIdentity) expect(result.details.identity).toContain(expectedIdentity);
		},
	);

	it("passes the exact current parent model when the agent has no configured model", async () => {
		const context = parentCtx();
		vi.mocked(runAgent).mockResolvedValue({ responseText: "done", aborted: false, steered: false } as never);
		await execAgent(
			booted.tools,
			{ prompt: "go", description: "d", subagent_type: "worker", run_in_background: false },
			{ id: "inherit", onUpdate: vi.fn(), context },
		);
		expect(vi.mocked(runAgent).mock.calls[0]?.[3]?.model).toBe(context.model);
	});

	it.each(["unknown/no-such-model", "anthropic/claude-opus-4-6", "haiku", undefined, null])(
		"rejects raw model %s before direct, background, scheduled or resume execution",
		async (model) => {
			pinnedAgent("model: anthropic/claude-haiku-4-5\n");
			const context = parentCtx();
			for (const extra of [{}, { run_in_background: true }, { schedule: "in 1m" }, { resume: "old-child" }]) {
				const result = await execAgent(
					booted.tools,
					{ prompt: "go", description: "d", subagent_type: "pinned", model, ...extra },
					{ id: "reject", onUpdate: vi.fn(), context },
				);
				expect(result.isError).toBe(true);
				expect(result.content[0].text).toContain("Model overrides are unavailable");
				expect(result.content[0].text).toContain("subagent_type or agentType");
			}
			expect(runAgent).not.toHaveBeenCalled();
			expect(resumeAgent).not.toHaveBeenCalled();
			expect(context.modelRegistry.find).not.toHaveBeenCalled();
		},
	);

	it("reports the reopened session's settings on resume, not the resume call's", async () => {
		mockRunSession("anthropic", "claude-haiku-4-5", "low", { text: "first" });
		vi.mocked(resumeAgent).mockResolvedValue({ text: "second" } as never);
		const context = parentCtx();

		const first = await execAgent(
			booted.tools,
			{ prompt: "go", description: "original", subagent_type: "worker", run_in_background: false },
			{ id: "tc-7", onUpdate: vi.fn(), context },
		);
		const resumed = await execAgent(
			booted.tools,
			{
				prompt: "continue",
				description: "changed",
				subagent_type: "worker",
				run_in_background: false,
				thinking: "max",
				resume: first.details.agentId,
			},
			{ id: "tc-8", onUpdate: vi.fn(), context },
		);
		expect(resumed.details.modelName).toBe("anthropic/claude-haiku-4-5");
		expect(resumed.details.identity).toContain("low");
		expect(resumed.details.identity).not.toContain("anthropic/claude-opus-4-6");
	});
});
