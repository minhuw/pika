import { readLocal, removeLocal, writeLocal } from "../../lib/storage";
import { type AgentModelCost, type AgentThinkingLevel, normalizeAgentLanguage } from "../contract";
import { isServiceTier, type ServiceTier } from "./hud/types";

export const MODEL_PREFS_STORAGE_KEY = "pika.workspace.modelPrefs.v1";
export const RESPONSE_LANGUAGE_STORAGE_KEY = "pika.workspace.responseLanguage.v1";
export const MAX_FAVORITE_MODELS = 24;
export const MAX_RECENT_MODELS = 8;

export interface HarnessModelOption {
	id: string;
	name?: string;
	reasoning?: boolean;
	thinkingLevels?: readonly AgentThinkingLevel[];
	contextWindow?: number;
	maxTokens?: number;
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
	thinkingLevels?: readonly AgentThinkingLevel[];
	contextWindow?: number;
	maxTokens?: number;
	cost?: AgentModelCost;
	configured: boolean;
}

const VALID_THINKING_LEVELS: ReadonlySet<AgentThinkingLevel> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const isThinkingLevel = (value: unknown): value is AgentThinkingLevel =>
	typeof value === "string" && VALID_THINKING_LEVELS.has(value as AgentThinkingLevel);

/** Formats a canonical `"provider/modelId"` preference key. */
export function formatModelKey(provider: string, modelId: string): string {
	const p = provider.trim();
	const m = modelId.trim();
	return p && m ? `${p}/${m}` : "";
}

/** Parses `"provider/modelId"` into `{ provider, modelId }`, preserving nested slashes in `modelId`. */
export function parseModelKey(key: string): ModelSelection | undefined {
	if (typeof key !== "string") return undefined;
	const trimmed = key.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return undefined;
	const provider = trimmed.slice(0, slash).trim();
	const modelId = trimmed.slice(slash + 1).trim();
	return provider && modelId ? { provider, modelId } : undefined;
}

function normalizeKeys(value: unknown, cap: number): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const parsed = parseModelKey(entry);
		const canonical = parsed ? formatModelKey(parsed.provider, parsed.modelId) : "";
		if (!canonical || seen.has(canonical)) continue;
		seen.add(canonical);
		out.push(canonical);
		if (out.length >= cap) break;
	}
	return out;
}

