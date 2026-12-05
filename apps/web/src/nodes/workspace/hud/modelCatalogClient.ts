import { useEffect, useState } from "react";
import { readBasePath, withBase } from "../../../lib/base";
import { readLocal, writeLocal } from "../../../lib/storage";
import { CHART_EFFORTS, TIER_META, type ChartEffort, type ServiceTier } from "./types";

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
export const MODEL_CATALOG_SWR_MS = 6 * 60 * 60 * 1000; // 6 hours stale-while-revalidate
export const MODEL_CATALOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days max cache age

/**
 * Built-in Dec 2026 Artificial Analysis Intelligence Index v5.0.2 + models.dev snapshot.
 * Used as zero-latency initial state and offline / older-server (404) fallback.
 */
export const SEED_MODEL_CATALOG: ModelCatalogResponse = {
	version: 2,
	fetchedAt: 1_796_428_800_000, // 2026-12-05T00:00:00Z
	ttlSeconds: 86_400,
	indexVersion: "5.0.2",
	sources: ["models.dev/api.json", "artificialanalysis.ai (Index v5.0.2)"],
	models: [
		{
			familyId: "claude-fable-5-2",
			name: "Claude Fable 5.2",
			short: "Fable 5.2",
			company: "Anthropic",
			released: "Nov 2026",
			provider: "anthropic",
			maker: "claude",
			contextWindow: 1_000_000,
			contextLabel: "1M",
			tiers: ["standard", "fast"],
			price: { input: 8.0, output: 40.0, cacheRead: 0.2, cacheWrite: 10.0 },
			speed: { standard: 104, fast: 185, flex: 64 },
			ttft: { standard: 1.45, fast: 0.72, flex: 2.6 },
			scoreByEffort: { low: 50, medium: 58, high: 62, xhigh: 62, max: 65 },
			taskCostByEffort: { low: 2.1, medium: 5.4, high: 9.8, xhigh: 15.2, max: 26.54 },
			taskTokByEffort: { low: 24_000, medium: 62_000, high: 112_000, xhigh: 168_000, max: 274_000 },
			thinkTokByEffort: { low: "18k", medium: "52k", high: "98k", xhigh: "150k", max: "248k" },
		},
		{
			familyId: "gpt-6.2-astra",
			name: "GPT-6.2 Astra",
			short: "GPT-6.2 Astra",
			company: "OpenAI",
			released: "Nov 2026",
			provider: "openai",
			maker: "openai",
			contextWindow: 1_050_000,
			contextLabel: "1.05M",
			tiers: ["standard", "fast", "flex"],
			price: { input: 8.0, output: 40.0, cacheRead: 0.4, cacheWrite: 10.0 },
			speed: { standard: 56, fast: 132, flex: 36 },
			ttft: { standard: 0.92, fast: 0.44, flex: 1.85 },
			scoreByEffort: { low: 46, medium: 57, high: 60, xhigh: 62, max: 62 },
			taskCostByEffort: { low: 0.66, medium: 1.18, high: 1.78, xhigh: 2.52, max: 4.0 },
			taskTokByEffort: { low: 6_800, medium: 11_500, high: 16_800, xhigh: 22_200, max: 41_000 },
			thinkTokByEffort: { low: "4.8k", medium: "9.2k", high: "14k", xhigh: "19k", max: "36k" },
		},
		{
			familyId: "gemini-4-neon",
			name: "Gemini 4 Neon",
			short: "Gemini 4 Neon",
			company: "Google",
			released: "Nov 2026",
			provider: "google",
			maker: "gemini",
			contextWindow: 1_000_000,
			contextLabel: "1M",
			tiers: ["standard", "flex"],
			price: { input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: null },
			speed: { standard: 110, fast: 175, flex: 68 },
			ttft: { standard: 0.68, fast: 0.38, flex: 1.4 },
			scoreByEffort: { low: 48, medium: 55, high: 59, xhigh: 61, max: 62 },
			taskCostByEffort: { low: 1.15, medium: 2.4, high: 4.1, xhigh: 6.44, max: 8.2 },
			taskTokByEffort: { low: 25_000, medium: 54_000, high: 92_000, xhigh: 142_000, max: 178_000 },
			thinkTokByEffort: { low: "21k", medium: "48k", high: "82k", xhigh: "128k", max: "162k" },
		},
		{
			familyId: "claude-opus-5-5",
			name: "Claude Opus 5.5",
			short: "Opus 5.5",
			company: "Anthropic",
			released: "Sep 2026",
			provider: "anthropic",
			maker: "claude",
			contextWindow: 1_000_000,
			contextLabel: "1M",
			tiers: ["standard", "fast"],
			price: { input: 4.0, output: 20.0, cacheRead: 0.2, cacheWrite: 5.0 },
			speed: { standard: 84, fast: 152, flex: 52 },
			ttft: { standard: 1.05, fast: 0.52, flex: 1.95 },
			scoreByEffort: { low: 44, medium: 51, high: 55, xhigh: 58, max: 59 },
			taskCostByEffort: { low: 1.25, medium: 2.85, high: 5.1, xhigh: 7.6, max: 10.04 },
			taskTokByEffort: { low: 22_000, medium: 49_000, high: 88_000, xhigh: 132_000, max: 173_000 },
			thinkTokByEffort: { low: "17k", medium: "41k", high: "76k", xhigh: "118k", max: "156k" },
		},
		{
			familyId: "claude-sonnet-5-5",
			name: "Claude Sonnet 5.5",
			short: "Sonnet 5.5",
			company: "Anthropic",
			released: "Sep 2026",
			provider: "anthropic",
			maker: "claude",
			contextWindow: 1_000_000,
			contextLabel: "1M",
			tiers: ["standard", "fast"],
			price: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
			speed: { standard: 108, fast: 192, flex: 66 },
			ttft: { standard: 0.76, fast: 0.42, flex: 1.55 },
			scoreByEffort: { low: 41, medium: 48, high: 52, xhigh: 54, max: 56 },
			taskCostByEffort: { low: 0.32, medium: 0.59, high: 1.95, xhigh: 4.35, max: 7.6 },
			taskTokByEffort: { low: 14_000, medium: 32_000, high: 68_000, xhigh: 118_000, max: 162_000 },
			thinkTokByEffort: { low: "10k", medium: "25k", high: "58k", xhigh: "104k", max: "145k" },
		},
		{
			familyId: "gpt-6.2-sol",
			name: "GPT-6.2 Sol",
			short: "GPT-6.2 Sol",
			company: "OpenAI",
			released: "Nov 2026",
			provider: "openai",
			maker: "openai",
			contextWindow: 1_050_000,
			contextLabel: "1.05M",
			tiers: ["standard", "fast", "flex"],
			price: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
			speed: { standard: 94, fast: 178, flex: 56 },
			ttft: { standard: 0.54, fast: 0.28, flex: 1.25 },
			scoreByEffort: { low: 42, medium: 50, high: 54, xhigh: 56, max: 57 },
			taskCostByEffort: { low: 0.19, medium: 0.34, high: 0.54, xhigh: 0.76, max: 1.01 },
			taskTokByEffort: { low: 7_600, medium: 13_800, high: 21_500, xhigh: 30_400, max: 40_400 },
			thinkTokByEffort: { low: "5.4k", medium: "11k", high: "18k", xhigh: "26k", max: "35k" },
		},
		{
			familyId: "glm-5.4",
			name: "GLM-5.4",
			short: "GLM-5.4",
			company: "Z.ai",
			released: "Nov 2026",
			provider: "zai",
			maker: "zai",
			contextWindow: 1_000_000,
			contextLabel: "1M",
			tiers: ["standard"],
			price: { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: null },
			speed: { standard: 94, fast: 94, flex: 94 },
			ttft: { standard: 0.78, fast: 0.78, flex: 0.78 },
			scoreByEffort: { low: 29, medium: 34, high: 37, xhigh: 40, max: 42 },
			taskCostByEffort: { low: 0.85, medium: 1.65, high: 2.8, xhigh: 3.9, max: 5.08 },
			taskTokByEffort: { low: 14_000, medium: 28_000, high: 46_000, xhigh: 64_000, max: 80_000 },
			thinkTokByEffort: { low: "10k", medium: "22k", high: "38k", xhigh: "55k", max: "70k" },
		},
		{
			familyId: "grok-4.7",
			name: "Grok 4.7",
			short: "Grok 4.7",
			company: "xAI",
			released: "Sep 2026",
			provider: "xai",
			maker: "grok",
			contextWindow: 500_000,
			contextLabel: "500k",
			tiers: ["standard", "fast"],
			price: { input: 2.0, output: 6.0, cacheRead: 0.5, cacheWrite: null },
			speed: { standard: 96, fast: 168, flex: 60 },
			ttft: { standard: 0.62, fast: 0.34, flex: 1.35 },
			scoreByEffort: { low: 31, medium: 33, high: 35, xhigh: 35, max: 36 },
			taskCostByEffort: { low: 2.92, medium: 4.2, high: 5.8, xhigh: 7.77, max: 9.1 },
			taskTokByEffort: { low: 48_000, medium: 69_000, high: 95_000, xhigh: 122_000, max: 142_000 },
			thinkTokByEffort: { low: "41k", medium: "60k", high: "84k", xhigh: "109k", max: "128k" },
		},
		{
			familyId: "deepseek-flash",
			name: "DeepSeek V4.1 Flash",
			short: "DeepSeek V4.1",
			company: "DeepSeek",
			released: "Oct 2026",
			provider: "deepseek",
			maker: "deepseek",
			contextWindow: 1_000_000,
			contextLabel: "1M",
			tiers: ["standard"],
			price: { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: null },
			speed: { standard: 128, fast: 128, flex: 128 },
			ttft: { standard: 0.58, fast: 0.58, flex: 0.58 },
			scoreByEffort: { low: 22, medium: 26, high: 29, xhigh: 31, max: 32 },
			taskCostByEffort: { low: 0.06, medium: 0.11, high: 0.19, xhigh: 0.28, max: 0.38 },
			taskTokByEffort: { low: 12_000, medium: 22_000, high: 38_000, xhigh: 56_000, max: 76_000 },
			thinkTokByEffort: { low: "9k", medium: "18k", high: "32k", xhigh: "49k", max: "67k" },
		},
	],
};

