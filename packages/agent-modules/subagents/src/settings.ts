/** Persistence for global (`<agentDir>/subagents.json`) and project (`<cwd>/.pi/subagents.json`) operational settings. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { NO_FALLBACK } from "./agent-types.js";
import { errorMessage } from "./internal-helpers.js";
import type { AgentMentionMode, JoinMode, ViewerMarkdownMode, WidgetMode } from "./types.js";

export interface SubagentsSettings {
	maxConcurrent?: number;
	maxConcurrentForeground?: number;
	maxConcurrentNested?: number;
	defaultMaxTurns?: number;
	graceTurns?: number;
	defaultJoinMode?: JoinMode;
	backgroundByDefault?: boolean;
	schedulingEnabled?: boolean;
	scopeModels?: boolean;
	strictAgentFiles?: boolean;
	disableDefaultAgents?: boolean;
	toolDescriptionMode?: ToolDescriptionMode;
	fleetView?: boolean;
	agentMentions?: AgentMentionMode;
	rememberAgents?: boolean;
	widgetMode?: WidgetMode;
	outputTranscript?: boolean;
	worktreeIsolation?: boolean;
	workflowsEnabled?: boolean;
	maxSubagentDepth?: number;
	fallbackSubagent?: string;
	reportUsage?: boolean;
	showCost?: boolean;
	showModel?: boolean;
	viewerMarkdown?: ViewerMarkdownMode;
	packageAgents?: boolean | string[];
	packageWorkflows?: boolean | string[];
}

export type ToolDescriptionMode = "full" | "compact" | "custom";

export interface SettingsAppliers {
	setMaxConcurrent: (n: number) => void;
	setMaxConcurrentForeground: (n: number) => void;
	setMaxConcurrentNested: (n: number) => void;
	setDefaultMaxTurns: (n: number) => void;
	setGraceTurns: (n: number) => void;
	setDefaultJoinMode: (mode: JoinMode) => void;
	setBackgroundByDefault: (b: boolean) => void;
	setSchedulingEnabled: (b: boolean) => void;
	setScopeModels: (enabled: boolean) => void;
	setStrictAgentFiles: (b: boolean) => void;
	setDisableDefaultAgents: (b: boolean) => void;
	setToolDescriptionMode: (mode: ToolDescriptionMode) => void;
	setFleetView: (b: boolean) => void;
	setAgentMentions: (mode: AgentMentionMode) => void;
	setRememberAgents: (b: boolean) => void;
	setWidgetMode: (mode: WidgetMode) => void;
	setOutputTranscript: (b: boolean) => void;
	setWorktreeIsolation: (b: boolean) => void;
	setWorkflowsEnabled: (b: boolean) => void;
	setMaxSubagentDepth: (n: number) => void;
	setFallbackSubagent: (v: string | undefined) => void;
	setReportUsage: (b: boolean) => void;
	setShowCost: (b: boolean) => void;
	setShowModel: (b: boolean) => void;
	setViewerMarkdown: (mode: ViewerMarkdownMode) => void;
	setPackageAgents: (gate: boolean | string[]) => void;
	setPackageWorkflows: (gate: boolean | string[]) => void;
}

export type SettingsEmit = (event: string, payload: unknown) => void;

export type NumericSettingKey =
	| "maxConcurrent"
	| "maxConcurrentForeground"
	| "maxConcurrentNested"
	| "defaultMaxTurns"
	| "graceTurns"
	| "maxSubagentDepth";

export interface NumericBounds {
	min: number;
	max: number;
}

export const NUMERIC_SETTING_BOUNDS: Readonly<Record<NumericSettingKey, NumericBounds>> = {
	maxConcurrent: { min: 1, max: 1024 },
	maxConcurrentForeground: { min: 0, max: 1024 },
	maxConcurrentNested: { min: 0, max: 1024 },
	defaultMaxTurns: { min: 0, max: 10_000 },
	graceTurns: { min: 1, max: 1_000 },
	maxSubagentDepth: { min: 0, max: 16 },
};

export const isNumericSettingKey = (id: string): id is NumericSettingKey => Object.hasOwn(NUMERIC_SETTING_BOUNDS, id);

export const SETTING_DEFAULTS: { readonly [K in keyof Required<SubagentsSettings>]: SubagentsSettings[K] } = {
	maxConcurrent: 10,
	maxConcurrentForeground: 0,
	maxConcurrentNested: 10,
	defaultMaxTurns: 0,
	graceTurns: 5,
	defaultJoinMode: "smart",
	backgroundByDefault: false,
	schedulingEnabled: true,
	scopeModels: false,
	strictAgentFiles: false,
	disableDefaultAgents: false,
	toolDescriptionMode: "full",
	fleetView: false,
	agentMentions: "model",
	rememberAgents: true,
	widgetMode: "all",
	outputTranscript: true,
	worktreeIsolation: true,
	workflowsEnabled: undefined,
	maxSubagentDepth: 2,
	fallbackSubagent: undefined,
	reportUsage: false,
	showCost: false,
	showModel: true,
	viewerMarkdown: "assistant",
	packageAgents: false,
	packageWorkflows: false,
};

const BOOLEAN_KEYS = [
	"backgroundByDefault",
	"schedulingEnabled",
	"scopeModels",
	"strictAgentFiles",
	"disableDefaultAgents",
	"fleetView",
	"rememberAgents",
	"outputTranscript",
	"worktreeIsolation",
	"reportUsage",
	"showCost",
	"showModel",
	"workflowsEnabled",
] as const;

const ENUM_VALIDATORS: Record<string, ReadonlySet<string>> = {
	defaultJoinMode: new Set<JoinMode>(["async", "group", "smart"]),
	toolDescriptionMode: new Set<ToolDescriptionMode>(["full", "compact", "custom"]),
	widgetMode: new Set<WidgetMode>(["all", "background", "off"]),
	viewerMarkdown: new Set<ViewerMarkdownMode>(["off", "assistant", "all"]),
};
const VALID_AGENT_MENTION_MODES: ReadonlySet<string> = new Set<AgentMentionMode>(["model", "direct", "off"]);

function sanitizePackageGate(val: unknown): boolean | string[] | undefined {
	if (typeof val === "boolean") return val;
	if (typeof val === "string") return val.trim() ? [val.trim()] : [];
	if (!Array.isArray(val)) return undefined;
	return val
		.filter((e): e is string => typeof e === "string")
		.map((e) => e.trim())
		.filter(Boolean);
}

function sanitize(raw: unknown): SubagentsSettings {
	if (!raw || typeof raw !== "object") return {};
	const r = raw as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const [key, { min, max }] of Object.entries(NUMERIC_SETTING_BOUNDS)) {
		const v = r[key];
		if (Number.isInteger(v) && (v as number) >= min && (v as number) <= max) out[key] = v;
	}
	for (const key of BOOLEAN_KEYS) {
		if (typeof r[key] === "boolean") out[key] = r[key];
	}
	for (const [key, valid] of Object.entries(ENUM_VALIDATORS)) {
		if (typeof r[key] === "string" && valid.has(r[key])) out[key] = r[key];
	}
	if (typeof r.agentMentions === "boolean") {
		out.agentMentions = r.agentMentions ? "model" : "off";
	} else if (typeof r.agentMentions === "string" && VALID_AGENT_MENTION_MODES.has(r.agentMentions)) {
		out.agentMentions = r.agentMentions;
	}
	for (const key of ["packageAgents", "packageWorkflows"] as const) {
		const gate = sanitizePackageGate(r[key]);
		if (gate !== undefined) out[key] = gate;
	}
	if (r.fallbackSubagent === false) {
		out.fallbackSubagent = NO_FALLBACK;
	} else if (typeof r.fallbackSubagent === "string" && r.fallbackSubagent.trim()) {
		out.fallbackSubagent = r.fallbackSubagent.trim();
	}
	return out as SubagentsSettings;
}

const globalPath = () => join(getAgentDir(), "subagents.json");
const projectPath = (cwd: string) => join(cwd, ".pi", "subagents.json");

function readSettingsFile(path: string): SubagentsSettings {
	if (!existsSync(path)) return {};
	try {
		return sanitize(JSON.parse(readFileSync(path, "utf-8")));
	} catch (err) {
		console.warn(`[pi-subagents] Ignoring malformed settings at ${path}: ${errorMessage(err)}`);
		return {};
	}
}

export type SettingsScope = "global" | "project";

export function defaultSettingsScope(cwd?: string): SettingsScope {
	return existsSync(projectPath(cwd ?? ".")) ? "project" : "global";
}

export function settingsFilePath(scope: SettingsScope, cwd?: string): string {
	return scope === "project" ? projectPath(cwd ?? ".") : globalPath();
}

export function loadSettings(cwd?: string): SubagentsSettings {
	return { ...readSettingsFile(globalPath()), ...readSettingsFile(projectPath(cwd ?? ".")) };
}

export function settingSources(cwd?: string): Partial<Record<keyof SubagentsSettings, SettingsScope>> {
	const sources: Partial<Record<keyof SubagentsSettings, SettingsScope>> = {};
	for (const key of Object.keys(readSettingsFile(globalPath()))) sources[key as keyof SubagentsSettings] = "global";
	for (const key of Object.keys(readSettingsFile(projectPath(cwd ?? ".")))) sources[key as keyof SubagentsSettings] = "project";
	return sources;
}

export function changedSettings(previous: SubagentsSettings, next: SubagentsSettings): SubagentsSettings {
	const changes: Record<string, unknown> = {};
	for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
		const before = (previous as Record<string, unknown>)[key];
		const after = (next as Record<string, unknown>)[key];
		if (JSON.stringify(before) !== JSON.stringify(after)) changes[key] = after;
	}
	return changes as SubagentsSettings;
}

/** Merge changed settings into `scope` file, preserving untouched keys and dropping `undefined` removals. */
export function saveSettings(
	changes: SubagentsSettings,
	cwd?: string,
	scope: SettingsScope = defaultSettingsScope(cwd),
	applied: SubagentsSettings = {},
): SettingsScope | undefined {
	const path = settingsFilePath(scope, cwd);
	try {
		const current: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
		if (typeof current !== "object" || current === null || Array.isArray(current)) return undefined;
		const stored = current as Record<string, unknown>;
		const stale = Object.entries(applied).filter(([key, value]) => key in stored && JSON.stringify(stored[key]) !== JSON.stringify(value));
		const writes = { ...Object.fromEntries(stale), ...changes };
		if (Object.keys(writes).length === 0) return scope;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify({ ...stored, ...writes }, null, 2), "utf-8");
		return scope;
	} catch {
		return undefined;
	}
}

