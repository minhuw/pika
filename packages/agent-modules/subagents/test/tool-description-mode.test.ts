import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setDefaultsDisabled } from "../src/agent-types.js";
import subagentsExtension from "../src/index.js";
import { DEFAULT_AGENT_NAMES } from "../src/types.js";
import { setWorktreeIsolationEnabled } from "../src/worktree.js";
import { type Hermetic, hermeticDir, makePi, writeAgentFile } from "./helpers/suite-b-fixtures.js";

const EXAMPLE_TEMPLATE = fileURLToPath(new URL("../examples/agent-tool-description.md", import.meta.url));
const writeTpl = (dir: string, content: string) => writeFileSync(join(dir, ".pi", "agent-tool-description.md"), content);

describe("toolDescriptionMode", () => {
	let env: Hermetic | undefined;
	const shutdowns: Array<() => Promise<void>> = [];

	function setup(settings?: Record<string, unknown>, beforeBoot?: (dir: string, agentDir: string) => void) {
		env?.restore();
		setWorktreeIsolationEnabled(true);
		setDefaultsDisabled(false);
		env = hermeticDir({ settings });
		beforeBoot?.(env.dir, process.env.PI_CODING_AGENT_DIR!);
		const { pi, tools, lifecycle } = makePi();
		subagentsExtension(pi);
		shutdowns.push(async () => lifecycle.get("session_shutdown")?.({}, { hasUI: false, ui: {} } as any));
		return tools;
	}

	afterEach(async () => {
		for (const fn of shutdowns.splice(0)) await fn();
		setWorktreeIsolationEnabled(true);
		setDefaultsDisabled(false);
		env?.restore();
		env = undefined;
	});

	it("defaults to full, drops invalid modes, and includes all full contracts & strategy descriptions", () => {
		const tool = setup().get("Agent");
		const desc: string = tool.description;
		expect(desc).toContain("## Usage notes");
		expect(desc).toContain("## Writing the prompt");
		expect(desc).toContain('"thorough"');
		const visible = `${desc}\n${JSON.stringify(tool.parameters)}`;
		for (const c of [
			"run_in_background",
			"resume",
			"steer_subagent",
			"worktree",
			".pi/agents/",
			"self-contained",
			"model",
			"thinking",
			"inherit_context",
		]) {
			expect(visible).toContain(c);
		}
		for (const name of ["run_in_background", "thinking", "inherit_context"]) {
			expect(tool.parameters?.properties?.[name]?.description?.length ?? 0).toBeGreaterThan(40);
		}
		expect(setup({ toolDescriptionMode: "tiny" }).get("Agent").description).toContain("## Usage notes");
	});

	it("compact mode swaps in the short description with one-line type list and all load-bearing contracts", () => {
		const desc: string = setup({ toolDescriptionMode: "compact" }).get("Agent").description;
		expect(desc).toContain("Launch an autonomous agent");
		expect(desc).not.toContain("## Usage notes");
		expect(desc).not.toContain("## Writing the prompt");
		for (const name of DEFAULT_AGENT_NAMES) expect(desc).toContain(`- ${name}:`);
		expect(desc).toContain("- recon: Fast read-only codebase reconnaissance. (Tools:");
		expect(desc).not.toContain('"thorough"');
		expect(desc.length).toBeLessThan(1600);
		for (const c of ["run_in_background", "resume", "steer_subagent", 'isolation: "worktree"', ".pi/agents/", "self-contained"]) {
			expect(desc).toContain(c);
		}
	});

	it.each(["full", "compact", "custom"])("enforces configured-type-or-inherit guidance in %s mode", (mode) => {
		const tools = setup({ toolDescriptionMode: mode, workflowsEnabled: true }, (dir) => {
			if (mode === "custom") writeTpl(dir, "My custom delegation guidance.");
		});
		expect(tools.has("list_subagent_models")).toBe(false);
		const agent = tools.get("Agent");
		expect(agent.parameters.properties).not.toHaveProperty("model");
		for (const p of [
			"Select an existing agent type",
			"configured model is authoritative",
			"inherit the current parent model",
			"Model overrides are unavailable",
		]) {
			expect(agent.description).toContain(p);
		}
		expect(tools.get("SubagentWorkflow").description).not.toContain("model?: string");
		expect(tools.get("SubagentWorkflow").description).toContain("Model overrides are unavailable");
		if (mode === "compact") expect(agent.description.length).toBeLessThan(1600);
	});

	it("custom mode renders project/global templates, substitutes all placeholders, and warns when missing", () => {
		const projDesc: string = setup({ toolDescriptionMode: "custom" }, (dir) => {
			writeTpl(dir, "My agents:\n{{typeList}}\n\nGlobal dir: {{agentDir}}\nUnknown: {{nope}}\nCost: $& stays literal");
		}).get("Agent").description;
		expect(projDesc).toContain("My agents:");
		expect(projDesc).toContain("- worker:");
		expect(projDesc).toContain(`Global dir: ${process.env.PI_CODING_AGENT_DIR}`);
		expect(projDesc).toContain("Unknown: {{nope}}");
		expect(projDesc).toContain("Cost: $& stays literal");
		expect(projDesc).not.toContain("## Usage notes");

		const globDesc: string = setup({ toolDescriptionMode: "custom" }, (_dir, agentDir) => {
			writeFileSync(join(agentDir, "agent-tool-description.md"), "GLOBAL CUSTOM\n{{compactTypeList}}");
		}).get("Agent").description;
		expect(globDesc).toContain("GLOBAL CUSTOM");
		expect(globDesc).toContain("- recon: Fast read-only codebase reconnaissance. (Tools:");

		const allDesc: string = setup({ toolDescriptionMode: "custom" }, (dir) => {
			writeTpl(dir, "A {{typeList}} B {{compactTypeList}} C {{agentDir}} D {{scheduleGuideline}} E {{isolationGuideline}} F");
		}).get("Agent").description;
		expect(allDesc).not.toContain("{{");
		expect(allDesc).not.toContain("}}");

		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(setup({ toolDescriptionMode: "custom" }).get("Agent").description).toContain("## Usage notes");
			expect(warn).toHaveBeenCalledWith(expect.stringContaining("no agent-tool-description.md found"));
		} finally {
			warn.mockRestore();
		}
	});

	it.each([
		["scheduleGuideline on", {}, "{{scheduleGuideline}}", "RULES:\n- Use `schedule` only when", undefined],
		["scheduleGuideline off", { schedulingEnabled: false }, "{{scheduleGuideline}}", "RULES:\nEND", "schedule"],
		["isolationGuideline on", {}, "{{isolationGuideline}}", 'RULES:\n- Use isolation: "worktree"', undefined],
		["isolationGuideline off", { worktreeIsolation: false }, "{{isolationGuideline}}", "RULES:\nEND", "isolation"],
	] as const)("%s", (_label, extra, token, expected, forbidden) => {
		const desc: string = setup({ toolDescriptionMode: "custom", ...extra }, (dir) => writeTpl(dir, `RULES:${token}\nEND`)).get(
			"Agent",
		).description;
		expect(desc).toContain(expected);
		if (forbidden) expect(desc).not.toContain(forbidden);
	});

	it("the shipped example template renders byte-identical to the full description", async () => {
		const tools = setup({ toolDescriptionMode: "custom" }, (dir) => writeTpl(dir, readFileSync(EXAMPLE_TEMPLATE, "utf-8")));
		writeFileSync(join(env!.dir, ".pi", "subagents.json"), JSON.stringify({ toolDescriptionMode: "full" }));
		const second = makePi();
		subagentsExtension(second.pi);
		try {
			expect(tools.get("Agent").description).toBe(second.tools.get("Agent").description);
		} finally {
			await second.lifecycle.get("session_shutdown")?.({}, { hasUI: false, ui: {} } as any);
		}
	});

	describe("exploration guideline names recon only when it can be spawned", () => {
		const exploreLine = (tools: Map<string, any>) =>
			(tools.get("Agent").promptGuidelines as string[]).find((g) => g.startsWith("For broad codebase exploration"));

		it.each([
			["default suggests recon", undefined, false, true],
			["disableDefaultAgents drops recon", { disableDefaultAgents: true }, false, false],
			["disabled recon.md drops recon", undefined, true, false],
		] as const)("%s", (_label, settings, disableFile, expectsRecon) => {
			const line = exploreLine(
				setup(settings, (dir) => disableFile && writeAgentFile(dir, "recon", "---\ndescription: off\nenabled: false\n---\nbody")),
			);
			expect(line).toBeDefined();
			expect(line!.includes("recon")).toBe(expectsRecon);
		});
	});

	describe("schedulingEnabled and worktreeIsolation gating", () => {
		const props = (tools: Map<string, any>) => Object.keys(tools.get("Agent").parameters?.properties ?? {});

		it("gates schedule parameter", () => {
			expect(props(setup())).toContain("schedule");
			const names = props(setup({ schedulingEnabled: false }));
			expect(names).not.toContain("schedule");
			expect(names).toEqual(expect.arrayContaining(["prompt", "description", "subagent_type"]));
		});

		it("gates isolation parameter and prose in full and compact modes", () => {
			const def = setup();
			expect(props(def)).toContain("isolation");
			expect(def.get("Agent").description).toContain('Use isolation: "worktree"');

			const off = setup({ worktreeIsolation: false });
			const names = props(off);
			expect(names).not.toContain("isolation");
			expect(off.get("Agent").description).not.toContain("isolation");
			expect(names).toEqual(expect.arrayContaining(["prompt", "description", "subagent_type", "schedule"]));

			expect(setup({ toolDescriptionMode: "compact" }).get("Agent").description).toContain('isolation: "worktree"');
			const compactOff = setup({ toolDescriptionMode: "compact", worktreeIsolation: false }).get("Agent").description;
			expect(compactOff).not.toContain("isolation");
			expect(compactOff).toContain("resume continues a previous agent by ID");
		});
	});

	describe("tool scope suffix reflects the real built-in set", () => {
		it.each([
			["tools: none never claims *", "quiet", "tools: none", undefined, [], ["*"]],
			["tools: none + extensions: false", "silent", "tools: none\nextensions: false", undefined, ["none"], []],
			["tools: none + isolated: true", "silent", "tools: none\nisolated: true", undefined, ["none"], []],
			[
				"tools: none with extensions",
				"probe",
				'tools: none\nextensions: "./ext-alpha.mjs"',
				undefined,
				["no built-ins, extension tools only"],
				["*", "none"],
			],
			["ext:-only tools", "extonly", 'tools: "ext:probe.mjs"', undefined, ["no built-ins, extension tools only"], ["*"]],
			["compact shares suffix builder", "quiet", "tools: none\nextensions: false", { toolDescriptionMode: "compact" }, ["none"], ["*"]],
			["omitted tools renders *", "broad", "", undefined, ["*"], []],
			["narrowed tools lists names", "narrow", "tools: read, grep", undefined, ["read, grep"], []],
		] as const)("%s", (_label, name, fm, settings, has, lacks) => {
			const tools = setup(settings, (dir) =>
				writeAgentFile(dir, name, `---\ndescription: ${name} agent.\n${fm ? `${fm}\n` : ""}---\n\nBody.\n`),
			);
			const desc: string = tools.get("Agent").description;
			const fmt = (s: string) => `- ${name}: ${name} agent. (Tools: ${s})`;
			for (const s of has) expect(desc).toContain(fmt(s));
			for (const s of lacks) expect(desc).not.toContain(fmt(s));
		});
	});
});
