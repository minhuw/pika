import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyAndEmitLoaded,
	applySettings,
	changedSettings,
	loadSettings,
	persistToastFor,
	type SettingsAppliers,
	saveAndEmitChanged,
	saveSettings,
	settingSources,
} from "../src/settings.js";
import { createTempDirs, saveEnv, writeSubagentsSettings } from "./helpers/suite-b-fixtures.js";

const APPLIER_KEYS = [
	"setMaxConcurrent",
	"setMaxConcurrentForeground",
	"setMaxConcurrentNested",
	"setDefaultMaxTurns",
	"setGraceTurns",
	"setDefaultJoinMode",
	"setBackgroundByDefault",
	"setSchedulingEnabled",
	"setScopeModels",
	"setStrictAgentFiles",
	"setDisableDefaultAgents",
	"setToolDescriptionMode",
	"setFleetView",
	"setAgentMentions",
	"setRememberAgents",
	"setWidgetMode",
	"setViewerMarkdown",
	"setOutputTranscript",
	"setWorktreeIsolation",
	"setMaxSubagentDepth",
	"setFallbackSubagent",
	"setReportUsage",
	"setShowCost",
	"setShowModel",
	"setPackageAgents",
	"setPackageWorkflows",
	"setWorkflowsEnabled",
] as const;

const makeAppliers = () => Object.fromEntries(APPLIER_KEYS.map((k) => [k, vi.fn()])) as unknown as SettingsAppliers;

