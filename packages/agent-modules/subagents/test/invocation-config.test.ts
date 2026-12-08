import { describe, expect, it } from "vitest";
import { normalizeAgentToolParams, resolveAgentInvocationConfig, resolveJoinMode } from "../src/invocation-config.js";
import type { AgentConfig } from "../src/types.js";

const makeConfig = (o: Partial<AgentConfig> = {}): AgentConfig => ({
	name: "recon",
	description: "recon",
	builtinToolNames: ["read"],
	extensions: false,
	skills: false,
	systemPrompt: "Test agent",
	promptMode: "replace",
	inheritContext: false,
	runInBackground: false,
	isolated: false,
	...o,
});

describe("resolveAgentInvocationConfig", () => {
	it("prefers locked agent config fields over params, and uses params when config is undefined", () => {
		const cfg = makeConfig({
			model: "provider/config-model",
			thinking: "high",
			maxTurns: 42,
			inheritContext: false,
			runInBackground: false,
			isolated: false,
			isolation: "worktree",
		});
		const params = {
			model: "provider/param-model",
			thinking: "minimal" as const,
			max_turns: 1,
			inherit_context: true,
			run_in_background: true,
			isolated: true,
			isolation: "worktree" as const,
		};
		expect(resolveAgentInvocationConfig(cfg, params)).toMatchObject({
			modelInput: "provider/config-model",
			modelFromParams: false,
			thinking: "high",
			maxTurns: 42,
			inheritContext: false,
			runInBackground: false,
			isolated: false,
			isolation: "worktree",
		});
		expect(resolveAgentInvocationConfig(undefined, { ...params, max_turns: 3 })).toMatchObject({
			modelInput: "provider/param-model",
			modelFromParams: true,
			thinking: "minimal",
			maxTurns: 3,
			inheritContext: true,
			runInBackground: true,
			isolated: true,
			isolation: "worktree",
		});
	});

	it.each([
		[{ inherit_context: true, run_in_background: true, isolated: true }, true],
		[{}, false],
	])("resolves unset config booleans from params=%j -> %s", (params, expected) => {
		const r = resolveAgentInvocationConfig(
			makeConfig({ inheritContext: undefined, runInBackground: undefined, isolated: undefined }),
			params,
		);
		expect([r.inheritContext, r.runInBackground, r.isolated]).toEqual([expected, expected, expected]);
	});

	it.each([
		[undefined, "off", undefined, undefined],
		["off", "worktree", undefined, undefined],
		[undefined, "worktree", undefined, "worktree"],
		["worktree", "worktree", { worktreeAllowed: false }, undefined],
		["worktree", undefined, { worktreeAllowed: true }, "worktree"],
	] as const)("resolves isolation config=%s param=%s opts=%j -> %s", (cfgIso, paramIso, opts, expected) => {
		const r = resolveAgentInvocationConfig(makeConfig({ isolation: cfgIso }), paramIso ? { isolation: paramIso } : {}, opts);
		expect(r.isolation).toBe(expected);
	});
});

describe("resolveJoinMode", () => {
	it.each([
		["smart", true, "smart"],
		["async", true, "async"],
		["smart", false, undefined],
		["group", false, undefined],
	] as const)("resolveJoinMode(%s, %s) -> %s", (mode, bg, expected) => expect(resolveJoinMode(mode, bg)).toBe(expected));
});

describe("resolveAgentInvocationConfig — overridden params (#182)", () => {
	it.each([
		[
			{ model: "provider/config-model", thinking: "low" as const },
			{ model: "provider/param-model", thinking: "max" as const },
			{ thinking: "max", model: "provider/param-model" },
		],
		[{ model: "provider/same", thinking: "high" as const }, { model: "provider/same", thinking: "high" as const }, undefined],
		[{ model: "provider/config-model", thinking: "low" as const }, {}, undefined],
		[{}, { model: "provider/param-model", thinking: "max" as const }, undefined],
		[{ thinking: "low" as const }, { model: "provider/param-model", thinking: "max" as const }, { thinking: "max", model: undefined }],
	])("records overridden=%j for config=%j params=%j", (cfgOverrides, params, expected) => {
		expect(resolveAgentInvocationConfig(makeConfig(cfgOverrides), params).overridden).toEqual(expected);
	});

	it("treats blank optional strings and max_turns: 0 as omitted without recording overrides", () => {
		const cfg = makeConfig({ model: "provider/config-model", thinking: "high", serviceTier: "fast", maxTurns: 10, isolation: "worktree" });
		expect(
			resolveAgentInvocationConfig(cfg, { model: "  ", thinking: " ", service_tier: "", max_turns: 0, isolation: "   " }),
		).toMatchObject({
			modelInput: "provider/config-model",
			modelFromParams: false,
			thinking: "high",
			serviceTier: "fast",
			serviceTierFromParams: false,
			maxTurns: 10,
			isolation: "worktree",
			overridden: undefined,
		});
		expect(
			resolveAgentInvocationConfig(undefined, { model: "", thinking: "   ", service_tier: "  ", max_turns: 0, isolation: "" }),
		).toMatchObject({
			modelInput: undefined,
			modelFromParams: false,
			thinking: undefined,
			serviceTier: undefined,
			serviceTierFromParams: false,
			maxTurns: undefined,
			isolation: undefined,
			overridden: undefined,
		});
	});
});

describe("normalizeAgentToolParams", () => {
	const base = { prompt: "do work", description: "do work", subagent_type: "worker" };
	const emptyOpt = {
		name: undefined,
		resume: undefined,
		thinking: undefined,
		service_tier: undefined,
		schedule: undefined,
		isolation: undefined,
		max_turns: undefined,
		run_in_background: undefined,
		isolated: undefined,
		inherit_context: undefined,
	};

	it("collapses blanks/max_turns:0 and trims valid optional strings + positive max_turns", () => {
		expect(
			normalizeAgentToolParams({
				...base,
				name: "  ",
				resume: "",
				thinking: " ",
				service_tier: "  ",
				schedule: "\t\n",
				isolation: "",
				max_turns: 0,
			}),
		).toEqual({ ok: true, params: { ...base, ...emptyOpt } });

		expect(
			normalizeAgentToolParams({
				...base,
				name: " auth-audit ",
				resume: " agent-1 ",
				thinking: " HIGH ",
				service_tier: " Fast ",
				schedule: " 5m ",
				isolation: " worktree ",
				max_turns: 5,
			}),
		).toEqual({
			ok: true,
			params: {
				...base,
				...emptyOpt,
				name: "auth-audit",
				resume: "agent-1",
				thinking: "high",
				service_tier: "fast",
				schedule: "5m",
				isolation: "worktree",
				max_turns: 5,
			},
		});
	});

	it.each([
		["thinking", "invalid"],
		["service_tier", "turbo"],
		["isolation", "bogus"],
		["max_turns", -1],
	])("rejects invalid %s=%j", (field, value) => expect(normalizeAgentToolParams({ ...base, [field]: value }).ok).toBe(false));
});
