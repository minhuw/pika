import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, initTheme } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => ({
	...(await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js")),
	runAgent: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import subagentsExtension from "../src/index.js";
import { clearSessionModelOverrides, SUBAGENT_MODELS_FILENAME } from "../src/model-overrides.js";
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

const DEFAULT_RECON_MODEL = DEFAULT_AGENTS.get("recon")!.model!;
const AVAILABLE_MODELS = [
	{ provider: "magpie", id: "deepseek-flash", name: "DeepSeek Flash", api: "openai-completions" },
	{ provider: "magpie", id: "codex/gpt-6-luna", name: "GPT-6 Luna", api: "cliproxyapi-codex-responses" },
	{ provider: "magpie", id: "gpt-6.1-sol", name: "GPT-6.1 Sol", api: "openai-responses" },
	{ provider: "magpie", id: "deepseek-v3.2", name: "DeepSeek V3.2", api: "anthropic-messages" },
	{ provider: "magpie", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", api: "anthropic-messages" },
	{ provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", api: "anthropic-messages" },
];
const modelBy = (provider: string, id: string) => AVAILABLE_MODELS.find((m) => m.provider === provider && m.id === id)!;
const DEEPSEEK_V32 = modelBy("magpie", "deepseek-v3.2");
const GPT_SOL = modelBy("magpie", "gpt-6.1-sol");
const CLAUDE_HAIKU = modelBy("magpie", "claude-haiku-4-5");

const mockRunWithModel = (model: any, responseText: string) =>
	vi.mocked(runAgent).mockImplementation(async (_cwd: any, _type: any, _prompt: any, options: any) => {
		const s = mockSession({ model, thinkingLevel: "high" });
		options.onSessionCreated?.(s);
		return makeRunResult({ responseText, session: s });
	});

describe("/agents model command & interactive Change model UI", () => {
	let booted: BootedExtension;

	function makeCmdCtx(overrides: Record<string, unknown> = {}) {
		const notes: Array<{ text: string; level?: string }> = [];
		const { ui: uiOverrides, ...rest } = overrides as { ui?: Record<string, unknown> };
		const context = ctx({
			modelRegistry: makeModelRegistry(AVAILABLE_MODELS, { caseInsensitive: true }),
			ui: {
				setStatus: vi.fn(),
				setWidget: vi.fn(),
				notify: vi.fn((text: string, level?: string) => notes.push({ text, level })),
				addAutocompleteProvider: vi.fn(),
				...uiOverrides,
			},
			...rest,
		});
		return { context, notes };
	}

	function boot() {
		const command = booted.commands.get("agents");
		const agentTool = booted.tools.get("Agent");
		if (!command || !agentTool) throw new Error("expected /agents command and Agent tool");
		return { ...booted, command, agentTool };
	}

	beforeEach(() => {
		initTheme(undefined, false);
		clearSessionModelOverrides();
		booted = bootExtension(subagentsExtension, { settings: { schedulingEnabled: false } });
		vi.mocked(runAgent).mockReset();
	});

	afterEach(async () => {
		clearSessionModelOverrides();
		await booted.shutdown();
		registerAgents(new Map());
		vi.restoreAllMocks();
	});

	it("persists /agents model without ejecting .md, keeps tool description static, and handles service_tier cleanly", async () => {
		writeFiles(booted.hermetic!.dir, {
			".pi/agents/fast-scout.md":
				"---\ndescription: Fast scout with priority service tier\ntools: read, grep\nmodel: magpie/codex/gpt-6-luna\nservice_tier: fast\n---\nInspect code.",
		});
		const { command, agentTool, tools } = boot();
		const [initialDesc, initialSchema] = [agentTool.description, JSON.stringify(agentTool.parameters)];
		const { context, notes } = makeCmdCtx({ model: CLAUDE_HAIKU });

		await command.handler("model recon magpie/deepseek-v3.2", context);
		const overridesPath = join(getAgentDir(), SUBAGENT_MODELS_FILENAME);
		expect(existsSync(overridesPath)).toBe(true);
		expect(JSON.parse(readFileSync(overridesPath, "utf-8"))).toEqual({ recon: "magpie/deepseek-v3.2" });
		expect(existsSync(join(booted.hermetic!.dir, ".pi", "agents", "recon.md"))).toBe(false);
		expect(existsSync(join(getAgentDir(), "agents", "recon.md"))).toBe(false);
		expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
		expect(notes.at(-1)).toEqual({ text: "recon model set to magpie/deepseek-v3.2", level: "info" });
		expect([agentTool.description, JSON.stringify(agentTool.parameters)]).toEqual([initialDesc, initialSchema]);

		for (const [id, spec, model, text, expectedTier] of [
			["tc-deepseek", "magpie/deepseek-v3.2", DEEPSEEK_V32, "found it", undefined],
			["tc-sol", "magpie/gpt-6.1-sol", GPT_SOL, "found fast", "fast"],
		] as const) {
			vi.mocked(runAgent).mockClear();
			notes.length = 0;
			await command.handler(`model fast-scout ${spec}`, context);
			mockRunWithModel(model, text);
			const res = await execAgent(
				tools,
				{ prompt: "find entry", description: "find entry", subagent_type: "fast-scout", run_in_background: false },
				{ id, onUpdate: vi.fn(), context },
			);
			expect(notes.filter((n) => n.level === "warning")).toEqual([]);
			expect(vi.mocked(runAgent).mock.calls[0]?.[3]?.model).toEqual(model);
			expect(res.details.serviceTier).toBe(expectedTier);
		}
	});

	it("applies --session overrides in memory only and clears them on session_before_switch and session_start", async () => {
		const { command, lifecycle } = boot();
		const { context, notes } = makeCmdCtx();

		await command.handler("model recon magpie/claude-haiku-4-5 --session", context);
		expect(existsSync(join(getAgentDir(), SUBAGENT_MODELS_FILENAME))).toBe(false);
		expect(getAgentConfig("recon")?.model).toBe("magpie/claude-haiku-4-5");
		expect(notes.at(-1)).toEqual({ text: "recon model set to magpie/claude-haiku-4-5 (this session)", level: "info" });

		await lifecycle.get("session_before_switch")?.({ reason: "new" }, context);
		expect(getAgentConfig("recon")?.model).toBe(DEFAULT_RECON_MODEL);

		await command.handler("model worker magpie/deepseek-v3.2", context);
		await command.handler("model -s recon magpie/claude-haiku-4-5", context);
		expect([getAgentConfig("recon")?.model, getAgentConfig("worker")?.model]).toEqual(["magpie/claude-haiku-4-5", "magpie/deepseek-v3.2"]);

		await lifecycle.get("session_start")?.({ reason: "new" }, context);
		expect([getAgentConfig("recon")?.model, getAgentConfig("worker")?.model]).toEqual([DEFAULT_RECON_MODEL, "magpie/deepseek-v3.2"]);
		await lifecycle.get("session_shutdown")?.({}, context);
	});

	it("supports inherit, default/reset, and layered persistent vs --session override transitions", async () => {
		const { command, tools } = boot();
		const { context, notes } = makeCmdCtx({ model: CLAUDE_HAIKU });
		const overridesPath = join(getAgentDir(), SUBAGENT_MODELS_FILENAME);

		await command.handler("model recon inherit", context);
		expect(getAgentConfig("recon")?.model).toBeUndefined();
		expect(notes.at(-1)).toEqual({ text: "recon model set to inherit parent model (persistent)", level: "info" });
		mockRunWithModel(CLAUDE_HAIKU, "inherited");
		await execAgent(
			tools,
			{ prompt: "check", description: "check", subagent_type: "recon", run_in_background: false },
			{ id: "tc-inherit", onUpdate: vi.fn(), context },
		);
		expect(vi.mocked(runAgent).mock.calls[0]?.[3]?.model).toBe(CLAUDE_HAIKU);

		await command.handler("model recon default", context);
		expect(getAgentConfig("recon")?.model).toBe(DEFAULT_RECON_MODEL);
		expect(existsSync(overridesPath)).toBe(false);
		expect(notes.at(-1)).toEqual({ text: `recon model reset to default (${DEFAULT_RECON_MODEL})`, level: "info" });

		await command.handler("model recon magpie/claude-haiku-4-5 --session", context);
		expect(getAgentConfig("recon")?.model).toBe("magpie/claude-haiku-4-5");
		await command.handler("model recon magpie/deepseek-v3.2", context);
		expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
		expect(notes.at(-1)).toEqual({ text: "recon model set to magpie/deepseek-v3.2", level: "info" });

		await command.handler("model recon magpie/claude-haiku-4-5 --session", context);
		expect(getAgentConfig("recon")?.model).toBe("magpie/claude-haiku-4-5");
		await command.handler("model recon default --session", context);
		expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
		expect(existsSync(overridesPath)).toBe(true);
		expect(notes.at(-1)).toEqual({ text: "recon session model override cleared (now using magpie/deepseek-v3.2)", level: "info" });

		await command.handler("model recon default", context);
		await command.handler("model recon magpie/claude-haiku-4-5 --session", context);
		await command.handler("model recon default --session", context);
		expect(getAgentConfig("recon")?.model).toBe(DEFAULT_RECON_MODEL);
		expect(notes.at(-1)).toEqual({ text: `recon model reset to default (${DEFAULT_RECON_MODEL})`, level: "info" });
	});

	it("rejects council advisors, warns on unknown/ambiguous models, and resolves unique bare model IDs", async () => {
		const { command } = boot();
		const { context, notes } = makeCmdCtx();
		const overridesPath = join(getAgentDir(), SUBAGENT_MODELS_FILENAME);

		expect(getAgentConfig("council-balthasar")?.model).toBe("magpie/claude-fable-5-2");
		await command.handler("model council-balthasar magpie/deepseek-v3.2", context);
		expect(getAgentConfig("council-balthasar")?.model).toBe("magpie/claude-fable-5-2");
		expect(existsSync(overridesPath)).toBe(false);
		expect(notes.at(-1)).toEqual({
			text: 'Council advisor "council-balthasar" has a pinned model and cannot be overridden.',
			level: "warning",
		});

		await command.handler("model recon magpie/deepseek-v3", context);
		expect(notes.at(-1)?.level).toBe("warning");
		expect(notes.at(-1)?.text).toContain('Model "magpie/deepseek-v3" was not found');
		expect(notes.at(-1)?.text).toContain("magpie/deepseek-v3.2");
		expect(getAgentConfig("recon")?.model).toBe(DEFAULT_RECON_MODEL);
		expect(existsSync(overridesPath)).toBe(false);

		await command.handler("model recon claude-haiku-4-5", context);
		expect(notes.at(-1)?.level).toBe("warning");
		expect(notes.at(-1)?.text).toContain("magpie/claude-haiku-4-5");
		expect(notes.at(-1)?.text).toContain("anthropic/claude-haiku-4-5");
		expect(getAgentConfig("recon")?.model).toBe(DEFAULT_RECON_MODEL);

		await command.handler("model recon deepseek-v3.2", context);
		expect(notes.at(-1)).toEqual({ text: "recon model set to magpie/deepseek-v3.2", level: "info" });
		expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
	});

	it("supports interactive /agents model picker and Tab argument completions", async () => {
		const { command, lifecycle } = boot();
		const seenSelects: Array<{ title: string; options: string[] }> = [];
		const { context } = makeCmdCtx({
			hasUI: true,
			ui: {
				select: vi.fn(async (title: string, options: string[]) => {
					seenSelects.push({ title, options });
					if (title === "Select agent to configure model") return options.find((o) => o.startsWith("recon — "));
					if (title === "Select model for recon (this session)") return "Inherit parent session model";
					return undefined;
				}),
			},
		});

		await command.handler("model --session", context);
		expect(seenSelects[0]?.title).toBe("Select agent to configure model");
		expect(seenSelects[0]?.options).toContain(`recon — ${DEFAULT_RECON_MODEL}`);
		expect(seenSelects[0]?.options).toContain("worker — inherit");
		expect(seenSelects[0]?.options.some((o) => o.startsWith("council-"))).toBe(false);
		expect(getAgentConfig("recon")?.model).toBeUndefined();
		expect(existsSync(join(getAgentDir(), SUBAGENT_MODELS_FILENAME))).toBe(false);

		await lifecycle.get("session_start")?.({ reason: "startup" }, context);
		expect(command.getArgumentCompletions("")?.map((i: any) => i.value)).toEqual(["model"]);
		expect(command.getArgumentCompletions("mo")?.map((i: any) => i.value)).toEqual(["model"]);
		expect(command.getArgumentCompletions("model")).toBeNull();

		const agentCompletions = command.getArgumentCompletions("model ")?.map((i: any) => i.label) ?? [];
		expect(agentCompletions).toEqual(expect.arrayContaining(["recon", "worker"]));
		expect(agentCompletions.some((l: string) => l.startsWith("council-"))).toBe(false);

		const targetCompletions = command.getArgumentCompletions("model recon ")?.map((i: any) => i.label) ?? [];
		expect(targetCompletions).toEqual(expect.arrayContaining(["default", "inherit", "--session", "magpie/deepseek-v3.2"]));
		expect(command.getArgumentCompletions("model recon deep")?.map((i: any) => i.value)).toEqual([
			"model recon magpie/deepseek-flash",
			"model recon magpie/deepseek-v3.2",
		]);
		expect(command.getArgumentCompletions("model recon inherit ")?.map((i: any) => i.value)).toEqual(["model recon inherit --session"]);
		await lifecycle.get("session_shutdown")?.({}, context);
	});
});