function normalizePreferences(raw: unknown): ModelPreferences {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { favorites: [], recents: [] };
	const record = raw as Record<string, unknown>;
	const lm =
		record.lastModel && typeof record.lastModel === "object" && !Array.isArray(record.lastModel)
			? (record.lastModel as Record<string, unknown>)
			: undefined;
	const provider = typeof lm?.provider === "string" ? lm.provider.trim() : "";
	const modelId = typeof lm?.modelId === "string" ? lm.modelId.trim() : "";
	const lastModel: ModelSelection | undefined = provider && modelId ? { provider, modelId } : undefined;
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

export function loadModelPreferences(): ModelPreferences {
	const raw = readLocal(MODEL_PREFS_STORAGE_KEY);
	if (!raw) return { favorites: [], recents: [] };
	try {
		return normalizePreferences(JSON.parse(raw));
	} catch {
		return { favorites: [], recents: [] };
	}
}

const basePrefs = (current?: ModelPreferences) => (current ? normalizePreferences(current) : loadModelPreferences());

export function saveLastSelection(
	selection: { provider?: string; modelId?: string; thinking?: AgentThinkingLevel; serviceTier?: ServiceTier },
	current?: ModelPreferences,
): ModelPreferences {
	const base = basePrefs(current);
	const provider = selection.provider?.trim();
	const modelId = selection.modelId?.trim();
	const next: ModelPreferences = { ...base, favorites: [...base.favorites], recents: [...base.recents] };
	if (provider && modelId) {
		next.lastModel = { provider, modelId };
		const key = formatModelKey(provider, modelId);
		next.recents = [key, ...next.recents.filter((item) => item !== key)].slice(0, MAX_RECENT_MODELS);
	}
	if (selection.thinking !== undefined && isThinkingLevel(selection.thinking)) next.lastThinking = selection.thinking;
	if (selection.serviceTier !== undefined && isServiceTier(selection.serviceTier)) next.lastServiceTier = selection.serviceTier;
	return persistModelPreferences(next);
}

export function toggleFavoriteModel(provider: string, modelId: string, current?: ModelPreferences): ModelPreferences {
	const base = basePrefs(current);
	const key = formatModelKey(provider, modelId);
	if (!key || !parseModelKey(key)) return base;
	const favorites = base.favorites.includes(key)
		? base.favorites.filter((item) => item !== key)
		: [key, ...base.favorites].slice(0, MAX_FAVORITE_MODELS);
	return persistModelPreferences({ ...base, favorites });
}

export function recordRecentModel(provider: string, modelId: string, current?: ModelPreferences): ModelPreferences {
	const base = basePrefs(current);
	const key = formatModelKey(provider, modelId);
	if (!key || !parseModelKey(key)) return base;
	return persistModelPreferences({ ...base, recents: [key, ...base.recents.filter((item) => item !== key)].slice(0, MAX_RECENT_MODELS) });
}

const RESPONSE_LANGUAGE_EVENT = "pika:response-language-changed";

/** Reads the client-configured default response language (`undefined` = Auto). */
export function loadDefaultLanguage(): string | undefined {
	const raw = readLocal(RESPONSE_LANGUAGE_STORAGE_KEY);
	return raw ? normalizeAgentLanguage(raw) : undefined;
}

/** Saves (or clears when `undefined` / invalid) the client-configured default response language. */
export function saveDefaultLanguage(language: string | undefined): string | undefined {
	const normalized = normalizeAgentLanguage(language);
	if (normalized) writeLocal(RESPONSE_LANGUAGE_STORAGE_KEY, normalized);
	else removeLocal(RESPONSE_LANGUAGE_STORAGE_KEY);
	if (typeof window !== "undefined") {
		window.dispatchEvent(new CustomEvent(RESPONSE_LANGUAGE_EVENT, { detail: normalized }));
	}
	return normalized;
}

/** Subscribes to in-tab changes to the default response language setting. */
export function subscribeDefaultLanguage(listener: (language: string | undefined) => void): () => void {
	if (typeof window === "undefined") return () => {};
	const onChange = () => listener(loadDefaultLanguage());
	window.addEventListener(RESPONSE_LANGUAGE_EVENT, onChange);
	return () => window.removeEventListener(RESPONSE_LANGUAGE_EVENT, onChange);
}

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
			...(model.thinkingLevels && model.thinkingLevels.length > 0 ? { thinkingLevels: model.thinkingLevels } : {}),
			...(model.contextWindow !== undefined && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
			...(model.maxTokens !== undefined && model.maxTokens > 0 ? { maxTokens: model.maxTokens } : {}),
			...(model.cost ? { cost: model.cost } : {}),
			configured: entry.configured,
		};
	};
	if (targetProvider) {
		const exact =
			providers.find((e) => e.providerId === targetProvider) ??
			providers.find((e) => e.providerId.toLowerCase() === targetProvider.toLowerCase());
		return exact ? matchInProvider(exact) : undefined;
	}
	for (const configured of [true, false]) {
		for (const entry of providers) {
			if (entry.configured !== configured) continue;
			const found = matchInProvider(entry);
			if (found) return found;
		}
	}
	return undefined;
}

export function formatContextWindow(tokens: number | undefined): string | undefined {
	if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return undefined;
	if (tokens >= 1_000_000) {
		const m = tokens / 1_000_000;
		return `${m >= 10 || Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : Number(m.toFixed(1))}M`;
	}
	return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : String(Math.round(tokens));
}
