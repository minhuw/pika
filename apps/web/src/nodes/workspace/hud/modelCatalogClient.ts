import { QueryClient, QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { readBasePath, withBase } from "../../../lib/base";
import { readLocal, writeLocal } from "../../../lib/storage";
import { CHART_EFFORTS, type ChartEffort, type ServiceTier, TIER_META } from "./types";

export interface ModelCatalogPricing {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number | null;
}

export interface ModelCatalogTierNumbers {
	standard: number;
	fast?: number;
	flex?: number;
}

export interface ModelCatalogEntry {
	familyId: string;
	name: string;
	short: string;
	company: string;
	released: string;
	provider: string;
	maker: string;
	contextWindow: number;
	contextLabel: string;
	tiers: ServiceTier[];
	price: ModelCatalogPricing;
	speed: ModelCatalogTierNumbers;
	ttft: ModelCatalogTierNumbers;
	scoreByEffort: Record<ChartEffort, number>;
	taskCostByEffort: Record<ChartEffort, number>;
	taskTokByEffort: Record<ChartEffort, number>;
	thinkTokByEffort: Record<ChartEffort, string>;
}

export interface ModelCatalogResponse {
	version: number;
	fetchedAt: number;
	ttlSeconds: number;
	indexVersion: string;
	sources: string[];
	models: ModelCatalogEntry[];
}

export interface ComputedModelMetrics {
	score: number;
	taskCost: number;
	tps: number;
	ttft: number;
	taskSec: number;
	tier: ServiceTier;
	mult: number;
	priceIn: number;
	priceOut: number;
	priceCacheRead: number;
	priceCacheWrite: number | null;
}

export const MODEL_CATALOG_STORAGE_KEY = "pika.model-catalog.l2.v1";
export const MODEL_CATALOG_SWR_MS = 6 * 60 * 60 * 1000;
export const MODEL_CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type EffortTuple<T> = readonly [T, T, T, T, T];
const byEffort = <T>([low, medium, high, xhigh, max]: EffortTuple<T>): Record<ChartEffort, T> => ({ low, medium, high, xhigh, max });
const tierNums = ([standard, fast, flex]: readonly [number, number, number]): ModelCatalogTierNumbers => ({ standard, fast, flex });

function seedModel(
	familyId: string,
	name: string,
	short: string,
	company: string,
	released: string,
	provider: string,
	maker: string,
	contextWindow: number,
	contextLabel: string,
	tiers: ServiceTier[],
	[input, output, cacheRead, cacheWrite]: readonly [number, number, number, number | null],
	speed: readonly [number, number, number],
	ttft: readonly [number, number, number],
	score: EffortTuple<number>,
	cost: EffortTuple<number>,
	tok: EffortTuple<number>,
	think: EffortTuple<string>,
): ModelCatalogEntry {
	return {
		familyId,
		name,
		short,
		company,
		released,
		provider,
		maker,
		contextWindow,
		contextLabel,
		tiers,
		price: { input, output, cacheRead, cacheWrite },
		speed: tierNums(speed),
		ttft: tierNums(ttft),
		scoreByEffort: byEffort(score),
		taskCostByEffort: byEffort(cost),
		taskTokByEffort: byEffort(tok),
		thinkTokByEffort: byEffort(think),
	};
}

/** Built-in Dec 2026 Artificial Analysis Intelligence Index v5.0.2 + models.dev snapshot fallback. */
export const SEED_MODEL_CATALOG: ModelCatalogResponse = {
	version: 2,
	fetchedAt: 1_796_428_800_000,
	ttlSeconds: 86_400,
	indexVersion: "5.0.2",
	sources: ["models.dev/api.json", "artificialanalysis.ai (Index v5.0.2)"],
	models: [
		seedModel(
			"claude-fable-5-2",
			"Claude Fable 5.2",
			"Fable 5.2",
			"Anthropic",
			"Nov 2026",
			"anthropic",
			"claude",
			1_000_000,
			"1M",
			["standard", "fast"],
			[8.0, 40.0, 0.2, 10.0],
			[104, 185, 64],
			[1.45, 0.72, 2.6],
			[50, 58, 62, 62, 65],
			[2.1, 5.4, 9.8, 15.2, 26.54],
			[24_000, 62_000, 112_000, 168_000, 274_000],
			["18k", "52k", "98k", "150k", "248k"],
		),
		seedModel(
			"gpt-6.2-astra",
			"GPT-6.2 Astra",
			"GPT-6.2 Astra",
			"OpenAI",
			"Nov 2026",
			"openai",
			"openai",
			1_050_000,
			"1.05M",
			["standard", "fast", "flex"],
			[8.0, 40.0, 0.4, 10.0],
			[56, 132, 36],
			[0.92, 0.44, 1.85],
			[46, 57, 60, 62, 62],
			[0.66, 1.18, 1.78, 2.52, 4.0],
			[6_800, 11_500, 16_800, 22_200, 41_000],
			["4.8k", "9.2k", "14k", "19k", "36k"],
		),
		seedModel(
			"gemini-4-neon",
			"Gemini 4 Neon",
			"Gemini 4 Neon",
			"Google",
			"Nov 2026",
			"google",
			"gemini",
			1_000_000,
			"1M",
			["standard", "flex"],
			[3.0, 15.0, 0.15, null],
			[110, 175, 68],
			[0.68, 0.38, 1.4],
			[48, 55, 59, 61, 62],
			[1.15, 2.4, 4.1, 6.44, 8.2],
			[25_000, 54_000, 92_000, 142_000, 178_000],
			["21k", "48k", "82k", "128k", "162k"],
		),
		seedModel(
			"claude-opus-5-5",
			"Claude Opus 5.5",
			"Opus 5.5",
			"Anthropic",
			"Sep 2026",
			"anthropic",
			"claude",
			1_000_000,
			"1M",
			["standard", "fast"],
			[4.0, 20.0, 0.2, 5.0],
			[84, 152, 52],
			[1.05, 0.52, 1.95],
			[44, 51, 55, 58, 59],
			[1.25, 2.85, 5.1, 7.6, 10.04],
			[22_000, 49_000, 88_000, 132_000, 173_000],
			["17k", "41k", "76k", "118k", "156k"],
		),
		seedModel(
			"claude-sonnet-5-5",
			"Claude Sonnet 5.5",
			"Sonnet 5.5",
			"Anthropic",
			"Sep 2026",
			"anthropic",
			"claude",
			1_000_000,
			"1M",
			["standard", "fast"],
			[2.0, 10.0, 0.1, 2.5],
			[108, 192, 66],
			[0.76, 0.42, 1.55],
			[41, 48, 52, 54, 56],
			[0.32, 0.59, 1.95, 4.35, 7.6],
			[14_000, 32_000, 68_000, 118_000, 162_000],
			["10k", "25k", "58k", "104k", "145k"],
		),
		seedModel(
			"gpt-6.2-sol",
			"GPT-6.2 Sol",
			"GPT-6.2 Sol",
			"OpenAI",
			"Nov 2026",
			"openai",
			"openai",
			1_050_000,
			"1.05M",
			["standard", "fast", "flex"],
			[2.0, 10.0, 0.1, 2.5],
			[94, 178, 56],
			[0.54, 0.28, 1.25],
			[42, 50, 54, 56, 57],
			[0.19, 0.34, 0.54, 0.76, 1.01],
			[7_600, 13_800, 21_500, 30_400, 40_400],
			["5.4k", "11k", "18k", "26k", "35k"],
		),
		seedModel(
			"glm-5.4",
			"GLM-5.4",
			"GLM-5.4",
			"Z.ai",
			"Nov 2026",
			"zai",
			"zai",
			1_000_000,
			"1M",
			["standard"],
			[1.4, 4.4, 0.14, null],
			[94, 94, 94],
			[0.78, 0.78, 0.78],
			[29, 34, 37, 40, 42],
			[0.85, 1.65, 2.8, 3.9, 5.08],
			[14_000, 28_000, 46_000, 64_000, 80_000],
			["10k", "22k", "38k", "55k", "70k"],
		),
		seedModel(
			"grok-4.7",
			"Grok 4.7",
			"Grok 4.7",
			"xAI",
			"Sep 2026",
			"xai",
			"grok",
			500_000,
			"500k",
			["standard", "fast"],
			[2.0, 6.0, 0.5, null],
			[96, 168, 60],
			[0.62, 0.34, 1.35],
			[31, 33, 35, 35, 36],
			[2.92, 4.2, 5.8, 7.77, 9.1],
			[48_000, 69_000, 95_000, 122_000, 142_000],
			["41k", "60k", "84k", "109k", "128k"],
		),
		seedModel(
			"deepseek-flash",
			"DeepSeek V4.1 Flash",
			"DeepSeek V4.1",
			"DeepSeek",
			"Oct 2026",
			"deepseek",
			"deepseek",
			1_000_000,
			"1M",
			["standard"],
			[0.15, 0.6, 0.003, null],
			[128, 128, 128],
			[0.58, 0.58, 0.58],
			[22, 26, 29, 31, 32],
			[0.06, 0.11, 0.19, 0.28, 0.38],
			[12_000, 22_000, 38_000, 56_000, 76_000],
			["9k", "18k", "32k", "49k", "67k"],
		),
	],
};

interface CachedCatalogRecord {
	etag?: string;
	cachedAt: number;
	catalog: ModelCatalogResponse;
}

export const MODEL_CATALOG_QUERY_KEY = ["model-catalog"] as const;

let memoryCache: CachedCatalogRecord | null = null;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));

