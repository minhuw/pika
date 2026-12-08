import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serializeAgentFile } from "../src/agent-file-toggle.js";
import { BUILTIN_TOOL_NAMES } from "../src/agent-types.js";
import { loadCustomAgents } from "../src/custom-agents.js";
import { MAX_PACKAGE_RESOURCE_BYTES } from "../src/package-resources.js";
import type { AgentConfig } from "../src/types.js";
import { createTempEnv, writeFiles } from "./helpers/suite-a-fixtures.js";

const ALL_TOOLS = [...BUILTIN_TOOL_NAMES];
const fm = (header: string, body = "Prompt.") => (header ? `---\n${header}\n---\n\n${body}` : `---\n---\n\n${body}`);
const brokenFm = (name: string) => fm(`name: ${name}\ndescription: Use this: that`, "Broken body.");

function captureWarns(fn: () => void): string[] {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		fn();
		return warn.mock.calls.map((args) => String(args[0]));
	} finally {
		warn.mockRestore();
	}
}

describe("loadCustomAgents", () => {
	let env: ReturnType<typeof createTempEnv>;
	beforeEach(() => {
		env = createTempEnv("pi-test-", { isolateHome: true });
	});
	afterEach(() => env.restore());

	const writeAgent = (name: string, content: string) => env.writeAgent(name, content, ".pi");
	const writeWorkspaceAgent = (name: string, content: string) => env.writeAgent(name, content, ".agents");
	const loadOne = (name: string, content: string) => (writeAgent(name, content), loadCustomAgents(env.dir).get(name)!);

	it("returns empty map when custom agent dirs do not exist", () => {
		expect(loadCustomAgents(env.dir).size).toBe(0);
	});

	it("loads a workspace project agent from .agents/agents", () => {
		writeWorkspaceAgent("reviewer", fm("description: Workspace Reviewer", "Workspace prompt."));
		const result = loadCustomAgents(env.dir);
		expect(result.size).toBe(1);
		expect(result.get("reviewer")).toMatchObject({
			description: "Workspace Reviewer",
			systemPrompt: "Workspace prompt.",
			source: "project",
		});
	});

	it(".pi/agents overrides .agents/agents on a name clash", () => {
		writeWorkspaceAgent("dupe", fm("description: Workspace Project", "Workspace prompt."));
		writeAgent("dupe", fm("description: Pi Project", "Pi prompt."));
		const result = loadCustomAgents(env.dir);
		expect(result.size).toBe(1);
		expect(result.get("dupe")).toMatchObject({ description: "Pi Project", systemPrompt: "Pi prompt." });
	});

	it("workspace project agents override global agents", () => {
		const globalAgentDir = join(env.dir, "global-agent-dir");
		process.env.PI_CODING_AGENT_DIR = globalAgentDir;
		writeFiles(globalAgentDir, { "agents/dupe.md": fm("description: Global", "Global prompt.") });
		writeWorkspaceAgent("dupe", fm("description: Workspace Project", "Workspace prompt."));
		const result = loadCustomAgents(env.dir);
		expect(result.size).toBe(1);
		expect(result.get("dupe")).toMatchObject({ description: "Workspace Project", systemPrompt: "Workspace prompt." });
	});

	it("loads a basic agent with all frontmatter fields", () => {
		writeAgent(
			"auditor",
			`---
description: Security Auditor
tools: read, grep, find
model: anthropic/claude-opus-4-6
thinking: high
max_turns: 30
persist_session: true
output_transcript: false
session_dir: .seams/pi-sessions/seam-plan-reviewer
allowed_subagents: scout, reviewer
prompt_mode: replace
inherit_context: true
run_in_background: true
isolated: true
---

You are a security auditor.`,
		);
		const result = loadCustomAgents(env.dir);
		expect(result.size).toBe(1);
		expect(result.get("auditor")!).toMatchObject({
			name: "auditor",
			description: "Security Auditor",
			builtinToolNames: ["read", "grep", "find"],
			model: "anthropic/claude-opus-4-6",
			thinking: "high",
			maxTurns: 30,
			persistSession: true,
			outputTranscript: false,
			sessionDir: ".seams/pi-sessions/seam-plan-reviewer",
			allowedSubagents: ["scout", "reviewer"],
			promptMode: "replace",
			inheritContext: true,
			runInBackground: true,
			isolated: true,
			systemPrompt: "You are a security auditor.",
		});
	});

	it("uses sensible defaults when frontmatter is empty", () => {
		const agent = loadOne("minimal", fm("", "Just a prompt."));
		expect(agent).toMatchObject({
			name: "minimal",
			description: "minimal",
			builtinToolNames: BUILTIN_TOOL_NAMES,
			extensions: true,
			skills: true,
			promptMode: "replace",
			systemPrompt: "Just a prompt.",
		});
		const unset = [
			"displayName",
			"color",
			"model",
			"thinking",
			"maxTurns",
			"persistSession",
			"outputTranscript",
			"sessionDir",
			"allowedSubagents",
			"inheritContext",
			"runInBackground",
			"isolated",
		] as const;
		for (const key of unset) expect(agent[key]).toBeUndefined();
	});

	it("uses sensible defaults when no frontmatter at all", () => {
		expect(loadOne("bare", "Just a system prompt, no frontmatter.")).toMatchObject({
			name: "bare",
			description: "bare",
			builtinToolNames: BUILTIN_TOOL_NAMES,
			systemPrompt: "Just a system prompt, no frontmatter.",
		});
	});

	it("parses allowed_subagents: off by default, `all` wildcard, csv restriction", () => {
		const cases: Array<[string, string, unknown]> = [
			["omitted", "", undefined],
			["unrestricted", "allowed_subagents: all", "all"],
			["wildcard", 'allowed_subagents: "*"', "all"],
			["mixed-case", "allowed_subagents: scout, ALL", "all"],
			["none", "allowed_subagents: none", undefined],
			["blank", "allowed_subagents:", undefined],
			["restricted", "allowed_subagents: scout, reviewer", ["scout", "reviewer"]],
		];
		for (const [name, header] of cases) writeAgent(name, fm(header));
		const result = loadCustomAgents(env.dir);
		for (const [name, , expected] of cases) expect(result.get(name)!.allowedSubagents).toEqual(expected);
	});

	it('accepts booleans like extensions:/skills: do, instead of a type named "true"', () => {
		writeAgent("bool-on", fm("allowed_subagents: true", "On."));
		writeAgent("bool-off", fm("allowed_subagents: false", "Off."));
		const result = loadCustomAgents(env.dir);
		expect(result.get("bool-on")!.allowedSubagents).toBe("all");
		expect(result.get("bool-off")!.allowedSubagents).toBeUndefined();
	});

	it.each<[string, string, string[], string[] | undefined]>([
		["tools: none → empty array", "tools: none", [], undefined],
		["unknown tool names pass through", "tools: read, my_custom_tool, grep", ["read", "my_custom_tool", "grep"], undefined],
		["ext: entries partition into extSelectors", "tools: read, ext:foo, ext:bar/x", ["read"], ["ext:foo", "ext:bar/x"]],
		["only ext: entries yields zero built-ins", "tools: ext:foo/bar", [], ["ext:foo/bar"]],
		["'*' expands to all built-ins + ext:", 'tools: "*, ext:foo"', ALL_TOOLS, ["ext:foo"]],
		["'all' composes with ext: like '*'", 'tools: "all, ext:foo"', ALL_TOOLS, ["ext:foo"]],
		["extSelectors undefined without ext:", "tools: read, bash", ["read", "bash"], undefined],
	])("tools: %s", (_title, header, tools, ext) => {
		const agent = loadOne("t", fm(header));
		expect(agent.builtinToolNames).toEqual(tools);
		expect(agent.extSelectors).toEqual(ext);
	});

	it("tools: 'all' is a case-insensitive alias for '*' (closes #75)", () => {
		for (const [name, value] of [
			["all-lower", "all"],
			["all-upper", "ALL"],
			["all-mixed", "All"],
		]) {
			const agent = loadOne(name, fm(`tools: ${value}`, "Alias."));
			expect(agent.builtinToolNames).toEqual(BUILTIN_TOOL_NAMES);
			expect(agent.extSelectors).toBeUndefined();
		}
	});

	it.each<[string, string, AgentConfig["extensions"], AgentConfig["skills"]]>([
		["extensions/skills false", "extensions: false\nskills: false", false, false],
		["allowlists", "extensions: web-search, mcp-server\nskills: planning, review", ["web-search", "mcp-server"], ["planning", "review"]],
		["inherit_* aliases", "inherit_extensions: false\ninherit_skills: false", false, false],
		["none → false", "extensions: none\nskills: none", false, false],
		["true → inherit all", "extensions: true\nskills: true", true, true],
	])("extensions & skills: %s", (_title, header, extensions, skills) => {
		const agent = loadOne("e", fm(header));
		expect(agent.extensions).toEqual(extensions);
		expect(agent.skills).toEqual(skills);
	});

	it("parses exclude_extensions CSV, YAML list, and omitted/none", () => {
		writeAgent("csv", fm("extensions: true\nexclude_extensions: pi-notify, telemetry"));
		writeAgent("yaml", fm("exclude_extensions:\n  - pi-notify"));
		writeAgent("plain", fm("description: plain"));
		writeAgent("explicit-none", fm("exclude_extensions: none"));
		const result = loadCustomAgents(env.dir);
		expect(result.get("csv")!.extensions).toBe(true);
		expect(result.get("csv")!.excludeExtensions).toEqual(["pi-notify", "telemetry"]);
		expect(result.get("yaml")!.excludeExtensions).toEqual(["pi-notify"]);
		expect(result.get("plain")!.excludeExtensions).toBeUndefined();
		expect(result.get("explicit-none")!.excludeExtensions).toBeUndefined();
	});

	it.each<[string, string, keyof AgentConfig, unknown]>([
		["thinking passes through unvalidated", "thinking: turbo", "thinking", "turbo"],
		["thinking: max (#147)", "thinking: max", "thinking", "max"],
		["max_turns: 0 as unlimited", "max_turns: 0", "maxTurns", 0],
		["rejects negative max_turns", "max_turns: -5", "maxTurns", undefined],
		["prompt_mode: append", "prompt_mode: append", "promptMode", "append"],
		["unknown prompt_mode defaults to replace", "prompt_mode: merge", "promptMode", "replace"],
		["enabled: false", "enabled: false", "enabled", false],
		["disallowed_tools CSV", "disallowed_tools: bash, write", "disallowedTools", ["bash", "write"]],
		["disallowed_tools omitted", "description: Unrestricted", "disallowedTools", undefined],
		["memory: project", "memory: project", "memory", "project"],
		["memory: user", "memory: user", "memory", "user"],
		["memory omitted", "description: No memory", "memory", undefined],
		["rejects invalid memory", "memory: invalid", "memory", undefined],
		["isolation: worktree", "isolation: worktree", "isolation", "worktree"],
		["isolation omitted", "description: Normal", "isolation", undefined],
		["rejects invalid isolation", "isolation: docker", "isolation", undefined],
		["isolation: off", "isolation: off", "isolation", "off"],
		["isolation: false → off", "isolation: false", "isolation", "off"],
		["isolation: none → off", "isolation: none", "isolation", "off"],
		["isolation: no → off", "isolation: no", "isolation", "off"],
	])("frontmatter: %s", (_title, header, field, expected) => {
		expect(loadOne("f", fm(header))[field]).toEqual(expected);
	});

	it("loads multiple agents, skips non-.md files, overrides defaults, and allows empty body", () => {
		env.writeFiles({
			".pi/agents/notes.txt": "not an agent",
			".pi/agents/agent1.md": fm("description: First", "First agent."),
			".pi/agents/agent2.md": fm("description: Second", "Second agent."),
			".pi/agents/recon.md": fm("description: Custom recon", "Custom recon agent."),
			".pi/agents/nobody.md": "---\ndescription: No body\ntools: read\n---\n",
		});
		const result = loadCustomAgents(env.dir);
		expect(result.size).toBe(4);
		expect(result.has("notes")).toBe(false);
		expect(result.has("agent1")).toBe(true);
		expect(result.has("agent2")).toBe(true);
		expect(result.get("recon")!.description).toBe("Custom recon");
		expect(result.get("nobody")!.systemPrompt).toBe("");
	});

	it.each<[string, string, string, string, Partial<AgentConfig>]>([
		["takes type from name", "blubb", "name: code-review\ndescription: Reviews code", "code-review", { name: "code-review" }],
		["trims declared name", "blubb", 'name: " code-review "\ndescription: Reviews code', "code-review", { name: "code-review" }],
		["falls back to filename", "myagent", "description: My Agent", "myagent", { name: "myagent" }],
		["keeps display_name separate", "blubb", "name: code-review\ndisplay_name: MyAgent", "code-review", { displayName: "MyAgent" }],
		[
			"leaves displayName unset",
			"whatever",
			'name: code-reviewer\ncolor: "#8B5CF6"',
			"code-reviewer",
			{ displayName: undefined, color: "#8B5CF6" },
		],
		["accepts spaced name", "reviewer", "name: Code Reviewer\ndescription: Reviews code", "Code Reviewer", { name: "Code Reviewer" }],
	])("name resolution: %s", (_title, file, header, key, expected) => {
		writeAgent(file, fm(header));
		const result = loadCustomAgents(env.dir);
		if (file !== key) expect(result.get(file)).toBeUndefined();
		const agent = result.get(key)!;
		expect(agent.name).toBe(key);
		for (const [k, v] of Object.entries(expected)) expect(agent[k as keyof AgentConfig]).toEqual(v);
		expect(agent.sourcePath).toBe(join(env.dir, ".pi", "agents", `${file}.md`));
	});

	it("falls back to the filename for an empty or blank declared name", () => {
		writeAgent("myagent", fm('name: ""\ndescription: My Agent'));
		writeAgent("other", fm('name: "   "\ndescription: Other'));
		const result = loadCustomAgents(env.dir);
		expect(result.get("myagent")!.name).toBe("myagent");
		expect(result.get("other")!.name).toBe("other");
		expect(result.has("")).toBe(false);
	});

	it("refuses a name containing the plugin-scope separator", () => {
		writeAgent("scoped", fm("name: my-plugin:reviewer\ndescription: Reviews code"));
		const result = loadCustomAgents(env.dir);
		expect(result.get("my-plugin:reviewer")).toBeUndefined();
		expect(result.get("scoped")).toBeUndefined();
	});

	it("does not claim the rejected file was overriding its filename's agent", () => {
		let result!: Map<string, AgentConfig>;
		const message = captureWarns(() => {
			writeWorkspaceAgent("scoped", fm("description: An unrelated agent", "Body."));
			writeAgent("scoped", fm("name: my-plugin:reviewer\ndescription: Reviews code", "Body."));
			result = loadCustomAgents(env.dir);
		}).join("\n");
		expect(result.get("scoped")?.description).toBe("An unrelated agent");
		expect(message).toContain("reserved for plugin-scoped identifiers");
		expect(message).not.toContain("now loads from");
	});

	it("lets a later file win a declared-name clash, as a filename clash always did", () => {
		writeAgent("a-first", fm("name: shared\ndescription: first", "First."));
		writeAgent("b-second", fm("name: shared\ndescription: second", "Second."));
		const result = loadCustomAgents(env.dir);
		expect(result.get("shared")!.description).toBe("second");
		expect([...result.keys()].filter((k) => k === "shared")).toHaveLength(1);
	});

	it("skips a file with malformed frontmatter, names file & reason, and still loads others", () => {
		let result!: Map<string, AgentConfig>;
		const message = captureWarns(() => {
			writeAgent("broken", brokenFm("broken"));
			writeAgent("good", fm("description: Still loads", "Good body."));
			result = loadCustomAgents(env.dir);
		}).join("\n");
		expect(result.has("broken")).toBe(false);
		expect(result.get("good")?.description).toBe("Still loads");
		expect(message).toContain(join(env.dir, ".pi", "agents", "broken.md"));
		expect(message).toContain("Nested mappings are not allowed");
	});

	it("warns when a skipped file was overriding an agent that stays resolvable", () => {
		let result!: Map<string, AgentConfig>;
		const message = captureWarns(() => {
			writeWorkspaceAgent("dup", fm("description: Earlier definition", "Earlier body."));
			writeAgent("dup", brokenFm("dup"));
			result = loadCustomAgents(env.dir);
		}).join("\n");
		expect(result.get("dup")?.description).toBe("Earlier definition");
		expect(message).toContain(`Agent "dup" now loads from ${join(env.dir, ".agents", "agents", "dup.md")} instead`);
	});

	it.each([
		["the shadowed definition is disabled", "dup", true],
		["the skipped file overrode nothing", "lonely", false],
	])("does not claim a fallback when %s", (_label, name, withDisabledShadow) => {
		const message = captureWarns(() => {
			if (withDisabledShadow) writeWorkspaceAgent(name, fm("description: Earlier definition\nenabled: false"));
			writeAgent(name, brokenFm(name));
			loadCustomAgents(env.dir);
		}).join("\n");
		expect(message).toContain("Skipping agent file");
		expect(message).not.toContain("now loads from");
	});

	it("throws naming the file when strict, and skips it when not", () => {
		writeAgent("broken", brokenFm("broken"));
		writeAgent("healthy", fm("description: Fine", "Fine."));
		const brokenPath = join(env.dir, ".pi", "agents", "broken.md");
		expect(() => loadCustomAgents(env.dir, true)).toThrow(brokenPath);
		expect(() => loadCustomAgents(env.dir, true)).toThrow("Nested mappings are not allowed");
		captureWarns(() => {
			const result = loadCustomAgents(env.dir);
			expect(result.has("broken")).toBe(false);
			expect(result.has("healthy")).toBe(true);
		});
	});

	it("warns when a file breaks, not while it stays broken, and deduplicates reloads", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			writeAgent("flip", brokenFm("flip"));
			loadCustomAgents(env.dir);
			loadCustomAgents(env.dir);
			loadCustomAgents(env.dir);
			expect(warn).toHaveBeenCalledTimes(1);

			writeAgent("flip", fm("description: Fixed", "Fixed."));
			expect(loadCustomAgents(env.dir).get("flip")?.description).toBe("Fixed");

			writeAgent("flip", brokenFm("flip"));
			loadCustomAgents(env.dir);
			expect(warn).toHaveBeenCalledTimes(2);
		} finally {
			warn.mockRestore();
		}
	});

	it("honors PI_CODING_AGENT_DIR for global custom agent discovery", () => {
		const altAgentDir = env.makeExtraDir("pi-alt-agent-");
		process.env.PI_CODING_AGENT_DIR = altAgentDir;
		writeFiles(altAgentDir, { "agents/via-env.md": fm("description: Discovered via env var", "Test body.") });
		const result = loadCustomAgents(env.dir);
		expect(result.has("via-env")).toBe(true);
		expect(result.get("via-env")!.description).toBe("Discovered via env var");
	});

	describe("Claude Code tool names", () => {
		it.each<[string, string, Partial<AgentConfig>]>([
			[
				"maps built-ins case-insensitively and Glob/MultiEdit",
				"tools: Read, Grep, glob, LS, Bash, Edit, MultiEdit, Write, WebFetch",
				{ builtinToolNames: ["read", "grep", "find", "ls", "bash", "edit", "write", "WebFetch"], mcpToolPatterns: undefined },
			],
			[
				"routes bare mcp__ entries to mcpToolPatterns",
				"tools: Read, mcp__github__search_code, mcp__radius__*",
				{ builtinToolNames: ["read"], mcpToolPatterns: ["mcp__github__search_code", "mcp__radius__*"] },
			],
			[
				"expands server-level mcp__<server> to wildcard",
				"tools: read, mcp__radius, mcp__a__b, mcp__c__*",
				{ mcpToolPatterns: ["mcp__radius__*", "mcp__a__b", "mcp__c__*"] },
			],
			["reads disallowedTools and maps names", "disallowedTools: Write, Glob", { disallowedTools: ["Write", "write", "Glob", "find"] }],
			["keeps exact deny entry alongside mapped built-in", "disallowed_tools: glob, read", { disallowedTools: ["glob", "find", "read"] }],
			["prefers disallowed_tools over disallowedTools", "disallowed_tools: bash\ndisallowedTools: write", { disallowedTools: ["bash"] }],
			[
				"leaves pi-style entries unchanged",
				"tools: read, grep, ext:foo/bar\ndisallowed_tools: write",
				{ builtinToolNames: ["read", "grep"], extSelectors: ["ext:foo/bar"], mcpToolPatterns: undefined, disallowedTools: ["write"] },
			],
		])("%s", (_title, header, expected) => {
			const agent = loadOne("cc", fm(header));
			for (const [k, v] of Object.entries(expected)) expect(agent[k as keyof AgentConfig]).toEqual(v);
		});
	});

	describe("eject round-trip", () => {
		function roundTrip(cfg: Partial<AgentConfig>): AgentConfig {
			writeAgent(
				"rt",
				serializeAgentFile({ description: "Round trip agent", systemPrompt: "Body prompt.", promptMode: "append", ...cfg } as AgentConfig),
			);
			const loaded = loadCustomAgents(env.dir).get("rt");
			expect(loaded).toBeDefined();
			return loaded!;
		}

		it.each<[string, Partial<AgentConfig>]>([
			["narrowed tool list", { builtinToolNames: ["read", "grep"] }],
			["bare mcp__ entries", { builtinToolNames: ["read"], mcpToolPatterns: ["mcp__srv__tool", "mcp__other__*"] }],
			["full built-in set", { builtinToolNames: ALL_TOOLS }],
			["empty tool list as none (not all)", { builtinToolNames: [] }],
			["explicit run_in_background: false", { runInBackground: false }],
			[
				"ext/skill/disallowed lists",
				{ extensions: ["mcp", "pi-notify"], skills: ["planning", "review"], disallowedTools: ["write", "edit"] },
			],
			["boolean extensions and skills", { extensions: false, skills: false }],
			["ext: selectors alongside built-ins", { builtinToolNames: ["read", "grep"], extSelectors: ["ext:mcp/github"] }],
			["ext: selectors with zero built-ins", { builtinToolNames: [], extSelectors: ["ext:mcp/github"] }],
			["description containing a colon", { description: "Scout: find things" }],
			["persist_session: true and session_dir", { persistSession: true, sessionDir: "/tmp/sessions" }],
			["persist_session: false", { persistSession: false }],
			["allowed_subagents: all", { allowedSubagents: "all" }],
			["allowed_subagents list", { allowedSubagents: ["recon", "reviewer"] }],
		])("preserves %s", (_label, input) => {
			const loaded = roundTrip(input);
			for (const [k, v] of Object.entries(input)) expect(loaded[k as keyof AgentConfig]).toEqual(v);
		});

		it("leaves run_in_background unset when the config doesn't pin it", () => {
			expect(roundTrip({}).runInBackground).toBeUndefined();
		});

		it("preserves all scalar and list fields it writes", () => {
			const fields: Partial<AgentConfig> = {
				displayName: "RT",
				model: "anthropic/claude-haiku-4-5",
				thinking: "low",
				maxTurns: 7,
				allowedSubagents: ["recon"],
				excludeExtensions: ["ext-beta"],
				disallowedTools: ["write"],
				inheritContext: true,
				runInBackground: true,
				outputTranscript: false,
				isolated: true,
				memory: "project",
				isolation: "worktree",
			};
			expect(roundTrip(fields)).toMatchObject(fields);
		});
	});
});