interface CachedCatalogRecord {
	etag?: string;
	cachedAt: number;
	catalog: ModelCatalogResponse;
}

let memoryCache: CachedCatalogRecord | null = null;
let inflightFetch: Promise<ModelCatalogResponse> | null = null;

function isValidEffortRecord(raw: unknown, valueType: "number" | "string"): boolean {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const rec = raw as Record<string, unknown>;
	return CHART_EFFORTS.every((ef) => typeof rec[ef] === valueType);
}

function isValidCatalogEntry(raw: unknown): raw is ModelCatalogEntry {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const m = raw as Record<string, unknown>;
	if (typeof m.familyId !== "string" || typeof m.name !== "string" || typeof m.short !== "string") return false;
	if (!Array.isArray(m.tiers) || m.tiers.length === 0) return false;
	if (!m.price || typeof m.price !== "object") return false;
	const p = m.price as Record<string, unknown>;
	if (typeof p.input !== "number" || typeof p.output !== "number" || typeof p.cacheRead !== "number") return false;
	if (p.cacheWrite !== null && typeof p.cacheWrite !== "number") return false;
	if (!m.speed || typeof m.speed !== "object" || typeof (m.speed as Record<string, unknown>).standard !== "number") return false;
	if (!m.ttft || typeof m.ttft !== "object" || typeof (m.ttft as Record<string, unknown>).standard !== "number") return false;
	if (!isValidEffortRecord(m.scoreByEffort, "number")) return false;
	if (!isValidEffortRecord(m.taskCostByEffort, "number")) return false;
	if (!isValidEffortRecord(m.taskTokByEffort, "number")) return false;
	if (!isValidEffortRecord(m.thinkTokByEffort, "string")) return false;
	return true;
}

