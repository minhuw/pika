/**
 * agent-types.ts — Unified agent type registry (defaults + user agents + model overrides).
 */

import { createCodingTools, createReadOnlyTools } from "@earendil-works/pi-coding-agent";
import { DEFAULT_AGENTS } from "./default-agents.js";
import { applyModelOverridesToRegistry, getActiveModelOverride, isCouncilAgentName } from "./model-overrides.js";
import type { AgentConfig } from "./types.js";

/** All known pi built-in tool names, derived from pi's tool factories. */
export const BUILTIN_TOOL_NAMES: string[] = [...new Set([...createCodingTools("."), ...createReadOnlyTools(".")].map((t) => t.name))];

const agents = new Map<string, AgentConfig>();
let disableDefaults = false;

export function isDefaultsDisabled(): boolean {
	return disableDefaults;
}
export function setDefaultsDisabled(b: boolean): void {
	disableDefaults = b;
}

export const NO_FALLBACK = "none";
let fallbackSubagent: string | undefined;

export function getFallbackSubagent(): string | undefined {
	return fallbackSubagent;
}
export function setFallbackSubagent(v: string | undefined): void {
	fallbackSubagent = v;
}

function buildBaseAgentRegistry(userAgents: Map<string, AgentConfig>): Map<string, AgentConfig> {
	const registry = new Map<string, AgentConfig>();
	if (!disableDefaults) {
		for (const [name, config] of DEFAULT_AGENTS) registry.set(name, config);
	}
	for (const [name, config] of userAgents) registry.set(name, config);
	return registry;
}

/** Build a pure registry map: defaults (unless disabled) + user agents + active model overrides. */
export function buildAgentRegistry(userAgents: Map<string, AgentConfig>): Map<string, AgentConfig> {
	return applyModelOverridesToRegistry(buildBaseAgentRegistry(userAgents));
}

/** Populate the process-wide base registry (un-overridden; overrides apply dynamically in `getAgentConfig`). */
export function registerAgents(userAgents: Map<string, AgentConfig>): void {
	agents.clear();
	for (const [name, config] of buildBaseAgentRegistry(userAgents)) agents.set(name, config);
}

function resolveKeyIn(registry: Map<string, AgentConfig>, name: string): string | undefined {
	if (registry.has(name)) return name;
	const lower = name.toLowerCase();
	for (const key of registry.keys()) {
		if (key.toLowerCase() === lower) return key;
	}
	return undefined;
}

export function resolveTypeIn(registry: Map<string, AgentConfig>, name: string): string | undefined {
	return resolveKeyIn(registry, name);
}

export function getAgentConfigIn(registry: Map<string, AgentConfig>, name: string): AgentConfig | undefined {
	const key = resolveKeyIn(registry, name);
	return key ? registry.get(key) : undefined;
}

export function isValidTypeIn(registry: Map<string, AgentConfig>, type: string): boolean {
	const key = resolveKeyIn(registry, type);
	return key !== undefined && registry.get(key)?.enabled !== false;
}

export function isModelVisible(config: AgentConfig | undefined): boolean {
	return config !== undefined && config.enabled !== false && config.modelVisible !== false;
}

export function getAvailableTypesIn(registry: Map<string, AgentConfig>): string[] {
	return [...registry.entries()].filter(([_, config]) => isModelVisible(config)).map(([name]) => name);
}

export function getEnabledTypesIn(registry: Map<string, AgentConfig>): string[] {
	return [...registry.entries()].filter(([_, config]) => config.enabled !== false).map(([name]) => name);
}

export interface TypeResolutionOptions {
	includeHidden?: boolean;
}

function viewFor(registry: Map<string, AgentConfig>, options?: TypeResolutionOptions): Map<string, AgentConfig> {
	return options?.includeHidden ? registry : new Map([...registry].filter(([_, config]) => config.modelVisible !== false));
}

function resolveUnambiguousKeyIn(registry: Map<string, AgentConfig>, name: string): string | undefined {
	if (registry.has(name)) return name;
	const lower = name.toLowerCase();
	const matches = [...registry.keys()].filter((key) => key.toLowerCase() === lower);
	return matches.length === 1 ? matches[0] : undefined;
}

/** Resolve a single unambiguous enabled agent type (no fallback). */
export function resolveEnabledTypeIn(
	registry: Map<string, AgentConfig>,
	requested: unknown,
	options?: TypeResolutionOptions,
): string | undefined {
	const raw = typeof requested === "string" ? requested.trim() : "";
	if (!raw) return undefined;
	const view = viewFor(registry, options);
	const key = resolveUnambiguousKeyIn(view, raw);
	return key !== undefined && view.get(key)?.enabled !== false ? key : undefined;
}

export type SpawnTypeResolution = { ok: true; type: string; fellBackFrom?: string } | { ok: false; message: string };

