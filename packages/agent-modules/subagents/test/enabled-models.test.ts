import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ModelRegistryRef, readEnabledModels, resolveEnabledModels } from "../src/enabled-models.js";
import { createTempEnv, writeFiles } from "./helpers/suite-a-fixtures.js";

const MODELS = [
	{ id: "gemma-4-31b-it", name: "Gemma 4 31B", provider: "google" },
	{ id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
	{ id: "claude-opus-4-5", name: "Claude Opus 4.5", provider: "anthropic" },
	{ id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
	{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
];

const makeRegistry = (models = MODELS, available?: typeof MODELS): ModelRegistryRef => ({
	getAll: () => models,
	getAvailable: available ? () => available : undefined,
});

describe("readEnabledModels", () => {
	let env: ReturnType<typeof createTempEnv>;
	let agentDir: string;
	let originalEnv: string | undefined;

	beforeEach(() => {
		env = createTempEnv("pi-em-project-");
		agentDir = env.makeExtraDir("pi-em-global-");
		originalEnv = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (originalEnv == null) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalEnv;
		env.restore();
	});

	it.each([
		["both files missing", undefined, undefined, undefined],
		["field absent", JSON.stringify({ defaultProvider: "openai" }), undefined, undefined],
		[
			"global only",
			JSON.stringify({ enabledModels: ["anthropic/claude-sonnet-4-6", "google/gemma-4-31b-it"] }),
			undefined,
			["anthropic/claude-sonnet-4-6", "google/gemma-4-31b-it"],
		],
		["project only", undefined, JSON.stringify({ enabledModels: ["anthropic/claude-haiku-4-5"] }), ["anthropic/claude-haiku-4-5"]],
		[
			"project wholly overrides global",
			JSON.stringify({ enabledModels: ["anthropic/claude-sonnet-4-6", "anthropic/claude-opus-4-6"] }),
			JSON.stringify({ enabledModels: ["anthropic/claude-haiku-4-5"] }),
			["anthropic/claude-haiku-4-5"],
		],
		[
			"falls back to global when project lacks enabledModels",
			JSON.stringify({ enabledModels: ["anthropic/claude-sonnet-4-6"] }),
			JSON.stringify({ defaultProvider: "anthropic" }),
			["anthropic/claude-sonnet-4-6"],
		],
		["corrupt global JSON", "not json {{{", undefined, undefined],
		["non-array global enabledModels", JSON.stringify({ enabledModels: "anthropic/claude-sonnet-4-6" }), undefined, undefined],
		["non-array project enabledModels", undefined, JSON.stringify({ enabledModels: "anthropic/claude-haiku-4-5" }), undefined],
	] as const)("%s", (_label, globalRaw, projectRaw, expected) => {
		if (globalRaw !== undefined) writeFileSync(join(agentDir, "settings.json"), globalRaw);
		if (projectRaw !== undefined) writeFiles(env.dir, { ".pi/settings.json": projectRaw });
		expect(readEnabledModels(env.dir)).toEqual(expected);
	});
});

describe("resolveEnabledModels", () => {
	it.each([
		["empty array", [], undefined, undefined],
		["undefined patterns", undefined, undefined, undefined],
		["no matches", ["nonexistent/foo"], undefined, undefined],
		["bare modelId rejected", ["gemma-4-31b-it"], undefined, undefined],
		["bare substring rejected", ["Opus"], undefined, undefined],
		["empty available list", ["anthropic/claude-haiku-4-5"], [], undefined],
		[
			"skips empty strings",
			["", "anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"],
			undefined,
			["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"],
		],
		["skips whitespace-only", ["  ", "google/gemma-4-31b-it"], undefined, ["google/gemma-4-31b-it"]],
		["deduplicates duplicates", ["anthropic/claude-haiku-4-5", "anthropic/claude-haiku-4-5"], undefined, ["anthropic/claude-haiku-4-5"]],
		["exact match", ["google/gemma-4-31b-it"], undefined, ["google/gemma-4-31b-it"]],
		["anthropic opus exact match", ["anthropic/claude-opus-4-6"], undefined, ["anthropic/claude-opus-4-6"]],
		["case-insensitive match", ["GOOGLE/GEMMA-4-31B-IT"], undefined, ["google/gemma-4-31b-it"]],
		[
			"mixed exact patterns",
			["google/gemma-4-31b-it", "anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"],
			undefined,
			["google/gemma-4-31b-it", "anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"],
		],
		[
			"filters against getAvailable",
			["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6", "google/gemma-4-31b-it"],
			[MODELS[0], MODELS[3]],
			["anthropic/claude-haiku-4-5", "google/gemma-4-31b-it"],
		],
	] as const)("%s", (_label, patterns, available, expected) => {
		const res = resolveEnabledModels(patterns as string[] | undefined, makeRegistry(MODELS, available as typeof MODELS | undefined));
		if (expected === undefined) expect(res).toBeUndefined();
		else expect(res).toEqual(new Set(expected));
	});
});