export function isValidCatalogResponse(raw: unknown): raw is ModelCatalogResponse {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const r = raw as Record<string, unknown>;
	return typeof r.version === "number" && Array.isArray(r.models) && r.models.length > 0 && r.models.every(isValidCatalogEntry);
}

function readPersistedCatalog(nowMs: number = Date.now()): CachedCatalogRecord | null {
	if (memoryCache && nowMs - memoryCache.cachedAt < MODEL_CATALOG_MAX_AGE_MS) {
		return memoryCache;
	}
	const raw = readLocal(MODEL_CATALOG_STORAGE_KEY);
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const cachedAt = typeof parsed.cachedAt === "number" ? parsed.cachedAt : 0;
		if (cachedAt <= 0 || nowMs - cachedAt >= MODEL_CATALOG_MAX_AGE_MS) return null;
		if (!isValidCatalogResponse(parsed.catalog)) return null;
		const record: CachedCatalogRecord = {
			...(typeof parsed.etag === "string" && parsed.etag ? { etag: parsed.etag } : {}),
			cachedAt,
			catalog: parsed.catalog,
		};
		memoryCache = record;
		return record;
	} catch {
		return null;
	}
}

function persistCatalog(record: CachedCatalogRecord): void {
	memoryCache = record;
	writeLocal(MODEL_CATALOG_STORAGE_KEY, JSON.stringify(record));
}