/** Resolve a caller-supplied agent type with `fallbackSubagent` policy applied. */
export function resolveSpawnTypeIn(
	registry: Map<string, AgentConfig>,
	requested: unknown,
	options?: TypeResolutionOptions,
): SpawnTypeResolution {
	const raw = typeof requested === "string" ? requested.trim() : "";
	const available = () => (options?.includeHidden ? getEnabledTypesIn(registry) : getAvailableTypesIn(registry)).join(", ") || "(none)";

	const key = resolveEnabledTypeIn(registry, raw, options);
	if (key !== undefined) return { ok: true, type: key };

	const reason = raw ? `Unknown or disabled agent type: "${raw}".` : "No agent type given.";
	const configured = typeof fallbackSubagent === "string" ? fallbackSubagent.trim() : undefined;

	if (configured !== undefined && configured.toLowerCase() === NO_FALLBACK) {
		return { ok: false, message: `${reason} Available: ${available()}.` };
	}
	if (configured !== undefined) {
		const fallbackKey = resolveEnabledTypeIn(registry, configured);
		return fallbackKey !== undefined
			? { ok: true, type: fallbackKey, fellBackFrom: raw }
			: {
					ok: false,
					message: `${reason} The configured fallbackSubagent "${configured}" is itself unknown or disabled. Available: ${available()}.`,
				};
	}

	const fallback = resolveEnabledTypeIn(registry, "worker");
	return fallback !== undefined
		? { ok: true, type: fallback, fellBackFrom: raw }
		: { ok: false, message: `${reason} Default fallback "worker" is unknown or disabled. Available: ${available()}.` };
}

export function resolveSpawnType(requested: unknown, options?: TypeResolutionOptions): SpawnTypeResolution {
	return resolveSpawnTypeIn(agents, requested, options);
}

export function resolveEnabledType(requested: unknown, options?: TypeResolutionOptions): string | undefined {
	return resolveEnabledTypeIn(agents, requested, options);
}

export function resolveType(name: string): string | undefined {
	return resolveKeyIn(agents, name);
}

export function getAgentConfig(name: string): AgentConfig | undefined {
	const key = resolveKeyIn(agents, name);
	if (!key) return undefined;
	const base = agents.get(key);
	if (!base || isCouncilAgentName(key)) return base;
	const override = getActiveModelOverride(key);
	if (!override) return base;
	return { ...base, model: override.value.mode === "inherit" ? undefined : override.value.model };
}

export function getAvailableTypes(): string[] {
	return getAvailableTypesIn(agents);
}
export function getEnabledTypes(): string[] {
	return getEnabledTypesIn(agents);
}
export function getAllTypes(): string[] {
	return [...agents.keys()];
}
export function getDefaultAgentNames(): string[] {
	return [...agents.entries()].filter(([_, config]) => config.isDefault === true).map(([name]) => name);
}
export function getUserAgentNames(): string[] {
	return [...agents.entries()].filter(([_, config]) => config.isDefault !== true).map(([name]) => name);
}
export function isValidType(type: string): boolean {
	return isValidTypeIn(agents, type);
}

const MEMORY_TOOL_NAMES = ["read", "write", "edit"];
const READONLY_MEMORY_TOOL_NAMES = ["read"];

export function getMemoryToolNames(existingToolNames: Set<string>): string[] {
	return MEMORY_TOOL_NAMES.filter((n) => !existingToolNames.has(n));
}
export function getReadOnlyMemoryToolNames(existingToolNames: Set<string>): string[] {
	return READONLY_MEMORY_TOOL_NAMES.filter((n) => !existingToolNames.has(n));
}

export function getToolNamesForType(type: string): string[] {
	const key = resolveKeyIn(agents, type);
	const raw = key ? agents.get(key) : undefined;
	const config = raw?.enabled !== false ? raw : undefined;
	return config?.builtinToolNames ?? [...BUILTIN_TOOL_NAMES];
}

export function getConfig(type: string): {
	displayName: string;
	color?: string;
	description: string;
	builtinToolNames: string[];
	extensions: true | string[] | false;
	excludeExtensions?: string[];
	skills: true | string[] | false;
	promptMode: "replace" | "append";
} {
	const key = resolveKeyIn(agents, type);
	let config = key ? agents.get(key) : undefined;
	if (!config || config.enabled === false) config = agents.get("worker");
	if (config && config.enabled !== false) {
		return {
			displayName: config.displayName ?? config.name,
			color: config.color,
			description: config.description,
			builtinToolNames: config.builtinToolNames ?? BUILTIN_TOOL_NAMES,
			extensions: config.extensions,
			excludeExtensions: config.excludeExtensions,
			skills: config.skills,
			promptMode: config.promptMode,
		};
	}
	return {
		displayName: "Worker",
		description: "Implementation agent for bounded coding tasks",
		builtinToolNames: BUILTIN_TOOL_NAMES,
		extensions: true,
		skills: true,
		promptMode: "replace",
	};
}
