import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAgentDefinition, parseAgentFrontmatter } from "../src/agent-definitions.js";
import { serializeAgentFile } from "../src/agent-file-toggle.js";
import {
	BUILTIN_TOOL_NAMES,
	getAgentConfig,
	getAvailableTypes,
	getConfig,
	getDefaultAgentNames,
	getMemoryToolNames,
	getReadOnlyMemoryToolNames,
	getToolNamesForType,
	getUserAgentNames,
	isDefaultsDisabled,
	isValidType,
	NO_FALLBACK,
	registerAgents,
	resolveEnabledTypeIn,
	resolveSpawnType,
	resolveSpawnTypeIn,
	resolveType,
	setDefaultsDisabled,
	setFallbackSubagent,
} from "../src/agent-types.js";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import { type AgentConfig, COUNCIL_AGENT_NAMES, DEFAULT_AGENT_NAMES } from "../src/types.js";
import { makeAgentConfig } from "./helpers/suite-a-fixtures.js";

const READ_ONLY_TOOLS = ["read", "bash", "grep", "find", "ls"];
const ALL_DEFAULTS = [...DEFAULT_AGENT_NAMES, ...COUNCIL_AGENT_NAMES];
const register = (...configs: Array<Partial<AgentConfig> & { name: string }>) =>
	registerAgents(new Map(configs.map((c) => [c.name, makeAgentConfig(c)])));