/** Returns the best synchronously available catalog (memory/localStorage L2 cache, else built-in seed). */
export function getCachedModelCatalog(nowMs: number = Date.now()): {
	catalog: ModelCatalogResponse;
	stale: boolean;
	etag?: string;
	source: "cache" | "seed";
} {
	const persisted = readPersistedCatalog(nowMs);
	if (persisted) {
		return {
			catalog: persisted.catalog,
			stale: nowMs - persisted.cachedAt >= MODEL_CATALOG_SWR_MS,
			...(persisted.etag ? { etag: persisted.etag } : {}),
			source: "cache",
		};
	}
	return {
		catalog: SEED_MODEL_CATALOG,
		stale: true,
		source: "seed",
	};
}

/**
 * Fetches `GET /api/v1/model-catalog` with L2 cache (`6h` SWR / `7d` max age + `ETag`/`If-None-Match`).
 * Never contacts Artificial Analysis or `models.dev` directly from the browser.
 * Gracefully degrades to cached or built-in Dec 2026 seed catalog on `404` or offline errors.
 */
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

	const doFetch = async (): Promise<ModelCatalogResponse> => {
		const fetchFn = options?.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
		if (!fetchFn) return current.catalog;

		const url = withBase(typeof document !== "undefined" ? readBasePath() : "/", "/api/v1/model-catalog");
		const headers: Record<string, string> = { Accept: "application/json" };
		if (current.etag) {
			headers["If-None-Match"] = current.etag;
		}
		try {
			const res = await fetchFn(url, { method: "GET", headers, credentials: "same-origin" });
			if (res.status === 304) {
				const refreshed: CachedCatalogRecord = {
					...(current.etag ? { etag: current.etag } : {}),
					cachedAt: nowMs,
					catalog: current.catalog,
				};
				persistCatalog(refreshed);
				return refreshed.catalog;
			}
			if (!res.ok) {
				// 404 (older server) or transient 5xx: fall back cleanly to valid cache or seed.
				return current.catalog;
			}
			const body: unknown = await res.json();
			if (!isValidCatalogResponse(body)) {
				return current.catalog;
			}
			const etag = res.headers?.get?.("etag") ?? undefined;
			const nextRecord: CachedCatalogRecord = {
				...(etag ? { etag } : {}),
				cachedAt: nowMs,
				catalog: body,
			};
			persistCatalog(nextRecord);
			return body;
		} catch {
			return current.catalog;
		}
	};

	if (options?.fetchImpl) {
		const catalog = await doFetch();
		return { catalog, source: catalog === current.catalog ? current.source : "network" };
	}

	if (!inflightFetch) {
		inflightFetch = doFetch().finally(() => {
			inflightFetch = null;
		});
	}
	const catalog = await inflightFetch;
	return { catalog, source: catalog === current.catalog ? current.source : "network" };
}

/** Resets in-memory L2 cache state for unit tests. */
export function resetModelCatalogCacheForTests(): void {
	memoryCache = null;
	inflightFetch = null;
}

/** React hook returning the L2-cached model catalog immediately and revalidating in the background when stale. */
export function useModelCatalog(enabled = true): ModelCatalogResponse {
	const [catalog, setCatalog] = useState<ModelCatalogResponse>(() => getCachedModelCatalog().catalog);

	useEffect(() => {
		if (!enabled) return;
		const current = getCachedModelCatalog();
		setCatalog(current.catalog);
		if (!current.stale) return;
		let cancelled = false;
		void fetchModelCatalog().then((res) => {
			if (!cancelled) setCatalog(res.catalog);
		});
		return () => {
			cancelled = true;
		};
	}, [enabled]);

	return catalog;
}