function isValidEffortRecord(raw: unknown, valueType: "number" | "string"): boolean {
	return isObj(raw) && CHART_EFFORTS.every((ef) => typeof raw[ef] === valueType);
}

function isValidCatalogEntry(raw: unknown): raw is ModelCatalogEntry {
	if (!isObj(raw)) return false;
	const p = raw.price;
	return (
		typeof raw.familyId === "string" &&
		typeof raw.name === "string" &&
		typeof raw.short === "string" &&
		Array.isArray(raw.tiers) &&
		raw.tiers.length > 0 &&
		isObj(p) &&
		typeof p.input === "number" &&
		typeof p.output === "number" &&
		typeof p.cacheRead === "number" &&
		(p.cacheWrite === null || typeof p.cacheWrite === "number") &&
		isObj(raw.speed) &&
		typeof raw.speed.standard === "number" &&
		isObj(raw.ttft) &&
		typeof raw.ttft.standard === "number" &&
		isValidEffortRecord(raw.scoreByEffort, "number") &&
		isValidEffortRecord(raw.taskCostByEffort, "number") &&
		isValidEffortRecord(raw.taskTokByEffort, "number") &&
		isValidEffortRecord(raw.thinkTokByEffort, "string")
	);
}

export function isValidCatalogResponse(raw: unknown): raw is ModelCatalogResponse {
	return (
		isObj(raw) &&
		typeof raw.version === "number" &&
		Array.isArray(raw.models) &&
		raw.models.length > 0 &&
		raw.models.every(isValidCatalogEntry)
	);
}

