import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkModelScope, isScopeModelsEnabled, setScopeModelsEnabled } from "../src/model-scope.js";
import { createTempDirs, makeModelRegistry, saveEnv, writeFiles } from "./helpers/suite-b-fixtures.js";

const MODELS = [
	{ id: "claude-opus-4-6", name: "Claude Opus 4.6", provider: "anthropic" },
	{ id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
	{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", provider: "anthropic" },
];
const HAIKU = { provider: "anthropic", id: "claude-haiku-4-5" };
const OPUS = { provider: "anthropic", id: "claude-opus-4-6" };

describe("checkModelScope", () => {
	const temps = createTempDirs("pi-scope-");
	let projectDir: string;
	let restoreEnv: () => void;
	let prevEnabled: boolean;

	beforeEach(() => {
		projectDir = temps.dir("pi-scope-project-");
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = temps.dir("pi-scope-global-");
		prevEnabled = isScopeModelsEnabled();
	});

	afterEach(() => {
		setScopeModelsEnabled(prevEnabled);
		restoreEnv();
		temps.cleanup();
	});

	const setEnabledModels = (models: string[]) => writeFiles(projectDir, { ".pi/settings.json": JSON.stringify({ enabledModels: models }) });
	const check = (overrides: Partial<Parameters<typeof checkModelScope>[0]> = {}) =>
		checkModelScope({
			model: OPUS,
			cwd: projectDir,
			modelRegistry: makeModelRegistry(MODELS, { getAvailable: undefined }),
			callerSupplied: true,
			agentLabel: "scout",
			...overrides,
		});

	it.each([
		["feature off", false, ["anthropic/claude-haiku-4-5"], {}],
		["no resolved model", true, ["anthropic/claude-haiku-4-5"], { model: undefined }],
		["no enabledModels configured", true, undefined, {}],
		["unresolvable enabledModels", true, ["anthropic/*", "haiku"], {}],
		["in-scope model", true, ["anthropic/claude-opus-4-6"], {}],
	] as const)("returns ok for %s", (_label, enabled, models, overrides) => {
		setScopeModelsEnabled(enabled);
		if (models) setEnabledModels([...models]);
		expect(check(overrides).kind).toBe("ok");
	});

	it("errors on caller-supplied, warns on pinned/inherited, respects toggle, and matches case-insensitively", () => {
		setScopeModelsEnabled(true);
		setEnabledModels(["anthropic/claude-haiku-4-5", "anthropic/claude-sonnet-4-6"]);

		const err = check({ callerSupplied: true, modelInput: "anthropic/claude-opus-4-6" }) as { kind: string; message: string };
		expect(err.kind).toBe("error");
		expect(err.message).toContain('"anthropic/claude-opus-4-6"');
		expect(err.message).toContain("  anthropic/claude-haiku-4-5");
		expect(err.message).toContain("  anthropic/claude-sonnet-4-6");

		const pinned = check({ callerSupplied: false, modelInput: "anthropic/claude-opus-4-6" }) as { kind: string; message: string };
		expect(pinned).toEqual({ kind: "warn", message: 'Agent "scout" using out-of-scope model "anthropic/claude-opus-4-6"' });

		const inherited = check({ callerSupplied: false, modelInput: undefined }) as { kind: string; message: string };
		expect(inherited.kind).toBe("warn");
		expect(inherited.message).toContain("anthropic/claude-opus-4-6");
		expect(inherited.message).not.toContain("undefined");

		expect(check().kind).toBe("error");
		setScopeModelsEnabled(false);
		expect(check().kind).toBe("ok");

		setScopeModelsEnabled(true);
		setEnabledModels(["Anthropic/Claude-Opus-4-6"]);
		expect(check({ model: OPUS }).kind).toBe("ok");
		expect(check({ model: HAIKU }).kind).toBe("error");
	});
});