function normalizeId(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replace(/^~+/, "")
		.replace(/^[^/]+\//, "")
		.replace(/^~+/, "")
		.replace(/@.+$/, "")
		.replace(/:[^:]+$/, "")
		.replace(/-\d{8}$/, "")
		.replace(/-\d{4}-\d{2}-\d{2}$/, "");
}

function compactAlnum(raw: string): string {
	return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

const LATEST_ALIAS_MATCHERS: Readonly<Record<string, (entry: ModelCatalogEntry) => boolean>> = {
	"claude-fable-latest": (e) => e.familyId.toLowerCase().startsWith("claude-fable"),
	"claude-opus-latest": (e) => e.familyId.toLowerCase().startsWith("claude-opus"),
	"claude-sonnet-latest": (e) => e.familyId.toLowerCase().startsWith("claude-sonnet"),
	"gpt-astra-latest": (e) => e.familyId.toLowerCase().includes("astra"),
	"gpt-sol-latest": (e) => e.familyId.toLowerCase().includes("sol"),
	"gemini-pro-latest": (e) => e.maker === "gemini" && !e.familyId.toLowerCase().includes("flash") && !e.familyId.toLowerCase().includes("lite"),
	"glm-latest": (e) => e.maker === "zai" && !e.familyId.toLowerCase().includes("flash"),
	"grok-latest": (e) => e.maker === "grok",
	"deepseek-flash-latest": (e) => e.maker === "deepseek" && e.familyId.toLowerCase().includes("flash"),
	"deepseek-v4-flash-latest": (e) => e.maker === "deepseek" && e.familyId.toLowerCase().includes("flash"),
};

/**
 * Matches a live node `(providerId, modelId)` against a Model Catalog entry without false positives.
 */
export function matchCatalogEntry(
	catalogModels: readonly ModelCatalogEntry[],
	_providerId: string | undefined,
	modelId: string | undefined,
): ModelCatalogEntry | undefined {
	if (!modelId || !modelId.trim()) return undefined;
	const norm = normalizeId(modelId);
	const compact = compactAlnum(norm);

	for (const entry of catalogModels) {
		if (entry.familyId.toLowerCase() === norm) return entry;
	}
	for (const entry of catalogModels) {
		if (compactAlnum(entry.familyId) === compact || compactAlnum(entry.name) === compact) return entry;
	}
	for (const entry of catalogModels) {
		const fam = entry.familyId.toLowerCase();
		const famCompact = compactAlnum(fam);
		if (
			norm.startsWith(`${fam}-`) ||
			norm.startsWith(`${fam}.`) ||
			norm.startsWith(`${fam}:`) ||
			(famCompact.length >= 6 && compact.startsWith(famCompact) && /^(?:fast|flex|pro|preview|latest|thinking|tee)$/.test(compact.slice(famCompact.length)))
		) {
			return entry;
		}
	}
	const aliasMatcher = LATEST_ALIAS_MATCHERS[norm];
	if (aliasMatcher) {
		let best: ModelCatalogEntry | undefined;
		for (const entry of catalogModels) {
			if (!aliasMatcher(entry)) continue;
			if (!best || entry.scoreByEffort.max > best.scoreByEffort.max) best = entry;
		}
		if (best) return best;
	}
	return undefined;
}

/** Computes effective score, cost, speed, TTFT, and per-1M token prices for a `(model, tier, effort)` triple. */
export function modelMetrics(entry: ModelCatalogEntry, tierName: ServiceTier, effort: ChartEffort): ComputedModelMetrics {
	const tier: ServiceTier = entry.tiers.includes(tierName) ? tierName : "standard";
	const mult = TIER_META[tier].mult;
	const score = entry.scoreByEffort[effort];
	const taskCost = entry.taskCostByEffort[effort] * mult;
	const tps = entry.speed[tier] ?? entry.speed.standard;
	const ttft = entry.ttft[tier] ?? entry.ttft.standard;
	const taskSec = ttft + entry.taskTokByEffort[effort] / Math.max(1, tps);
	const priceIn = entry.price.input * mult;
	const priceOut = entry.price.output * mult;
	const priceCacheRead = entry.price.cacheRead * mult;
	const priceCacheWrite = entry.price.cacheWrite != null ? entry.price.cacheWrite * mult : null;
	return { score, taskCost, tps, ttft, taskSec, tier, mult, priceIn, priceOut, priceCacheRead, priceCacheWrite };
}