function readPersistedCatalog(nowMs = Date.now()): CachedCatalogRecord | null {
	if (memoryCache && nowMs - memoryCache.cachedAt < MODEL_CATALOG_MAX_AGE_MS) return memoryCache;
	const raw = readLocal(MODEL_CATALOG_STORAGE_KEY);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const cachedAt = typeof parsed.cachedAt === "number" ? parsed.cachedAt : 0;
		if (cachedAt <= 0 || nowMs - cachedAt >= MODEL_CATALOG_MAX_AGE_MS || !isValidCatalogResponse(parsed.catalog)) return null;
		memoryCache = { ...(typeof parsed.etag === "string" && parsed.etag ? { etag: parsed.etag } : {}), cachedAt, catalog: parsed.catalog };
		return memoryCache;
	} catch {
		return null;
	}
}

function persistCatalog(record: CachedCatalogRecord): void {
	memoryCache = record;
	writeLocal(MODEL_CATALOG_STORAGE_KEY, JSON.stringify(record));
}

export function getCachedModelCatalog(nowMs = Date.now()): {
	catalog: ModelCatalogResponse;
	stale: boolean;
	cachedAt?: number;
	etag?: string;
	source: "cache" | "seed";
} {
	const persisted = readPersistedCatalog(nowMs);
	if (persisted) {
		return {
			catalog: persisted.catalog,
			stale: nowMs - persisted.cachedAt >= MODEL_CATALOG_SWR_MS,
			cachedAt: persisted.cachedAt,
			...(persisted.etag ? { etag: persisted.etag } : {}),
			source: "cache",
		};
	}
	return { catalog: SEED_MODEL_CATALOG, stale: true, source: "seed" };
}

