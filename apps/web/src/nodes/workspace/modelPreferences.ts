import { readLocal, writeLocal } from "../../lib/storage";
import type { AgentModelCost, AgentThinkingLevel } from "../contract";
import { isServiceTier, type ServiceTier } from "./hud/types";

export const MODEL_PREFS_STORAGE_KEY = "pika.workspace.modelPrefs.v1";
export const MAX_FAVORITE_MODELS = 24;
export const MAX_RECENT_MODELS = 8;

export interface HarnessModelOption {
	id: string;
	name?: string;
	reasoning?: boolean;
	contextWindow?: number;
	cost?: AgentModelCost;
}

export interface HarnessModelProvider {
	providerId: string;
	name: string;
	configured: boolean;
	models: HarnessModelOption[];
}

export interface ModelSelection {
	provider: string;
	modelId: string;
}

export interface ModelPreferences {
	lastModel?: ModelSelection;
	lastThinking?: AgentThinkingLevel;
	lastServiceTier?: ServiceTier;
	favorites: string[];
	recents: string[];
}

export interface ModelMetadata {
	providerId: string;
	providerName: string;
	modelId: string;
	modelName: string;
	reasoning?: boolean;
	contextWindow?: number;
	cost?: AgentModelCost;
	configured: boolean;
}

const VALID_THINKING_LEVELS: ReadonlySet<AgentThinkingLevel> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export function isThinkingLevel(value: unknown): value is AgentThinkingLevel {
	return typeof value === "string" && VALID_THINKING_LEVELS.has(value as AgentThinkingLevel);
}

/** Formats a canonical `"provider/modelId"` preference key. */
export function formatModelKey(provider: string, modelId: string): string {
	const p = provider.trim();
	const m = modelId.trim();
	if (!p || !m) return "";
	return `${p}/${m}`;
}

/** Parses `"provider/modelId"` into `{ provider, modelId }`, preserving nested slashes in `modelId`. */
export function parseModelKey(key: string): ModelSelection | undefined {
	if (typeof key !== "string") return undefined;
	const trimmed = key.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	if (!provider || !modelId) return undefined;
	return { provider, modelId };
}

function normalizeKeys(value: unknown, cap: number): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const parsed = parseModelKey(entry);
		if (!parsed) continue;
		const canonical = formatModelKey(parsed.provider, parsed.modelId);
		if (!canonical || seen.has(canonical)) continue;
		seen.add(canonical);
		out.push(canonical);
		if (out.length >= cap) break;
	}
	return out;
}

function normalizePreferences(raw: unknown): ModelPreferences {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { favorites: [], recents: [] };
	}
	const record = raw as Record<string, unknown>;
	let lastModel: ModelSelection | undefined;
	if (record.lastModel && typeof record.lastModel === "object" && !Array.isArray(record.lastModel)) {
		const lm = record.lastModel as Record<string, unknown>;
		if (typeof lm.provider === "string" && typeof lm.modelId === "string") {
			const provider = lm.provider.trim();
			const modelId = lm.modelId.trim();
			if (provider && modelId) lastModel = { provider, modelId };
		}
	}
	const lastThinking = isThinkingLevel(record.lastThinking) ? record.lastThinking : undefined;
	const lastServiceTier = isServiceTier(record.lastServiceTier) ? record.lastServiceTier : undefined;
	return {
		...(lastModel ? { lastModel } : {}),
		...(lastThinking ? { lastThinking } : {}),
		...(lastServiceTier ? { lastServiceTier } : {}),
		favorites: normalizeKeys(record.favorites, MAX_FAVORITE_MODELS),
		recents: normalizeKeys(record.recents, MAX_RECENT_MODELS),
	};
}

function persistModelPreferences(prefs: ModelPreferences): ModelPreferences {
	const normalized = normalizePreferences(prefs);
	writeLocal(MODEL_PREFS_STORAGE_KEY, JSON.stringify(normalized));
	return normalized;
}

/** Safely reads and validates persisted model preferences from `localStorage`. */
export function loadModelPreferences(): ModelPreferences {
	const raw = readLocal(MODEL_PREFS_STORAGE_KEY);
	if (!raw) return { favorites: [], recents: [] };
	try {
		return normalizePreferences(JSON.parse(raw));
	} catch {
		return { favorites: [], recents: [] };
	}
}

