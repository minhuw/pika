import { describe, expect, it } from "vitest";
import { describeModel, type ModelRegistry, resolveModel } from "../src/model-resolver.js";
import { makeModelRegistry } from "./helpers/suite-b-fixtures.js";

const MODELS = [
	{ id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
	{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
	{ id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
	{ id: "gpt-4o", name: "GPT-4o", provider: "openai" },
	{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", provider: "google" },
];

const reg = (models = MODELS, available?: typeof MODELS): ModelRegistry =>
	makeModelRegistry(models, { getAvailable: available ? () => available : undefined });

describe("resolveModel", () => {
	it.each([
		["anthropic/claude-opus-4-6", 0],
		["openai/gpt-4o", 3],
		["anthropic/haiku", 2],
		["claude-opus-4-6", 0],
		["Claude-Opus-4-6", 0],
		["gpt-4o", 3],
		["haiku", 2],
		["sonnet", 1],
		["opus", 0],
		["gemini", 4],
		["HAIKU", 2],
		["gemini-2-5-pro", 4],
		["Opus 4.6", 0],
		["Haiku 4.5", 2],
		["anthropic opus", 0],
		["google pro", 4],
	])("resolves %j -> MODELS[%d]", (query, idx) => expect(resolveModel(query, reg())).toEqual(MODELS[idx]));

	it("handles gateway namespacing, separator/date normalization, and provider fallback", () => {
		const direct = { provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash" };
		const gateway = { provider: "magpie", id: "deepseek/deepseek-flash", name: "DeepSeek Flash" };
		expect(resolveModel("deepseek/deepseek-flash", reg([gateway, direct]))).toEqual(direct);
		expect(resolveModel("deepseek/deepseek-flash", reg([gateway]))).toEqual(gateway);

		const dash = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "anthropic" };
		const dot = { id: "claude-haiku-4.5", name: "Claude Haiku", provider: "anthropic" };
		const dated = { id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" };
		for (const [q, m] of [
			["claude-haiku-4.5", dash],
			["anthropic/claude-haiku-4.5", dash],
			["anthropic/claude-haiku-4-5-20251001", dash],
			["anthropic/claude-haiku-4-5-20251001", dot],
			["anthropic/claude-haiku-4-5-20251001", dated],
		] as const) {
			expect(resolveModel(q, reg([m]))).toEqual(m);
		}

		const openrouter = { id: "claude-haiku-4-5", name: "Claude Haiku", provider: "openrouter" };
		expect(resolveModel("anthropic/claude-haiku-4-5", reg([openrouter]))).toEqual(openrouter);
		expect(resolveModel("anthropic/claude-haiku-4-5", reg([openrouter, dash]))).toEqual(dash);
		expect(typeof resolveModel("anthropic/nonexistent-xyz", reg([openrouter]))).toBe("string");
	});

	it("handles no match, empty registry/query, getAvailable filtering, and ambiguous tighter matches", () => {
		const unknown = resolveModel("nonexistent-model", reg());
		expect(typeof unknown).toBe("string");
		expect(unknown).toContain('Model not found: "nonexistent-model"');
		expect(unknown).toContain("Available models:");

		const listed = resolveModel("xyz", reg());
		expect(listed).toContain("anthropic/claude-opus-4-6");
		expect(listed).toContain("openai/gpt-4o");
		expect(typeof resolveModel("", reg())).toBe("object");
		expect(resolveModel("haiku", reg([]))).toContain("Model not found");

		expect(resolveModel("sonnet", reg(MODELS, [MODELS[0], MODELS[2]]))).toContain("Model not found");
		expect(resolveModel("anthropic/claude-sonnet-4-6", reg(MODELS, [MODELS[0]]))).toContain("Model not found");
		expect(resolveModel("haiku", reg(MODELS, [MODELS[2]]))).toEqual(MODELS[2]);

		const similar = [
			{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
			{ id: "claude-sonnet-4-5-20241022", name: "Claude Sonnet 4.5", provider: "anthropic" },
			{ id: "claude-haiku-4-5-20251001", name: "Claude Haiku 4.5", provider: "anthropic" },
		];
		expect(resolveModel("sonnet", reg(similar))).toEqual(similar[0]);
		expect(resolveModel("sonnet 4.5", reg(similar))).toEqual(similar[1]);
		expect(resolveModel("4-6", reg(similar))).toEqual(similar[0]);
	});
});

describe("describeModel", () => {
	it.each([
		[
			{ provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
			{ modelName: "sonnet 4.6", modelId: "anthropic/claude-sonnet-4-6" },
		],
		[
			{ provider: "openai-codex", id: "gpt-5.6-sol" },
			{ modelName: "gpt-5.6-sol", modelId: "openai-codex/gpt-5.6-sol" },
		],
	])("formats %o", (model, expected) => expect(describeModel(model)).toEqual(expected));
});
