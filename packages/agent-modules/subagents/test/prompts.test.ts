import { beforeEach, describe, expect, it } from "vitest";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { buildAgentPrompt, inheritableParentPrompt } from "../src/prompts.js";
import type { AgentConfig, EnvInfo } from "../src/types.js";

const env: EnvInfo = { isGitRepo: true, branch: "main", platform: "darwin" };
const envNoGit: EnvInfo = { isGitRepo: false, branch: "", platform: "linux" };
const REDELEGATE =
	"You are already the dedicated agent for this task. Do the work directly — do not re-delegate your entire assignment to another single subagent.";

const cfg = (o: Partial<AgentConfig> = {}): AgentConfig => ({
	name: "test-agent",
	description: "Test",
	builtinToolNames: [],
	extensions: true,
	skills: true,
	systemPrompt: "Custom instructions.",
	promptMode: "replace",
	inheritContext: false,
	runInBackground: false,
	isolated: false,
	...o,
});

const expectParts = (text: string, has: string[], lacks: string[] = []) => {
	for (const s of has) expect(text).toContain(s);
	for (const s of lacks) expect(text).not.toContain(s);
};

beforeEach(() => registerAgents(new Map()));

describe("buildAgentPrompt", () => {
	it("includes cwd/git info, handles non-git repos, and marks recon/analyst read-only", () => {
		expectParts(buildAgentPrompt(getAgentConfig("worker")!, "/workspace", env), ["/workspace", "Branch: main", "darwin"]);
		expectParts(buildAgentPrompt(getAgentConfig("recon")!, "/workspace", envNoGit), ["Not a git repository"], ["Branch:"]);
		expectParts(buildAgentPrompt(getAgentConfig("recon")!, "/workspace", env), ["READ-ONLY", "codebase reconnaissance specialist"]);
		expectParts(buildAgentPrompt(getAgentConfig("analyst")!, "/workspace", env), [
			"READ-ONLY ANALYST",
			"read-only deep analysis and codebase audit specialist",
		]);
	});

	it("builds worker bounded-task prompt and re-delegation guideline in replace & append modes", () => {
		expectParts(
			buildAgentPrompt(getAgentConfig("worker")!, "/workspace", env, "You are a parent coding agent with full powers."),
			["implement a bounded task"],
			[
				"parent coding agent with full powers",
				"<sub_agent_context>",
				"<inherited_system_prompt>",
				"READ-ONLY",
				"<agent_instructions>",
				"re-delegate",
			],
		);
		expectParts(buildAgentPrompt(getAgentConfig("worker")!, "/workspace", env), ["coding agent"], ["READ-ONLY"]);
		expectParts(buildAgentPrompt(getAgentConfig("worker")!, "/workspace", env, undefined, { delegationGuideline: true }), [
			REDELEGATE,
			"implement a bounded task",
		]);
		const delegator: AgentConfig = { ...getAgentConfig("worker")!, name: "delegator", systemPrompt: "", promptMode: "append" };
		expect(buildAgentPrompt(delegator, "/workspace", env, "Parent.", { delegationGuideline: true })).toContain(REDELEGATE);
	});

	it("handles append and replace prompt modes with/without parent prompt and tool bridge", () => {
		expectParts(
			buildAgentPrompt(
				cfg({ name: "appender", promptMode: "append", systemPrompt: "Extra custom instructions here." }),
				"/workspace",
				env,
				"You are a parent coding agent with special powers.",
			),
			[
				"/workspace",
				"parent coding agent with special powers",
				"<sub_agent_context>",
				"<agent_instructions>",
				"Extra custom instructions here.",
				"Use the read tool instead of cat",
				"Use the edit tool instead of sed",
				"Use the grep tool instead of",
			],
			["<inherited_system_prompt>"],
		);
		expectParts(
			buildAgentPrompt(cfg({ name: "no-parent", promptMode: "append", systemPrompt: "Extra stuff." }), "/workspace", env),
			["/workspace", "<sub_agent_context>", "Use the read tool instead of cat", "coding agent", "Extra stuff."],
			["<inherited_system_prompt>"],
		);
		expectParts(
			buildAgentPrompt(cfg({ name: "clone", promptMode: "append", systemPrompt: "" }), "/workspace", env, "You are a parent coding agent."),
			["parent coding agent", "<sub_agent_context>"],
			["<inherited_system_prompt>", "<agent_instructions>"],
		);
		expectParts(buildAgentPrompt(cfg({ name: "custom", systemPrompt: "You are a specialized agent." }), "/workspace", env), [
			"You are a specialized agent.",
			"/workspace",
			"You are a pi coding agent sub-agent",
		]);
		expectParts(
			buildAgentPrompt(
				cfg({ name: "standalone", systemPrompt: "You are a standalone agent." }),
				"/workspace",
				env,
				"SECRET parent prompt content",
			),
			["You are a standalone agent."],
			["SECRET parent prompt content", "<sub_agent_context>"],
		);
	});

	it("injects memory and preloaded skill extras (and omits them when absent)", () => {
		expectParts(
			buildAgentPrompt(cfg({ systemPrompt: "You are a memory agent." }), "/workspace", env, undefined, {
				memoryBlock: "# Agent Memory\nYou have persistent memory at /tmp/mem/",
			}),
			["You are a memory agent.", "Agent Memory", "persistent memory"],
		);
		expectParts(
			buildAgentPrompt(cfg({ promptMode: "append" }), "/workspace", env, "Parent prompt.", {
				memoryBlock: "# Agent Memory\nPersistent memory here.",
			}),
			["<sub_agent_context>", "Agent Memory", "Custom instructions."],
		);
		expectParts(
			buildAgentPrompt(cfg(), "/workspace", env, undefined, {
				skillBlocks: [
					{ name: "api-conventions", content: "Use REST endpoints." },
					{ name: "error-handling", content: "Handle errors gracefully." },
				],
			}),
			["Preloaded Skill: api-conventions", "Use REST endpoints.", "Preloaded Skill: error-handling", "Handle errors gracefully."],
		);
		expectParts(
			buildAgentPrompt(cfg(), "/workspace", env, undefined, {
				memoryBlock: "# Memory\nRemember this.",
				skillBlocks: [{ name: "skill1", content: "Skill content." }],
			}),
			["# Memory", "Preloaded Skill: skill1"],
		);
		expectParts(buildAgentPrompt(cfg(), "/workspace", env), [], ["Agent Memory", "Preloaded Skill"]);
	});

	it("positions active_agent, worktree_isolation, and workflow_child tags in both modes", () => {
		expect(buildAgentPrompt(cfg({ name: "my-agent" }), "/workspace", env)).toMatch(/^<active_agent name="my-agent"\/>/);
		expect(buildAgentPrompt(cfg({ name: "Some Agent With Spaces" }), "/workspace", env)).toContain(
			'<active_agent name="Some Agent With Spaces"/>',
		);

		const appended = buildAgentPrompt(cfg({ name: "my-agent", promptMode: "append" }), "/workspace", env, "Parent prompt.");
		expect(appended.startsWith("Parent prompt.")).toBe(true);
		expect(appended.indexOf("<sub_agent_context>")).toBeGreaterThan(-1);
		expect(appended.indexOf('<active_agent name="my-agent"/>')).toBeGreaterThan(appended.indexOf("<sub_agent_context>"));

		for (const promptMode of ["replace", "append"] as const) {
			const plain = buildAgentPrompt(cfg({ promptMode }), "/workspace", env, "Parent.", {});
			expect(plain.indexOf('<active_agent name="test-agent"/>')).toBeLessThan(plain.indexOf("# Environment"));
			expectParts(plain, [], ["<worktree_isolation>", "<workflow_child>"]);

			const wt = buildAgentPrompt(cfg({ promptMode }), "/wt/copy", env, "Parent prompt.", { worktreeBase: "/repo" });
			expectParts(wt, ["isolated git worktree copy of /repo", "never in /repo, even if other instructions name that path"]);
			expect(wt.indexOf("<worktree_isolation>")).toBeGreaterThan(wt.indexOf("Working directory: /wt/copy"));

			const wf = buildAgentPrompt(cfg({ promptMode }), "/workspace", env, "Parent prompt.", { workflowChild: true });
			expectParts(wf, ["<workflow_child>", "Your final message IS the return value", "no preamble"]);
			expect(wf.indexOf("<workflow_child>")).toBeGreaterThan(wf.indexOf("Working directory: /workspace"));

			if (promptMode === "append") {
				expect(wt.startsWith("Parent prompt.")).toBe(true);
				expect(wt.indexOf("<worktree_isolation>")).toBeGreaterThan(wt.indexOf("<sub_agent_context>"));
				expect(wf.startsWith("Parent prompt.")).toBe(true);
				expect(wf.indexOf("<workflow_child>")).toBeGreaterThan(wf.indexOf("<sub_agent_context>"));
			}
		}

		const both = buildAgentPrompt(cfg({ promptMode: "append" }), "/wt/copy", env, "Parent.", {
			worktreeBase: "/repo",
			workflowChild: true,
		});
		expect(both).toContain("<worktree_isolation>");
		expect(both.indexOf("<workflow_child>")).toBeGreaterThan(both.indexOf("<worktree_isolation>"));
	});
});

describe("inheritableParentPrompt", () => {
	const preamble = "You are pi.\n\n<project_context>\nRules.\n</project_context>";
	const skills = "<skills>\n<available_skills>\n  <skill><name>a</name></skill>\n</available_skills>\n</skills>";

	it.each([
		[`${preamble}\n\n${skills}\n\n<cwd>\n/work\n</cwd>\n\n<extension_instructions>\nX\n</extension_instructions>`, "/work", preamble],
		[`${preamble}\n\n<cwd>\n/work\n</cwd>`, "/work", preamble],
		[`${preamble}\n\n<cwd>\nC:/work\n</cwd>`, "C:\\work", preamble],
		[`${preamble}\n\n${skills}`, "/work", `${preamble}\n\n${skills}`],
	])("extracts inheritable prefix for cwd=%s", (rendered, cwd, expected) => {
		expect(inheritableParentPrompt(rendered, cwd)).toBe(expected);
	});

	it("keeps prompt when cwd does not match", () => {
		expect(inheritableParentPrompt(`${preamble}\n\n<cwd>\n/other\n</cwd>`, "/work")).toContain("/other");
	});
});