export async function fetchModelCatalog(options?: {
	fetchImpl?: typeof fetch;
	forceRefresh?: boolean;
	nowMs?: number;
}): Promise<{ catalog: ModelCatalogResponse; source: "cache" | "network" | "seed" }> {
	const nowMs = options?.nowMs ?? Date.now();
	const current = getCachedModelCatalog(nowMs);
	if (!options?.forceRefresh && current.source === "cache" && !current.stale) {
		return { catalog: current.catalog, source: "cache" };
	}

	const fetchFn = options?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
	if (!fetchFn) return { catalog: current.catalog, source: current.source };

	const url = withBase(typeof document !== "undefined" ? readBasePath() : "/", "/api/v1/model-catalog");
	const headers: Record<string, string> = { Accept: "application/json", ...(current.etag ? { "If-None-Match": current.etag } : {}) };
	try {
		const res = await fetchFn(url, { method: "GET", headers, credentials: "same-origin" });
		if (res.status === 304) {
			persistCatalog({ ...(current.etag ? { etag: current.etag } : {}), cachedAt: nowMs, catalog: current.catalog });
			return { catalog: current.catalog, source: current.source };
		}
		if (!res.ok) return { catalog: current.catalog, source: current.source };
		const body: unknown = await res.json();
		if (!isValidCatalogResponse(body)) return { catalog: current.catalog, source: current.source };
		const etag = res.headers?.get?.("etag") ?? undefined;
		persistCatalog({ ...(etag ? { etag } : {}), cachedAt: nowMs, catalog: body });
		return { catalog: body, source: "network" };
	} catch {
		return { catalog: current.catalog, source: current.source };
	}
}

export function resetModelCatalogCacheForTests(): void {
	memoryCache = null;
}

export function useModelCatalog(enabled = true): ModelCatalogResponse {
	const contextClient = useContext(QueryClientContext);
	const [fallbackClient] = useState(() =>
		contextClient
			? undefined
			: new QueryClient({
					defaultOptions: {
						queries: {
							retry: false,
							refetchOnWindowFocus: false,
						},
					},
				}),
	);
	const queryClient = contextClient ?? fallbackClient!;

	const query = useQuery(
		{
			queryKey: MODEL_CATALOG_QUERY_KEY,
			queryFn: async (): Promise<ModelCatalogResponse> => (await fetchModelCatalog()).catalog,
			enabled,
			staleTime: MODEL_CATALOG_SWR_MS,
			gcTime: contextClient ? MODEL_CATALOG_MAX_AGE_MS : Number.POSITIVE_INFINITY,
			retry: false,
			refetchOnWindowFocus: false,
			initialData: () => getCachedModelCatalog().catalog,
			initialDataUpdatedAt: () => getCachedModelCatalog().cachedAt ?? 0,
		},
		queryClient,
	);

	return query.data;
}

