import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAgentRegistry, getAgentConfig, getAgentConfigIn, registerAgents, setDefaultsDisabled } from "../src/agent-types.js";
import { DEFAULT_AGENTS } from "../src/default-agents.js";
import {
	applyModelOverridesToRegistry,
	clearAgentModelOverride,
	clearSessionModelOverrides,
	getActiveModelOverride,
	getPersistentModelOverrides,
	getSessionModelOverrides,
	SUBAGENT_MODELS_FILENAME,
	setAgentModelOverride,
} from "../src/model-overrides.js";
import { type AgentConfig, COUNCIL_AGENT_NAMES } from "../src/types.js";
import { createTempDirs, saveEnv } from "./helpers/suite-b-fixtures.js";

const makeCustomAgent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
	name: "auditor",
	description: "Custom auditor",
	builtinToolNames: ["read", "grep"],
	extensions: false,
	skills: false,
	systemPrompt: "Audit code.",
	promptMode: "replace",
	...overrides,
});

const modelOf = (model: string) => ({ mode: "model" as const, model });
const inherit = { mode: "inherit" as const };

describe("model-overrides", () => {
	const temps = createTempDirs("pi-subagent-models-");
	let tempAgentDir: string;
	let restoreEnv: () => void;
	const modelsFile = () => join(tempAgentDir, SUBAGENT_MODELS_FILENAME);

	beforeEach(() => {
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		tempAgentDir = temps.dir();
		process.env.PI_CODING_AGENT_DIR = tempAgentDir;
		clearSessionModelOverrides();
		setDefaultsDisabled(false);
		registerAgents(new Map());
	});

	afterEach(() => {
		clearSessionModelOverrides();
		setDefaultsDisabled(false);
		registerAgents(new Map());
		vi.restoreAllMocks();
		restoreEnv();
		temps.cleanup();
	});

	describe("persistent read/write/clear and on-disk format", () => {
		it("handles missing file, writes normalized JSON without temp files, and removes file when emptied", () => {
			expect(getPersistentModelOverrides()).toEqual({});
			expect(getActiveModelOverride("recon")).toBeUndefined();

			setAgentModelOverride("  Recon ", modelOf("  magpie/deepseek-v3.2  "));
			setAgentModelOverride("WORKER", inherit);
			setAgentModelOverride("nested-id", modelOf("magpie/codex/gpt-6-luna"));

			expect(existsSync(modelsFile())).toBe(true);
			expect(readdirSync(tempAgentDir)).toEqual([SUBAGENT_MODELS_FILENAME]);
			expect(JSON.parse(readFileSync(modelsFile(), "utf-8"))).toEqual({
				recon: "magpie/deepseek-v3.2",
				worker: "inherit",
				"nested-id": "magpie/codex/gpt-6-luna",
			});
			expect(getPersistentModelOverrides()).toEqual({
				recon: modelOf("magpie/deepseek-v3.2"),
				worker: inherit,
				"nested-id": modelOf("magpie/codex/gpt-6-luna"),
			});

			expect(clearAgentModelOverride("nested-id", "persistent")).toBe(true);
			expect(clearAgentModelOverride("recon", "persistent")).toBe(true);
			expect(existsSync(modelsFile())).toBe(true);
			expect(getPersistentModelOverrides()).toEqual({ worker: inherit });

			expect(clearAgentModelOverride("WORKER", "persistent")).toBe(true);
			expect(existsSync(modelsFile())).toBe(false);
			expect(getPersistentModelOverrides()).toEqual({});
			expect(clearAgentModelOverride("worker", "persistent")).toBe(false);
			expect(existsSync(modelsFile())).toBe(false);
		});

		it("resolves PI_CODING_AGENT_DIR dynamically, honors explicit agentDir, and validates inputs", () => {
			const secondDir = temps.dir("pi-subagent-models-alt-");
			setAgentModelOverride("recon", modelOf("anthropic/claude-sonnet-4-5"));
			process.env.PI_CODING_AGENT_DIR = secondDir;

			expect(getPersistentModelOverrides()).toEqual({});
			setAgentModelOverride("recon", inherit);
			expect(getPersistentModelOverrides()).toEqual({ recon: inherit });
			expect(getPersistentModelOverrides(tempAgentDir)).toEqual({ recon: modelOf("anthropic/claude-sonnet-4-5") });

			for (const badName of ["", "   "]) expect(() => setAgentModelOverride(badName, inherit)).toThrow(/empty/i);
			for (const badModel of ["", "   ", "gpt-5", "inherit", "/gpt-5", "openai/", "openai/   ", "  /gpt-5", "openai///"]) {
				expect(() => setAgentModelOverride("worker", modelOf(badModel))).toThrow(/provider\/model/i);
			}
		});
	});

	describe("session scope, precedence, and stat cache", () => {
		it("prioritizes session without touching disk and clears stale session when setting persistent", () => {
			setAgentModelOverride("recon", modelOf("magpie/deepseek-v3.2"), "persistent");
			setAgentModelOverride("recon", inherit, "session");
			expect(getSessionModelOverrides()).toEqual({ recon: inherit });
			expect(JSON.parse(readFileSync(modelsFile(), "utf-8"))).toEqual({ recon: "magpie/deepseek-v3.2" });
			expect(getActiveModelOverride("RECON")).toEqual({ scope: "session", value: inherit });

			expect(clearAgentModelOverride("recon", "session")).toBe(true);
			expect(getActiveModelOverride("recon")).toEqual({ scope: "persistent", value: modelOf("magpie/deepseek-v3.2") });

			setAgentModelOverride("recon", modelOf("magpie/claude-haiku-4-5"), "session");
			setAgentModelOverride("worker", modelOf("openai/gpt-5"), "session");
			expect(getAgentConfig("recon")?.model).toBe("magpie/claude-haiku-4-5");

			setAgentModelOverride("RECON", modelOf("magpie/deepseek-v3.2"), "persistent");
			expect(getSessionModelOverrides()).toEqual({ worker: modelOf("openai/gpt-5") });
			expect(getActiveModelOverride("recon")).toEqual({ scope: "persistent", value: modelOf("magpie/deepseek-v3.2") });
			expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
			expect(getAgentConfig("worker")?.model).toBe("openai/gpt-5");
		});

		it("caches by (path, mtimeMs, size) and picks up external edits and deletion immediately", () => {
			const parseSpy = vi.spyOn(JSON, "parse");
			const defaultRecon = DEFAULT_AGENTS.get("recon")?.model;

			expect(getAgentConfig("recon")?.model).toBe(defaultRecon);
			expect(getAgentConfig("recon")?.model).toBe(defaultRecon);
			expect(parseSpy).toHaveBeenCalledTimes(0);

			writeFileSync(modelsFile(), JSON.stringify({ recon: "magpie/deepseek-v3.2" }), "utf-8");
			expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
			expect(parseSpy).toHaveBeenCalledTimes(1);

			for (let i = 0; i < 5; i++) {
				expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
				expect(getActiveModelOverride("recon")).toEqual({ scope: "persistent", value: modelOf("magpie/deepseek-v3.2") });
			}
			const snapshot = getPersistentModelOverrides();
			snapshot.recon = inherit;
			expect(getAgentConfig("recon")?.model).toBe("magpie/deepseek-v3.2");
			expect(parseSpy).toHaveBeenCalledTimes(1);

			writeFileSync(modelsFile(), JSON.stringify({ recon: "anthropic/claude-sonnet-4-5" }), "utf-8");
			expect(getAgentConfig("recon")?.model).toBe("anthropic/claude-sonnet-4-5");
			expect(getAgentConfig("recon")?.model).toBe("anthropic/claude-sonnet-4-5");
			expect(parseSpy).toHaveBeenCalledTimes(2);

			// Same byte size + bumped mtime invalidates cache
			writeFileSync(modelsFile(), JSON.stringify({ recon: "anthropic/claude-haiku-4-51" }), "utf-8");
			const bumped = new Date(Date.now() + 2_000);
			utimesSync(modelsFile(), bumped, bumped);
			expect(getAgentConfig("recon")?.model).toBe("anthropic/claude-haiku-4-51");
			expect(parseSpy).toHaveBeenCalledTimes(3);

			setAgentModelOverride("recon", inherit, "persistent");
			expect(getAgentConfig("recon")?.model).toBeUndefined();
			expect(parseSpy).toHaveBeenCalledTimes(3);

			rmSync(modelsFile(), { force: true });
			expect(getAgentConfig("recon")?.model).toBe(defaultRecon);
			expect(getActiveModelOverride("recon")).toBeUndefined();
		});

		it("clears both scopes by default and clears only session via clearSessionModelOverrides", () => {
			setAgentModelOverride("worker", modelOf("openai/gpt-5"), "persistent");
			setAgentModelOverride("worker", inherit, "session");
			expect(clearAgentModelOverride("worker")).toBe(true);
			expect(getActiveModelOverride("worker")).toBeUndefined();
			expect(getSessionModelOverrides()).toEqual({});
			expect(getPersistentModelOverrides()).toEqual({});
			expect(existsSync(modelsFile())).toBe(false);

			setAgentModelOverride("recon", modelOf("magpie/deepseek-v3.2"), "persistent");
			setAgentModelOverride("recon", inherit, "session");
			setAgentModelOverride("worker", modelOf("openai/gpt-5"), "session");
			clearSessionModelOverrides();
			expect(getSessionModelOverrides()).toEqual({});
			expect(getActiveModelOverride("worker")).toBeUndefined();
			expect(getActiveModelOverride("recon")).toEqual({ scope: "persistent", value: modelOf("magpie/deepseek-v3.2") });
		});
	});

	describe("council advisor protection and malformed file resilience", () => {
		it.each(COUNCIL_AGENT_NAMES)("rejects overriding pinned council advisor %s", (advisor) => {
			const msg = `Council advisor "${advisor}" has a pinned model and cannot be overridden.`;
			expect(() => setAgentModelOverride(advisor, inherit, "persistent")).toThrow(msg);
			expect(() => setAgentModelOverride(advisor.toUpperCase(), modelOf("openai/gpt-5"), "session")).toThrow(msg);
		});

		it("ignores malformed/council entries on disk and recovers from broken JSON or arrays", () => {
			const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
			writeFileSync(
				modelsFile(),
				JSON.stringify({
					recon: "magpie/deepseek-v3.2",
					worker: "inherit",
					"council-caspar": "openai/gpt-5",
					"COUNCIL-MELCHIOR": "inherit",
					"council-balthasar": "anthropic/claude-haiku-4-5",
					badNoSlash: "gpt-5",
					badEmptyProvider: "/gpt-5",
					badEmptyModel: "openai/",
					badNumber: 42,
					badObject: inherit,
					"   ": "openai/gpt-5",
				}),
				"utf-8",
			);
			expect(getPersistentModelOverrides()).toEqual({ recon: modelOf("magpie/deepseek-v3.2"), worker: inherit });

			const registry = buildAgentRegistry(new Map());
			for (const advisor of COUNCIL_AGENT_NAMES) {
				const defaultModel = DEFAULT_AGENTS.get(advisor)?.model;
				expect(defaultModel).toBeDefined();
				expect(getActiveModelOverride(advisor)).toBeUndefined();
				expect(getAgentConfig(advisor)?.model).toBe(defaultModel);
				expect(registry.get(advisor)?.model).toBe(defaultModel);
			}

			warnSpy.mockClear();
			writeFileSync(modelsFile(), "{broken json", "utf-8");
			expect(getPersistentModelOverrides()).toEqual({});
			writeFileSync(modelsFile(), JSON.stringify(["not", "an", "object"]), "utf-8");
			expect(getPersistentModelOverrides()).toEqual({});
			expect(warnSpy).toHaveBeenCalledTimes(2);
		});
	});

	describe("agent-types registry integration and immutability", () => {
		it("applies and clears overrides across getAgentConfig and buildAgentRegistry without mutating originals", () => {
			const originalRecon = DEFAULT_AGENTS.get("recon")!;
			const originalReconModel = originalRecon.model;
			const originalWorker = DEFAULT_AGENTS.get("worker")!;
			const originalWorkerModel = originalWorker.model;

			const auditor = makeCustomAgent({ name: "auditor", model: "custom/base-model" });
			registerAgents(new Map([["auditor", auditor]]));
			expect(getAgentConfig("auditor")).toBe(auditor);
			expect(getAgentConfig("recon")?.model).toBe(originalReconModel);

			setAgentModelOverride("auditor", modelOf("magpie/persistent-model"), "persistent");
			setAgentModelOverride("recon", inherit, "persistent");
			setAgentModelOverride("worker", modelOf("magpie/worker-model"), "persistent");
			expect([getAgentConfig("auditor")?.model, getAgentConfig("recon")?.model, getAgentConfig("worker")?.model]).toEqual([
				"magpie/persistent-model",
				undefined,
				"magpie/worker-model",
			]);

			setAgentModelOverride("auditor", inherit, "session");
			setAgentModelOverride("recon", modelOf("magpie/session-recon"), "session");
			expect([getAgentConfig("auditor")?.model, getAgentConfig("recon")?.model]).toEqual([undefined, "magpie/session-recon"]);

			setAgentModelOverride("nonexistent-agent", modelOf("openai/gpt-5"), "session");
			const built = buildAgentRegistry(new Map([["auditor", auditor]]));
			expect([
				getAgentConfigIn(built, "auditor")?.model,
				getAgentConfigIn(built, "recon")?.model,
				getAgentConfigIn(built, "worker")?.model,
			]).toEqual([undefined, "magpie/session-recon", "magpie/worker-model"]);
			expect(built.has("nonexistent-agent")).toBe(false);

			const secondPass = applyModelOverridesToRegistry(built);
			expect(secondPass).toBe(built);
			expect([
				getAgentConfigIn(secondPass, "auditor")?.model,
				getAgentConfigIn(secondPass, "recon")?.model,
				getAgentConfigIn(secondPass, "worker")?.model,
			]).toEqual([undefined, "magpie/session-recon", "magpie/worker-model"]);

			clearSessionModelOverrides();
			expect([getAgentConfig("auditor")?.model, getAgentConfig("recon")?.model]).toEqual(["magpie/persistent-model", undefined]);

			for (const name of ["auditor", "recon", "worker"]) clearAgentModelOverride(name, "persistent");
			expect(getAgentConfig("auditor")).toBe(auditor);
			expect([getAgentConfig("auditor")?.model, getAgentConfig("recon")?.model, getAgentConfig("worker")?.model]).toEqual([
				"custom/base-model",
				originalReconModel,
				originalWorkerModel,
			]);
			expect([originalRecon.model, originalWorker.model, auditor.model]).toEqual([
				originalReconModel,
				originalWorkerModel,
				"custom/base-model",
			]);
		});
	});
});