const APPLIER_MAP: readonly [keyof SubagentsSettings, keyof SettingsAppliers, "number" | "boolean" | "string" | "truthy" | "defined"][] = [
	["maxConcurrent", "setMaxConcurrent", "number"],
	["maxConcurrentForeground", "setMaxConcurrentForeground", "number"],
	["maxConcurrentNested", "setMaxConcurrentNested", "number"],
	["defaultMaxTurns", "setDefaultMaxTurns", "number"],
	["graceTurns", "setGraceTurns", "number"],
	["maxSubagentDepth", "setMaxSubagentDepth", "number"],
	["fallbackSubagent", "setFallbackSubagent", "string"],
	["defaultJoinMode", "setDefaultJoinMode", "truthy"],
	["backgroundByDefault", "setBackgroundByDefault", "boolean"],
	["schedulingEnabled", "setSchedulingEnabled", "boolean"],
	["scopeModels", "setScopeModels", "boolean"],
	["strictAgentFiles", "setStrictAgentFiles", "boolean"],
	["disableDefaultAgents", "setDisableDefaultAgents", "boolean"],
	["toolDescriptionMode", "setToolDescriptionMode", "truthy"],
	["fleetView", "setFleetView", "boolean"],
	["agentMentions", "setAgentMentions", "truthy"],
	["rememberAgents", "setRememberAgents", "boolean"],
	["widgetMode", "setWidgetMode", "truthy"],
	["outputTranscript", "setOutputTranscript", "boolean"],
	["worktreeIsolation", "setWorktreeIsolation", "boolean"],
	["reportUsage", "setReportUsage", "boolean"],
	["showCost", "setShowCost", "boolean"],
	["showModel", "setShowModel", "boolean"],
	["viewerMarkdown", "setViewerMarkdown", "truthy"],
	["workflowsEnabled", "setWorkflowsEnabled", "boolean"],
	["packageAgents", "setPackageAgents", "defined"],
	["packageWorkflows", "setPackageWorkflows", "defined"],
];