const normalizeId = (raw: string) =>
	raw
		.trim()
		.toLowerCase()
		.replace(/^~+/, "")
		.replace(/^[^/]+\//, "")
		.replace(/^~+/, "")
		.replace(/@.+$/, "")
		.replace(/:[^:]+$/, "")
		.replace(/-\d{8}$/, "")
		.replace(/-\d{4}-\d{2}-\d{2}$/, "");

const compactAlnum = (raw: string) => raw.toLowerCase().replace(/[^a-z0-9]/g, "");

const LATEST_ALIAS_MATCHERS: Readonly<Record<string, (entry: ModelCatalogEntry) => boolean>> = {
	"claude-fable-latest": (e) => e.familyId.toLowerCase().startsWith("claude-fable"),
	"claude-opus-latest": (e) => e.familyId.toLowerCase().startsWith("claude-opus"),
	"claude-sonnet-latest": (e) => e.familyId.toLowerCase().startsWith("claude-sonnet"),
	"gpt-astra-latest": (e) => e.familyId.toLowerCase().includes("astra"),
	"gpt-sol-latest": (e) => e.familyId.toLowerCase().includes("sol"),
	"gemini-pro-latest": (e) => e.maker === "gemini" && !/flash|lite/.test(e.familyId.toLowerCase()),
	"glm-latest": (e) => e.maker === "zai" && !e.familyId.toLowerCase().includes("flash"),
	"grok-latest": (e) => e.maker === "grok",
	"deepseek-flash-latest": (e) => e.maker === "deepseek" && e.familyId.toLowerCase().includes("flash"),
	"deepseek-v4-flash-latest": (e) => e.maker === "deepseek" && e.familyId.toLowerCase().includes("flash"),
};

export function matchCatalogEntry(
	catalogModels: readonly ModelCatalogEntry[],
	_providerId: string | undefined,
	modelId: string | undefined,
): ModelCatalogEntry | undefined {
	if (!modelId?.trim()) return undefined;
	const norm = normalizeId(modelId);
	const compact = compactAlnum(norm);

	const exact = catalogModels.find((e) => e.familyId.toLowerCase() === norm);
	if (exact) return exact;
	const compactHit = catalogModels.find((e) => compactAlnum(e.familyId) === compact || compactAlnum(e.name) === compact);
	if (compactHit) return compactHit;

	for (const entry of catalogModels) {
		const fam = entry.familyId.toLowerCase();
		const famCompact = compactAlnum(fam);
		if (
			norm.startsWith(`${fam}-`) ||
			norm.startsWith(`${fam}.`) ||
			norm.startsWith(`${fam}:`) ||
			(famCompact.length >= 6 &&
				compact.startsWith(famCompact) &&
				/^(?:fast|flex|pro|preview|latest|thinking|tee)$/.test(compact.slice(famCompact.length)))
		) {
			return entry;
		}
	}

	const aliasMatcher = LATEST_ALIAS_MATCHERS[norm];
	if (!aliasMatcher) return undefined;
	return catalogModels.reduce<ModelCatalogEntry | undefined>(
		(best, entry) => (aliasMatcher(entry) && (!best || entry.scoreByEffort.max > best.scoreByEffort.max) ? entry : best),
		undefined,
	);
}

export function modelMetrics(entry: ModelCatalogEntry, tierName: ServiceTier, effort: ChartEffort): ComputedModelMetrics {
	const tier: ServiceTier = entry.tiers.includes(tierName) ? tierName : "standard";
	const mult = TIER_META[tier].mult;
	const tps = entry.speed[tier] ?? entry.speed.standard;
	const ttft = entry.ttft[tier] ?? entry.ttft.standard;
	return {
		score: entry.scoreByEffort[effort],
		taskCost: entry.taskCostByEffort[effort] * mult,
		tps,
		ttft,
		taskSec: ttft + entry.taskTokByEffort[effort] / Math.max(1, tps),
		tier,
		mult,
		priceIn: entry.price.input * mult,
		priceOut: entry.price.output * mult,
		priceCacheRead: entry.price.cacheRead * mult,
		priceCacheWrite: entry.price.cacheWrite != null ? entry.price.cacheWrite * mult : null,
	};
}