/** Saves the last selected model, thinking level, and/or service tier (and records the model in MRU `recents`). */
export function saveLastSelection(
	selection: { provider?: string; modelId?: string; thinking?: AgentThinkingLevel; serviceTier?: ServiceTier },
	current?: ModelPreferences,
): ModelPreferences {
	const base = current ? normalizePreferences(current) : loadModelPreferences();
	const provider = selection.provider?.trim();
	const modelId = selection.modelId?.trim();
	const next: ModelPreferences = {
		...base,
		favorites: [...base.favorites],
		recents: [...base.recents],
	};

	if (provider && modelId) {
		next.lastModel = { provider, modelId };
		const key = formatModelKey(provider, modelId);
		next.recents = [key, ...next.recents.filter((item) => item !== key)].slice(0, MAX_RECENT_MODELS);
	}

	if (selection.thinking !== undefined && isThinkingLevel(selection.thinking)) {
		next.lastThinking = selection.thinking;
	}

	if (selection.serviceTier !== undefined && isServiceTier(selection.serviceTier)) {
		next.lastServiceTier = selection.serviceTier;
	}

	return persistModelPreferences(next);
}

/** Toggles a model in the persisted favorites list (capped at `MAX_FAVORITE_MODELS`). */
export function toggleFavoriteModel(provider: string, modelId: string, current?: ModelPreferences): ModelPreferences {
	const base = current ? normalizePreferences(current) : loadModelPreferences();
	const key = formatModelKey(provider, modelId);
	if (!key || !parseModelKey(key)) return base;

	const exists = base.favorites.includes(key);
	const favorites = exists ? base.favorites.filter((item) => item !== key) : [key, ...base.favorites].slice(0, MAX_FAVORITE_MODELS);

	return persistModelPreferences({
		...base,
		favorites,
	});
}

/** Records a model in MRU order in `recents` (capped at `MAX_RECENT_MODELS`). */
export function recordRecentModel(provider: string, modelId: string, current?: ModelPreferences): ModelPreferences {
	const base = current ? normalizePreferences(current) : loadModelPreferences();
	const key = formatModelKey(provider, modelId);
	if (!key || !parseModelKey(key)) return base;

	const recents = [key, ...base.recents.filter((item) => item !== key)].slice(0, MAX_RECENT_MODELS);
	return persistModelPreferences({
		...base,
		recents,
	});
}

/** Looks up rich catalog metadata for a `(provider, modelId)` pair. */
export function findModelMetadata(
	providers: readonly HarnessModelProvider[],
	provider: string | undefined,
	modelId: string | undefined,
): ModelMetadata | undefined {
	const targetModel = modelId?.trim();
	if (!targetModel) return undefined;
	const targetProvider = provider?.trim();

	const matchInProvider = (entry: HarnessModelProvider): ModelMetadata | undefined => {
		const model = entry.models.find((m) => m.id === targetModel);
		if (!model) return undefined;
		return {
			providerId: entry.providerId,
			providerName: entry.name,
			modelId: model.id,
			modelName: model.name?.trim() || model.id,
			...(model.reasoning !== undefined ? { reasoning: model.reasoning } : {}),
			...(model.contextWindow !== undefined && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
			...(model.cost ? { cost: model.cost } : {}),
			configured: entry.configured,
		};
	};

	if (targetProvider) {
		const exactProvider =
			providers.find((entry) => entry.providerId === targetProvider) ??
			providers.find((entry) => entry.providerId.toLowerCase() === targetProvider.toLowerCase());
		if (exactProvider) {
			return matchInProvider(exactProvider);
		}
		return undefined;
	}

	// No explicit provider: prefer configured providers first, then unconfigured.
	for (const entry of providers) {
		if (!entry.configured) continue;
		const found = matchInProvider(entry);
		if (found) return found;
	}
	for (const entry of providers) {
		if (entry.configured) continue;
		const found = matchInProvider(entry);
		if (found) return found;
	}
	return undefined;
}

/** Formats a token count as compact tabular metadata (e.g. `200000` -> `"200k"`, `1000000` -> `"1M"`). */
export function formatContextWindow(tokens: number | undefined): string | undefined {
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
	if (tokens >= 1_000_000) {
		const millions = tokens / 1_000_000;
		const rounded = millions >= 10 || Math.abs(millions - Math.round(millions)) < 0.05 ? Math.round(millions) : Number(millions.toFixed(1));
		return `${rounded}M`;
	}
	if (tokens >= 1_000) {
		return `${Math.round(tokens / 1_000)}k`;
	}
	return String(Math.round(tokens));
}