describe("agent type registry", () => {
	beforeEach(() => registerAgents(new Map()));

	describe("default agents", () => {
		it("recognizes all default and council types, rejects unknowns, and resolves case-insensitively", () => {
			expect(getAvailableTypes()).toEqual(["recon", "worker", "analyst"]);
			expect(DEFAULT_AGENT_NAMES).toEqual(getAvailableTypes());
			expect(getDefaultAgentNames()).toEqual(ALL_DEFAULTS);
			for (const name of [...ALL_DEFAULTS, "RECON", "Worker", "Analyst", "COUNCIL-MELCHIOR"]) expect(isValidType(name)).toBe(true);
			for (const unknown of ["nonexistent", "reviewer", ""]) expect(isValidType(unknown)).toBe(false);
			expect(getAgentConfig("recon")).toMatchObject({
				name: "recon",
				model: "magpie/codex/gpt-6-luna",
				thinking: "max",
				serviceTier: "fast",
			});
			expect([resolveType("recon"), resolveType("WORKER"), resolveType("ANALYST"), resolveType("nonexistent")]).toEqual([
				"recon",
				"worker",
				"analyst",
				undefined,
			]);
		});

		it("returns expected built-in configs for worker, recon, and analyst", () => {
			expect(getConfig("worker")).toMatchObject({
				displayName: "Worker",
				builtinToolNames: BUILTIN_TOOL_NAMES,
				extensions: true,
				skills: true,
			});
			const reconTools = getConfig("recon").builtinToolNames;
			expect(reconTools).toEqual(READ_ONLY_TOOLS);
			expect(reconTools).not.toContain("edit");
			expect(reconTools).not.toContain("write");

			const analyst = getAgentConfig("analyst");
			expect(analyst).toMatchObject({
				name: "analyst",
				displayName: "Analyst",
				builtinToolNames: READ_ONLY_TOOLS,
				extSelectors: ["ext:fff"],
				extensions: ["fff", "selfdrive"],
				skills: true,
				promptMode: "replace",
				requireToolUse: true,
				isDefault: true,
			});
			expect(analyst?.builtinToolNames).not.toContain("edit");
			expect(analyst?.builtinToolNames).not.toContain("write");
			for (const k of ["model", "thinking", "serviceTier", "allowedSubagents"] as const) expect(analyst?.[k]).toBeUndefined();
		});

		it("serializeAgentFile round-trips recon, worker, and analyst extension scoping and serviceTier", () => {
			const roundTrip = (name: string, cfg: AgentConfig) => {
				const serialized = serializeAgentFile(cfg);
				const { frontmatter, body } = parseAgentFrontmatter<Record<string, unknown>>(serialized);
				return {
					serialized,
					parsed: parseAgentDefinition(frontmatter, body, { filename: name, sourcePath: `/tmp/${name}.md`, source: "project" })!,
				};
			};
			for (const name of ["recon", "worker", "analyst"] as const) {
				const original = DEFAULT_AGENTS.get(name)!;
				const { parsed } = roundTrip(name, original);
				expect(parsed.extensions).toEqual(original.extensions);
				expect(parsed.extSelectors).toEqual(original.extSelectors);
				expect(parsed.excludeExtensions).toEqual(original.excludeExtensions);
				expect(parsed.serviceTier).toBe(original.serviceTier);
			}
			const fast = roundTrip("recon", { ...DEFAULT_AGENTS.get("recon")!, serviceTier: "fast" });
			expect(fast.serialized).toContain("service_tier: fast");
			expect(fast.parsed.serviceTier).toBe("fast");
		});

		it("loads hidden read-only council advisors from extensions/council/agents", () => {
			expect(getAgentConfig("expert")).toBeUndefined();
			const expectedCouncil = [
				["council-caspar", "Council (Caspar)", "magpie/gemini-4-carbon", "high"],
				["council-melchior", "Council (Melchior)", "magpie/gpt-6.2-astra", "xhigh"],
				["council-balthasar", "Council (Balthasar)", "magpie/claude-fable-5-2", "high"],
			] as const;
			for (const [name, displayName, model, thinking] of expectedCouncil) {
				expect(getAgentConfig(name)).toMatchObject({
					name,
					displayName,
					model,
					thinking,
					modelVisible: false,
					isolation: "off",
					builtinToolNames: READ_ONLY_TOOLS,
					extensions: true,
					skills: true,
					promptMode: "replace",
					isDefault: true,
				});
			}
			for (const name of COUNCIL_AGENT_NAMES) {
				const cfg = getAgentConfig(name);
				for (const k of ["serviceTier", "allowedSubagents", "source", "sourcePath"] as const) expect(cfg?.[k]).toBeUndefined();
				expect(getAvailableTypes()).not.toContain(name);
			}
			expect(resolveSpawnType("council-melchior")).toEqual({ ok: true, type: "worker", fellBackFrom: "council-melchior" });
			expect(resolveSpawnType("council-melchior", { includeHidden: true })).toEqual({ ok: true, type: "council-melchior" });
		});

		it("lets worker delegate to recon only, marks defaults isDefault, and leaves strategy fields unlocked", () => {
			expect(getAgentConfig("worker")?.allowedSubagents).toEqual(["recon"]);
			for (const name of ["recon", "analyst", ...COUNCIL_AGENT_NAMES]) expect(getAgentConfig(name)?.allowedSubagents).toBeUndefined();
			for (const name of ALL_DEFAULTS) {
				const cfg = getAgentConfig(name);
				expect(cfg?.isDefault).toBe(true);
				expect(cfg?.runInBackground, `${name}.runInBackground`).toBeUndefined();
				expect(cfg?.inheritContext, `${name}.inheritContext`).toBeUndefined();
				expect(cfg?.isolated, `${name}.isolated`).toBeUndefined();
			}
		});

		it("BUILTIN_TOOL_NAMES includes at least the 7 known built-ins with no duplicates", () => {
			for (const name of ["read", "bash", "edit", "write", "grep", "find", "ls"]) expect(BUILTIN_TOOL_NAMES).toContain(name);
			expect(BUILTIN_TOOL_NAMES.length).toBeGreaterThanOrEqual(7);
			expect(new Set(BUILTIN_TOOL_NAMES).size).toBe(BUILTIN_TOOL_NAMES.length);
		});
	});

	describe("disable defaults", () => {
		afterEach(() => {
			setDefaultsDisabled(false);
			registerAgents(new Map());
		});

		it("toggles defaults off and back on, and preserves hardcoded worker fallback", () => {
			expect(isDefaultsDisabled()).toBe(false);
			setDefaultsDisabled(true);
			registerAgents(new Map());
			expect(getAvailableTypes()).toEqual([]);
			for (const name of ALL_DEFAULTS) expect(isValidType(name)).toBe(false);
			expect(getConfig("worker")).toMatchObject({ displayName: "Worker", builtinToolNames: BUILTIN_TOOL_NAMES, promptMode: "replace" });

			setDefaultsDisabled(false);
			registerAgents(new Map());
			for (const name of ALL_DEFAULTS) expect(isValidType(name)).toBe(true);
		});

		it("keeps user agents (including custom expert) available when defaults are disabled", () => {
			setDefaultsDisabled(true);
			register({ name: "auditor" });
			expect(getAvailableTypes()).toEqual(["auditor"]);
			expect(isValidType("auditor")).toBe(true);
			expect(getDefaultAgentNames()).toEqual([]);

			const expert = makeAgentConfig({ name: "expert", model: "custom/model", thinking: "low" });
			registerAgents(new Map([["expert", expert]]));
			expect(getAvailableTypes()).toEqual(["expert"]);
			expect(getAgentConfig("expert")).toBe(expert);
			expect(getDefaultAgentNames()).toEqual([]);
		});
	});

	describe("user agents", () => {
		it("registers, lists, retrieves, and clears user agents while keeping defaults", () => {
			register({ name: "auditor", description: "Security auditor", builtinToolNames: ["read", "grep"], extensions: false, skills: true });
			expect(isValidType("auditor")).toBe(true);
			expect(getAgentConfig("auditor")?.description).toBe("Security auditor");
			expect(getAvailableTypes()).toEqual(expect.arrayContaining(["worker", "recon", "auditor"]));
			expect(getConfig("auditor")).toMatchObject({
				displayName: "auditor",
				description: "Security auditor",
				builtinToolNames: ["read", "grep"],
				extensions: false,
				skills: true,
			});

			register({ name: "auditor" }, { name: "recon" });
			const userNames = getUserAgentNames();
			expect(userNames).toEqual(["recon", "auditor"]);
			expect(userNames).not.toContain("worker");

			register({ name: "partial", extensions: ["web-search"], skills: ["planning"] });
			expect(getConfig("partial")).toMatchObject({ extensions: ["web-search"], skills: ["planning"] });

			register({ name: "auditor", builtinToolNames: ["read", "grep", "find"] }, { name: "ext-only", builtinToolNames: [] });
			expect(getToolNamesForType("auditor")).toEqual(["read", "grep", "find"]);
			expect(getToolNamesForType("ext-only")).toEqual([]);

			expect(getConfig("nonexistent")).toMatchObject({ displayName: "Worker", description: DEFAULT_AGENTS.get("worker")?.description });

			registerAgents(new Map());
			expect(isValidType("auditor")).toBe(false);
			expect(isValidType("worker")).toBe(true);
		});

		it.each(["recon", "worker", "analyst"])("user agent overrides default %s", (name) => {
			const override = makeAgentConfig({
				name,
				description: `Custom ${name}`,
				builtinToolNames: BUILTIN_TOOL_NAMES,
				model: "custom/model",
				thinking: "low",
			});
			registerAgents(new Map([[name, override]]));
			expect(getAgentConfig(name)).toBe(override);
			expect(getConfig(name)).toMatchObject({ description: `Custom ${name}`, builtinToolNames: BUILTIN_TOOL_NAMES });
		});

		it("a general-purpose override without allowed_subagents does not delegate", () => {
			register({ name: "general-purpose", description: "Custom general-purpose" });
			const config = getAgentConfig("general-purpose");
			expect(config?.description).toBe("Custom general-purpose");
			expect(config?.allowedSubagents).toBeUndefined();
			expect(config?.isDefault).not.toBe(true);
		});

		it.each(["recon", "worker", "analyst"])("disabled agent %s is excluded from available types", (name) => {
			register({ name, enabled: false });
			expect(isValidType(name)).toBe(false);
			expect(getAvailableTypes()).not.toContain(name);
			if (name === "worker") expect(getConfig("worker").displayName).toBe("Worker");
		});
	});

	describe("memory tool helpers", () => {
		it.each([
			[getMemoryToolNames, [], ["read", "write", "edit"]],
			[getMemoryToolNames, ["read", "edit"], ["write"]],
			[getMemoryToolNames, ["read", "write", "edit"], []],
			[getReadOnlyMemoryToolNames, [], ["read"]],
			[getReadOnlyMemoryToolNames, ["read"], []],
		] as const)("computes missing tools for %p with existing %j", (fn, existing, expected) => {
			const names = fn(new Set(existing));
			expect(names).toHaveLength(expected.length);
			for (const t of expected) expect(names).toContain(t);
		});
	});
});