describe("settings persistence", () => {
	const temps = createTempDirs("pi-settings-");
	let globalDir: string;
	let projectDir: string;
	let restoreEnv: () => void;

	const globalFile = () => join(globalDir, "subagents.json");
	const projectFile = () => join(projectDir, ".pi", "subagents.json");
	const writeGlobal = (obj: unknown) => writeSubagentsSettings(globalDir, obj, "global");
	const writeProject = (obj: unknown) => writeSubagentsSettings(projectDir, obj, "project");
	const readJson = (path: string) => JSON.parse(readFileSync(path, "utf-8"));
	const load = () => loadSettings(projectDir);

	function breakGlobalTarget(): void {
		const blocker = join(temps.dir("pi-settings-notdir-"), "file");
		writeFileSync(blocker, "");
		process.env.PI_CODING_AGENT_DIR = join(blocker, "agent");
	}

	beforeEach(() => {
		globalDir = temps.dir("pi-settings-global-");
		projectDir = temps.dir("pi-settings-project-");
		restoreEnv = saveEnv(["PI_CODING_AGENT_DIR"]);
		process.env.PI_CODING_AGENT_DIR = globalDir;
	});

	afterEach(() => {
		restoreEnv();
		temps.cleanup();
	});

	it("returns {} when files are missing or malformed", () => {
		expect(load()).toEqual({});
		writeGlobal("not json {{");
		writeProject("also not json");
		expect(load()).toEqual({});
	});

	it("loads global, project, and merges with project winning on conflicts", () => {
		writeGlobal({ maxConcurrent: 16, graceTurns: 10 });
		expect(load()).toEqual({ maxConcurrent: 16, graceTurns: 10 });

		writeGlobal({ maxConcurrent: 16, graceTurns: 10, defaultJoinMode: "async" });
		writeProject({ maxConcurrent: 4, defaultMaxTurns: 50 });
		expect(load()).toEqual({ maxConcurrent: 4, graceTurns: 10, defaultJoinMode: "async", defaultMaxTurns: 50 });
	});

	it("loads project-only, composes partial scopes, and strips unknown fields", () => {
		writeProject({ maxConcurrent: 8, defaultJoinMode: "group" });
		expect(load()).toEqual({ maxConcurrent: 8, defaultJoinMode: "group" });

		writeGlobal({ graceTurns: 10 });
		writeProject({ maxConcurrent: 2, futureField: "ignored" });
		const loaded = load();
		expect(loaded).toEqual({ graceTurns: 10, maxConcurrent: 2 });
		expect((loaded as Record<string, unknown>).futureField).toBeUndefined();
	});

	it("round-trips multi-field settings and defaultMaxTurns: 0", () => {
		const s = {
			maxConcurrent: 7,
			defaultMaxTurns: 30,
			graceTurns: 3,
			defaultJoinMode: "smart" as const,
			schedulingEnabled: false,
			toolDescriptionMode: "compact" as const,
		};
		saveSettings(s, projectDir);
		expect(load()).toEqual(s);
		saveSettings({ defaultMaxTurns: 0 }, projectDir);
		expect(load().defaultMaxTurns).toBe(0);
	});

	it.each([
		["schedulingEnabled", [false, true], ["yes", 1], true],
		["backgroundByDefault", [false, true], ["yes", 0], true],
		["fleetView", [false, true], ["on"], false],
		["rememberAgents", [false, true], ["on"], false],
		["outputTranscript", [false, true], ["no"], false],
		["worktreeIsolation", [false, true], ["off"], false],
		["showModel", [true, false], ["on"], false],
		["workflowsEnabled", [true, false], ["on"], false],
	] as const)("round-trips boolean %s and drops invalid values", (key, valid, invalid, checkUnset) => {
		for (const v of valid) {
			saveSettings({ [key]: v }, projectDir);
			expect(load()).toEqual({ [key]: v });
		}
		if (checkUnset) {
			saveSettings({ [key]: undefined }, projectDir);
			expect(load()).toEqual({});
		}
		for (const bad of invalid) {
			writeGlobal({ [key]: bad } as any);
			expect(load()).toEqual({});
			writeProject({ [key]: bad } as any);
			expect(load()).toEqual({});
		}
	});

	it.each([
		["agentMentions", ["model", "direct", "off"], "on"],
		["widgetMode", ["off", "background"], "sideways"],
		["viewerMarkdown", ["off", "all"], "markdown"],
	] as const)("round-trips enum %s and drops invalid value", (key, valid, invalid) => {
		for (const v of valid) {
			saveSettings({ [key]: v } as any, projectDir);
			expect(load()).toEqual({ [key]: v });
		}
		writeGlobal({ [key]: invalid } as any);
		expect(load()).toEqual({});
	});

	it("maps legacy boolean agentMentions and round-trips reportUsage + showCost", () => {
		writeProject({ agentMentions: true } as any);
		expect(load()).toEqual({ agentMentions: "model" });
		writeProject({ agentMentions: false } as any);
		expect(load()).toEqual({ agentMentions: "off" });

		writeProject({});
		saveSettings({ reportUsage: true, showCost: true }, projectDir);
		expect(load()).toEqual({ reportUsage: true, showCost: true });
		saveSettings({ reportUsage: false, showCost: false }, projectDir);
		expect(load()).toEqual({ reportUsage: false, showCost: false });
		writeProject({ reportUsage: "on", showCost: 1 } as any);
		expect(load()).toEqual({});
	});

	describe("packageAgents / packageWorkflows", () => {
		it("round-trips booleans, allowlists, and project override over global", () => {
			saveSettings({ packageAgents: false, packageWorkflows: false }, projectDir);
			expect(load()).toEqual({ packageAgents: false, packageWorkflows: false });
			saveSettings({ packageAgents: true, packageWorkflows: true }, projectDir);
			expect(load()).toEqual({ packageAgents: true, packageWorkflows: true });
			saveSettings({ packageAgents: ["my-subagents", "@acme/tools"] }, projectDir);
			expect(load()).toEqual({ packageAgents: ["my-subagents", "@acme/tools"], packageWorkflows: true });

			writeGlobal({ packageAgents: true });
			writeProject({ packageAgents: ["only-this"] });
			expect(load()).toEqual({ packageAgents: ["only-this"] });
		});

		it.each([
			[{ packageAgents: ["  spaced  ", 7, "", null, "kept"] }, { packageAgents: ["spaced", "kept"] }],
			[{ packageAgents: ["   ", ""] }, { packageAgents: [] }],
			[{ packageAgents: "my-pkg" }, { packageAgents: ["my-pkg"] }],
			[{ packageAgents: "   " }, { packageAgents: [] }],
			[{ packageWorkflows: { allow: [] } }, {}],
			[{ packageAgents: 7 }, {}],
		])("sanitizes %j -> %j", (raw, expected) => {
			writeProject(raw);
			expect(load()).toEqual(expected);
		});
	});

	describe("write targets, explicit scope, settingSources, and changed-key merging", () => {
		it("defaults to global without creating .pi, or merges into existing project file", () => {
			expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe("global");
			expect(readJson(globalFile())).toEqual({ maxConcurrent: 2 });
			expect(existsSync(join(projectDir, ".pi"))).toBe(false);
			expect(load()).toEqual({ maxConcurrent: 2 });

			writeGlobal({ maxConcurrent: 16 });
			writeProject({ graceTurns: 5 });
			expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe("project");
			expect(readJson(projectFile())).toEqual({ graceTurns: 5, maxConcurrent: 2 });
			expect(readJson(globalFile())).toEqual({ maxConcurrent: 16 });
		});

		it("honors explicit project/global scope and warns when project shadows global write", () => {
			expect(saveSettings({ maxConcurrent: 2 }, projectDir, "project")).toBe("project");
			expect(readJson(projectFile())).toEqual({ maxConcurrent: 2 });
			expect(existsSync(globalFile())).toBe(false);

			writeProject({ graceTurns: 5 });
			expect(saveSettings({ maxConcurrent: 2 }, projectDir, "global")).toBe("global");
			expect(readJson(globalFile())).toEqual({ maxConcurrent: 2 });
			expect(readJson(projectFile())).toEqual({ graceTurns: 5 });

			writeProject({ maxConcurrent: 3 });
			expect(saveAndEmitChanged({ maxConcurrent: 6 }, {}, "Max set to 6", vi.fn(), projectDir, "global").message).toBe(
				"Max set to 6 (saved to global settings; project settings override it)",
			);
			expect(saveAndEmitChanged({ graceTurns: 2 }, {}, "Grace set to 2", vi.fn(), projectDir, "global").message).toBe(
				"Grace set to 2 (saved to global settings)",
			);
		});

		it("settingSources tags winning file per key and omits dropped values", () => {
			writeGlobal({ maxConcurrent: 16, graceTurns: 10 });
			writeProject({ maxConcurrent: 4, defaultJoinMode: "group" });
			expect(settingSources(projectDir)).toEqual({ maxConcurrent: "project", defaultJoinMode: "project", graceTurns: "global" });

			writeGlobal({ graceTurns: 10 });
			writeProject({ graceTurns: 0, maxConcurrent: "four" });
			expect(settingSources(projectDir)).toEqual({ graceTurns: "global" });
		});

		it("merges only changed keys, deletes unset keys, preserves unknown keys, and guards malformed targets", () => {
			const defaults = { maxConcurrent: 10, graceTurns: 5, widgetMode: "all" as const };
			saveAndEmitChanged({ ...defaults, maxConcurrent: 4 }, defaults, "a", vi.fn(), projectDir);
			saveAndEmitChanged({ ...defaults, widgetMode: "off" }, defaults, "b", vi.fn(), projectDir);
			expect(readJson(globalFile())).toEqual({ maxConcurrent: 4, widgetMode: "off" });

			writeGlobal({});
			saveAndEmitChanged({ ...defaults, graceTurns: 2 }, defaults, "c", vi.fn(), projectDir);
			expect(readJson(globalFile())).toEqual({ graceTurns: 2 });

			writeGlobal({ fallbackSubagent: "Explore", someFutureKey: 1 });
			expect(saveSettings({ fallbackSubagent: undefined }, projectDir)).toBe("global");
			expect(readJson(globalFile())).toEqual({ someFutureKey: 1 });

			for (const content of ["not json {{", "[1]"]) {
				writeGlobal(content);
				expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBeUndefined();
				expect(readFileSync(globalFile(), "utf-8")).toBe(content);
			}

			expect(
				changedSettings(
					{ maxConcurrent: 10, fallbackSubagent: "Explore", packageAgents: ["a"] },
					{ maxConcurrent: 4, packageAgents: ["a"] },
				),
			).toEqual({
				maxConcurrent: 4,
				fallbackSubagent: undefined,
			});
			expect(Object.keys(changedSettings({ fallbackSubagent: "Explore" }, {}))).toEqual(["fallbackSubagent"]);
		});
	});

	describe("sanitizer", () => {
		it.each([
			["maxConcurrent", [1024], [0, -3, 3.5, "four", null, 1025, 1_000_000]],
			["maxConcurrentForeground", [0], [-1, 1025, 1.5, "four", null]],
			["maxConcurrentNested", [0, 5], [-1, 1025, 1.5, "four", null]],
			["defaultMaxTurns", [0, 10_000], [-1, 10_001, 1_000_000]],
			["graceTurns", [1_000], [0, 1_001, 1_000_000]],
			["maxSubagentDepth", [0], [-1, 1.5, 17]],
			["defaultJoinMode", ["async", "group", "smart"], ["invalid", 42, ""]],
			["scopeModels", [true, false], ["yes", 1, null]],
			["strictAgentFiles", [true, false], ["yes", 1]],
			["disableDefaultAgents", [true, false], ["yes", 1, null]],
			["toolDescriptionMode", ["full", "compact", "custom"], ["tiny", true, null]],
		] as const)("validates %s boundaries and types", (key, valid, invalid) => {
			for (const ok of valid) {
				writeProject({ [key]: ok });
				expect(load()).toEqual({ [key]: ok });
			}
			for (const bad of invalid) {
				writeProject({ [key]: bad });
				expect(load()).toEqual({});
			}
		});

		it("sanitizes fallbackSubagent, non-object roots, mixed siblings, and ceilings", () => {
			for (const spelling of ["none", "NONE", " none ", false]) {
				writeProject({ fallbackSubagent: spelling });
				expect(load().fallbackSubagent?.toLowerCase()).toBe("none");
			}
			writeProject({ fallbackSubagent: "off" });
			expect(load()).toEqual({ fallbackSubagent: "off" });
			writeProject({ fallbackSubagent: "  my-router  " });
			expect(load()).toEqual({ fallbackSubagent: "my-router" });
			for (const junk of [["none"], null, 42, true, {}, "   "]) {
				writeProject({ fallbackSubagent: junk });
				expect(load()).toEqual({});
			}
			for (const raw of ['["not", "an", "object"]', '"just a string"', "null"]) {
				writeProject(raw);
				expect(load()).toEqual({});
			}
			writeProject({ maxConcurrent: 0, graceTurns: 5 });
			expect(load()).toEqual({ graceTurns: 5 });
			writeProject({ maxConcurrent: 4, defaultMaxTurns: -5, graceTurns: 3, defaultJoinMode: "nope" });
			expect(load()).toEqual({ maxConcurrent: 4, graceTurns: 3 });
			writeProject({ maxConcurrent: 1024, defaultMaxTurns: 10_000, graceTurns: 1_000 });
			expect(load()).toEqual({ maxConcurrent: 1024, defaultMaxTurns: 10_000, graceTurns: 1_000 });
			writeProject({ maxConcurrent: 1_000_000, defaultMaxTurns: 1_000_000, graceTurns: 1_000_000 });
			expect(load()).toEqual({});
		});
	});

	describe("save result + corrupt-file warning", () => {
		it("returns scope on success, undefined when target fails, and warns only on malformed files", () => {
			expect(saveSettings({ maxConcurrent: 2 }, projectDir)).toBe("global");
			expect(readJson(globalFile())).toEqual({ maxConcurrent: 2 });

			const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
			try {
				expect(load()).toEqual({ maxConcurrent: 2 });
				expect(spy).not.toHaveBeenCalled();

				writeProject("not valid json {{{");
				expect(load()).toEqual({ maxConcurrent: 2 });
				expect(spy).toHaveBeenCalledTimes(1);
				expect(String(spy.mock.calls[0][0])).toMatch(/Ignoring malformed settings/);
			} finally {
				spy.mockRestore();
			}

			breakGlobalTarget();
			expect(saveSettings({ maxConcurrent: 1 }, projectDir, "global")).toBeUndefined();
		});
	});

	describe("applySettings", () => {
		let appliers: SettingsAppliers;
		beforeEach(() => {
			appliers = makeAppliers();
		});

		it.each([
			["maxConcurrentForeground", "setMaxConcurrentForeground", [3, 0]],
			["maxConcurrentNested", "setMaxConcurrentNested", [5, 0]],
			["packageAgents", "setPackageAgents", [["a"], false, []]],
			["packageWorkflows", "setPackageWorkflows", [false]],
			["reportUsage", "setReportUsage", [true, false]],
			["showCost", "setShowCost", [true, false]],
			["showModel", "setShowModel", [true, false]],
			["fallbackSubagent", "setFallbackSubagent", ["none"]],
			["strictAgentFiles", "setStrictAgentFiles", [true]],
			["widgetMode", "setWidgetMode", ["off"]],
			["viewerMarkdown", "setViewerMarkdown", ["all"]],
			["fleetView", "setFleetView", [true]],
			["agentMentions", "setAgentMentions", ["direct"]],
			["rememberAgents", "setRememberAgents", [false]],
			["scopeModels", "setScopeModels", [false]],
			["disableDefaultAgents", "setDisableDefaultAgents", [false]],
			["toolDescriptionMode", "setToolDescriptionMode", ["full"]],
			["outputTranscript", "setOutputTranscript", [false, true]],
			["worktreeIsolation", "setWorktreeIsolation", [false, true]],
			["defaultMaxTurns", "setDefaultMaxTurns", [0]],
			["backgroundByDefault", "setBackgroundByDefault", [false, true]],
			["schedulingEnabled", "setSchedulingEnabled", [true, false]],
		] as const)("applies %s values and skips when absent", (key, setter, values) => {
			for (const v of values) {
				applySettings({ [key]: v } as any, appliers);
				expect(appliers[setter]).toHaveBeenCalledWith(v);
			}
			vi.mocked(appliers[setter]).mockClear();
			applySettings({}, appliers);
			applySettings({ maxConcurrent: 4 }, appliers);
			expect(appliers[setter]).not.toHaveBeenCalled();
		});

		it("handles empty, partial, and full settings snapshots", () => {
			applySettings({}, appliers);
			for (const fn of Object.values(appliers)) expect(fn).not.toHaveBeenCalled();

			applySettings({ maxConcurrent: 4, graceTurns: 3, maxSubagentDepth: 1 }, appliers);
			expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(4);
			expect(appliers.setGraceTurns).toHaveBeenCalledWith(3);
			expect(appliers.setMaxSubagentDepth).toHaveBeenCalledWith(1);
			for (const k of ["setDefaultMaxTurns", "setDefaultJoinMode", "setSchedulingEnabled", "setScopeModels"] as const) {
				expect(appliers[k]).not.toHaveBeenCalled();
			}

			appliers = makeAppliers();
			applySettings(
				{
					maxConcurrent: 8,
					defaultMaxTurns: 50,
					graceTurns: 7,
					defaultJoinMode: "group",
					schedulingEnabled: false,
					scopeModels: true,
					disableDefaultAgents: true,
					toolDescriptionMode: "compact",
					fleetView: false,
					widgetMode: "off",
				},
				appliers,
			);
			const expected: Array<[keyof SettingsAppliers, unknown]> = [
				["setMaxConcurrent", 8],
				["setDefaultMaxTurns", 50],
				["setGraceTurns", 7],
				["setDefaultJoinMode", "group"],
				["setSchedulingEnabled", false],
				["setScopeModels", true],
				["setDisableDefaultAgents", true],
				["setToolDescriptionMode", "compact"],
				["setFleetView", false],
				["setWidgetMode", "off"],
			];
			for (const [k, v] of expected) expect(appliers[k]).toHaveBeenCalledWith(v);
			expect(appliers.setStrictAgentFiles).not.toHaveBeenCalled();
		});
	});

	describe("persistToastFor, applyAndEmitLoaded, saveAndEmitChanged", () => {
		it.each([
			["global", { message: "Max concurrency set to 7 (saved to global settings)", level: "info" }],
			["project", { message: "Max concurrency set to 7 (saved to project settings)", level: "info" }],
			[undefined, { message: "Max concurrency set to 7 (session only; failed to persist)", level: "warning" }],
		] as const)("persistToastFor scope=%s", (scope, expected) => {
			expect(persistToastFor("Max concurrency set to 7", scope)).toEqual(expected);
		});

		it("applyAndEmitLoaded handles merged files and missing files", () => {
			const emptyAppliers = makeAppliers();
			const emptyEmit = vi.fn();
			expect(applyAndEmitLoaded(emptyAppliers, emptyEmit, projectDir)).toEqual({});
			expect(emptyEmit).toHaveBeenCalledWith("subagents:settings_loaded", { settings: {} });
			for (const fn of Object.values(emptyAppliers)) expect(fn).not.toHaveBeenCalled();

			const appliers = makeAppliers();
			const emit = vi.fn();
			writeGlobal({ maxConcurrent: 16 });
			writeProject({ graceTurns: 7 });
			expect(applyAndEmitLoaded(appliers, emit, projectDir)).toEqual({ maxConcurrent: 16, graceTurns: 7 });
			expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(16);
			expect(appliers.setGraceTurns).toHaveBeenCalledWith(7);
			expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();
			expect(appliers.setDefaultJoinMode).not.toHaveBeenCalled();
			expect(emit).toHaveBeenCalledTimes(1);
			expect(emit).toHaveBeenCalledWith("subagents:settings_loaded", { settings: { maxConcurrent: 16, graceTurns: 7 } });
		});

		it("saveAndEmitChanged reports global, project, and failure toasts + events", () => {
			const emit = vi.fn();
			const snapshot = { maxConcurrent: 5, graceTurns: 2 };
			expect(saveAndEmitChanged(snapshot, {}, "Max concurrency set to 5", emit, projectDir)).toEqual({
				message: "Max concurrency set to 5 (saved to global settings)",
				level: "info",
				persisted: true,
			});
			expect(emit).toHaveBeenCalledTimes(1);
			expect(emit).toHaveBeenCalledWith("subagents:settings_changed", { settings: snapshot, persisted: true });
			expect(readJson(globalFile())).toEqual(snapshot);
			expect(existsSync(projectFile())).toBe(false);

			writeProject({});
			expect(saveAndEmitChanged({ maxConcurrent: 5 }, {}, "Max concurrency set to 5", vi.fn(), projectDir)).toEqual({
				message: "Max concurrency set to 5 (saved to project settings)",
				level: "info",
				persisted: true,
			});
			expect(readJson(projectFile())).toEqual({ maxConcurrent: 5 });

			const project2 = temps.dir("pi-settings-fail-");
			breakGlobalTarget();
			const failEmit = vi.fn();
			expect(saveAndEmitChanged({ maxConcurrent: 5 }, {}, "Max concurrency set to 5", failEmit, project2)).toEqual({
				message: "Max concurrency set to 5 (session only; failed to persist)",
				level: "warning",
				persisted: false,
			});
			expect(failEmit).toHaveBeenCalledWith("subagents:settings_changed", { settings: { maxConcurrent: 5 }, persisted: false });
		});
	});
});