describe("package-provided agents", () => {
	let env: ReturnType<typeof createTempEnv>;
	let pkgDir: string;

	beforeEach(() => {
		env = createTempEnv("pi-test-pkg-", { isolateHome: true });
		pkgDir = join(env.dir, "package", "agents");
	});
	afterEach(() => env.restore());

	const pkgDoc = (name: string, desc: string, body = "Body.") => `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;
	const writePkg = (name: string, content: string) => (writeFiles(pkgDir, { [`${name}.md`]: content }), join(pkgDir, `${name}.md`));
	const load = (strict = false) => loadCustomAgents(env.dir, strict, { packageDirs: [pkgDir] });

	it("registers an agent from a package directory and individually declared package file", () => {
		writePkg("researcher", pkgDoc("researcher", "From a package"));
		expect(load().get("researcher")).toMatchObject({
			description: "From a package",
			source: "package",
			sourcePath: join(pkgDir, "researcher.md"),
		});
		const solo = writePkg("solo", pkgDoc("solo", "One file"));
		expect(loadCustomAgents(env.dir, false, { packageDirs: [], packageFiles: [solo] }).get("solo")?.source).toBe("package");
	});

	it.each<[string, string, string, string]>([
		["global", ".pi/agent/agents/reviewer.md", "global", "global"],
		["project", ".pi/agents/reviewer.md", "project", "project"],
		["workspace", ".agents/agents/reviewer.md", "workspace", "project"],
	])("loses the name to a %s agent", (_tier, relPath, description, source) => {
		writePkg("reviewer", pkgDoc("reviewer", "package", "P"));
		env.writeFiles({ [relPath]: pkgDoc("reviewer", description, "X") });
		expect(load().get("reviewer")).toMatchObject({ description, source });
	});

	it("is disabled by a local stub and keeps unclaimed package agents", () => {
		writePkg("reviewer", pkgDoc("reviewer", "package", "P"));
		writePkg("pkg-only", pkgDoc("pkg-only", "package", "P"));
		env.writeAgent("reviewer", "---\nenabled: false\n---\n");
		env.writeAgent("other", pkgDoc("other", "project", "J"));
		const agents = load();
		expect(agents.get("reviewer")).toMatchObject({ enabled: false, source: "project" });
		expect(agents.get("pkg-only")?.source).toBe("package");
		expect(agents.get("other")?.source).toBe("project");
	});

	it("enforces the 1 MB ceiling for package files only, not local user files", () => {
		const big = "x".repeat(MAX_PACKAGE_RESOURCE_BYTES + 1);
		const warns = captureWarns(() => {
			writePkg("huge-pkg", pkgDoc("huge-pkg", "big", big));
			env.writeAgent("huge-local", pkgDoc("huge-local", "big", big));
			const agents = load();
			expect(agents.has("huge-pkg")).toBe(false);
			expect(agents.get("huge-local")?.source).toBe("project");
		});
		expect(warns.join("\n")).toContain("Skipping package agent");
	});

	it("loads later package directories over earlier ones on a name clash", () => {
		const second = join(env.dir, "package-two", "agents");
		writePkg("shared", pkgDoc("shared", "first", "A"));
		writeFiles(second, { "shared.md": pkgDoc("shared", "second", "B") });
		expect(loadCustomAgents(env.dir, false, { packageDirs: [pkgDir, second] }).get("shared")?.description).toBe("second");
	});

	it.each([false, true])("skips an unparseable package file without taking the load down (strict=%s)", (strict) => {
		captureWarns(() => {
			writePkg("broken", "---\nname: [unclosed\n---\nBody.");
			writePkg("fine", pkgDoc("fine", "ok"));
			expect(() => load(strict)).not.toThrow();
			const agents = load(strict);
			expect(agents.has("fine")).toBe(true);
			expect(agents.has("broken")).toBe(false);
		});
	});

	it("still lets strictAgentFiles abort over a local file", () => {
		captureWarns(() => {
			env.writeAgent("broken", "---\nname: [unclosed\n---\nBody.");
			expect(() => load(true)).toThrow(/broken\.md/);
		});
	});

	it("skips a package file a ! manifest entry excluded", () => {
		const path = writePkg("wip", pkgDoc("wip", "unfinished", "B"));
		writePkg("shipped", pkgDoc("shipped", "ready", "B"));
		const excluded = new Set([realpathSync(path)]);
		const agents = loadCustomAgents(env.dir, false, { packageDirs: [pkgDir], packageExcluded: (p) => excluded.has(realpathSync(p)) });
		expect(agents.has("shipped")).toBe(true);
		expect(agents.has("wip")).toBe(false);
	});
});