describe("resolveSpawnType — fail-closed dispatch (#183)", () => {
	afterEach(() => {
		setFallbackSubagent(undefined);
		setDefaultsDisabled(false);
		registerAgents(new Map());
	});

	const roster = () =>
		new Map([
			["scout", makeAgentConfig({ name: "scout" })],
			["retired", makeAgentConfig({ name: "retired", enabled: false })],
			["router", makeAgentConfig({ name: "router" })],
		]);

	const expectRejected = (r: ReturnType<typeof resolveSpawnType>, needle: string) => {
		expect(r.ok).toBe(false);
		if (r.ok) throw new Error("expected rejection");
		expect(r.message).toContain(needle);
		return r.message;
	};

	it("resolves enabled types case-insensitively, refuses ambiguous casing, and honors fallbacks", () => {
		registerAgents(roster());
		expect(resolveSpawnType("SCOUT")).toEqual({ ok: true, type: "scout" });
		expect(resolveSpawnType("typoo")).toEqual({ ok: true, type: "worker", fellBackFrom: "typoo" });
		expect(resolveSpawnType("retired")).toEqual({ ok: true, type: "worker", fellBackFrom: "retired" });

		setFallbackSubagent("router");
		expect(resolveSpawnType("typoo")).toEqual({ ok: true, type: "router", fellBackFrom: "typoo" });

		const registry = roster();
		expect(resolveEnabledTypeIn(registry, "typoo")).toBeUndefined();
		expect(resolveEnabledTypeIn(registry, "retired")).toBeUndefined();
		expect(resolveEnabledTypeIn(registry, " SCOUT ")).toBe("scout");
		expect(resolveSpawnTypeIn(registry, "typoo")).toEqual({ ok: true, type: "router", fellBackFrom: "typoo" });

		setFallbackSubagent(undefined);
		register({ name: "Scout" }, { name: "scout" });
		expect(resolveSpawnType("scout")).toEqual({ ok: true, type: "scout" });
		expect(resolveSpawnType("SCOUT")).toEqual({ ok: true, type: "worker", fellBackFrom: "SCOUT" });
	});

	it("rejects unknown, disabled, missing, and unusable-fallback targets under fail-closed config", () => {
		registerAgents(roster());
		for (const empty of ["", "   ", undefined]) expect(resolveSpawnType(empty)).toMatchObject({ ok: true, type: "worker" });

		setFallbackSubagent(NO_FALLBACK);
		const unknownMsg = expectRejected(resolveSpawnType("typoo"), 'Unknown or disabled agent type: "typoo"');
		expect(unknownMsg).toContain("scout");
		expect(unknownMsg).not.toContain("retired");
		expect(resolveSpawnType("retired").ok).toBe(false);
		for (const empty of ["", "   ", undefined]) expectRejected(resolveSpawnType(empty), "No agent type given");

		setFallbackSubagent("retired");
		expectRejected(resolveSpawnType("typoo"), "fallbackSubagent");
	});
});