export function applySettings(s: SubagentsSettings, appliers: SettingsAppliers): void {
	for (const [key, setter, check] of APPLIER_MAP) {
		const v = s[key];
		const ok = check === "defined" ? v !== undefined : check === "truthy" ? Boolean(v) : typeof v === check;
		if (ok) (appliers[setter] as (val: unknown) => void)(v);
	}
}

export function persistToastFor(
	successMsg: string,
	scope: SettingsScope | undefined,
	shadowed = false,
): { message: string; level: "info" | "warning" } {
	if (!scope) return { message: `${successMsg} (session only; failed to persist)`, level: "warning" };
	const note = shadowed ? "; project settings override it" : "";
	return { message: `${successMsg} (saved to ${scope} settings${note})`, level: "info" };
}

export function applyAndEmitLoaded(appliers: SettingsAppliers, emit: SettingsEmit, cwd?: string): SubagentsSettings {
	const settings = loadSettings(cwd);
	applySettings(settings, appliers);
	emit("subagents:settings_loaded", { settings });
	return settings;
}

export function saveAndEmitChanged(
	snapshot: SubagentsSettings,
	previous: SubagentsSettings,
	successMsg: string,
	emit: SettingsEmit,
	cwd?: string,
	target?: SettingsScope,
	applied: SubagentsSettings = {},
): { message: string; level: "info" | "warning"; persisted: boolean } {
	const resolvedCwd = cwd ?? ".";
	const changes = changedSettings(previous, snapshot);
	const scope = saveSettings(changes, resolvedCwd, target, applied);
	const persisted = scope !== undefined;
	emit("subagents:settings_changed", { settings: snapshot, persisted });
	const project = scope === "global" ? readSettingsFile(projectPath(resolvedCwd)) : {};
	const shadowed = Object.keys(changes).some((key) => key in project);
	return { ...persistToastFor(successMsg, scope, shadowed), persisted };
}