describe("local fleet runtime tool selection", () => {
	it("uses read-only search tools for recon/analyst/council advisors and scoped extensions for recon/analyst/worker", () => {
		registerAgents(new Map());
		setDefaultsDisabled(false);
		expect(getAvailableTypes()).toEqual(DEFAULT_AGENT_NAMES);
		for (const retired of ["Explore", "Plan", "general-purpose", "expert", "reviewer"]) expect(isValidType(retired)).toBe(false);
		for (const name of ["recon", "analyst", ...COUNCIL_AGENT_NAMES]) {
			expect(getToolNamesForType(name)).toEqual(READ_ONLY_TOOLS);
			expect(getConfig(name).excludeExtensions).toBeUndefined();
		}
		for (const name of ["recon", "analyst"]) {
			expect(getConfig(name).extensions).toEqual(["fff", "selfdrive"]);
			expect(getAgentConfig(name)?.extSelectors).toEqual(["ext:fff"]);
		}
		for (const name of COUNCIL_AGENT_NAMES) expect(getConfig(name).extensions).toBe(true);
		expect(getToolNamesForType("worker")).toEqual(BUILTIN_TOOL_NAMES);
		expect(getConfig("worker").extensions).toBe(true);
		expect(getConfig("worker").excludeExtensions).toEqual(
			"pi-fff statusline-footer orca-bridge pika-node-bridge session-name spokesman delegation molt language autoresearch herder council goal pika".split(
				" ",
			),
		);
	});
});
