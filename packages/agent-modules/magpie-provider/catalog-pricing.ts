import { randomUUID } from "node:crypto";
import { type FileHandle, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ModelCost } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext } from "../host-context.ts";
import { abortable, isRecord as object, readBoundedBytes } from "./http-stream.ts";
import { magpieModelName, magpiePricingNames } from "./model-identity.ts";
import { type MagpieCost, UNAVAILABLE_COST } from "./pricing.ts";

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const PRICING_TTL_MS = 24 * 60 * 60 * 1000;
export const PRICING_MAX_BYTES = 16 * 1024 * 1024;
export type CatalogPricingResolver = (id: string) => MagpieCost | undefined;

const PRICING_TIMEOUT_MS = 3000;
type Prices = Record<string, ModelCost | null>;
type Snapshot = { version: 2; fetchedAt: number; prices: Prices };

function rate(v: unknown): number {
	if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new Error("Invalid price");
	return v;
}
function rates(v: unknown): ModelCost {
	if (!object(v)) throw new Error("Invalid rates");
	const opt = (x: unknown) => (x === undefined ? 0 : rate(x));
	return { input: rate(v.input), output: rate(v.output), cacheRead: opt(v.cache_read), cacheWrite: opt(v.cache_write) };
}
function parseTier(e: unknown) {
	if (!object(e) || !object(e.tier) || e.tier.type !== "context" || !Number.isSafeInteger(e.tier.size) || (e.tier.size as number) <= 0)
		throw new Error("Unsupported tier");
	return { ...rates(e), inputTokensAbove: e.tier.size as number };
}
function catalogCost(value: unknown): ModelCost | null {
	try {
		const base = rates(value);
		const raw = value as Record<string, unknown>;
		const over200k = raw.context_over_200k !== undefined ? rates(raw.context_over_200k) : undefined;
		if (raw.tiers !== undefined) {
			if (!Array.isArray(raw.tiers)) return null;
			base.tiers = raw.tiers.map(parseTier).sort((a, b) => a.inputTokensAbove - b.inputTokensAbove);
			if (base.tiers.some((t, i) => i > 0 && t.inputTokensAbove === base.tiers![i - 1]!.inputTokensAbove)) return null;
		} else if (over200k) base.tiers = [{ ...over200k, inputTokensAbove: 200000 }];
		if (!base.tiers?.length) delete base.tiers;
		return base;
	} catch {
		return null;
	}
}
function commonCost(costs: (ModelCost | null)[]): ModelCost | null {
	const valid = costs.filter((c): c is ModelCost => c !== null);
	const paid = valid.filter((c) => [c, ...(c.tiers ?? [])].some((r) => r.input || r.output || r.cacheRead || r.cacheWrite));
	if (!paid.length && valid.length !== costs.length) return null;
	const votes = new Map<string, { cost: ModelCost; count: number }>();
	for (const cost of paid.length ? paid : valid) {
		const key = JSON.stringify(cost);
		const vote = votes.get(key) ?? votes.set(key, { cost, count: 0 }).get(key)!;
		vote.count++;
	}
	const [top, second] = [...votes.values()].sort((a, b) => b.count - a.count);
	return top && top.count > (second?.count ?? 0) ? top.cost : null;
}
/** Index only model names. Equal display names connect different advertised model IDs. */
export function modelsDevPrices(value: unknown): Prices {
	if (!object(value)) throw new Error("Invalid catalog");
	const byDisplayName = new Map<string, (ModelCost | null)[]>();
	const modelNames = new Map<string, Set<string>>();
	for (const data of Object.values(value)) {
		if (!object(data) || !object(data.models)) throw new Error("Invalid provider");
		for (const [id, row] of Object.entries(data.models)) {
			if (!object(row) || row.id !== id || typeof row.name !== "string" || !row.name) throw new Error("Invalid model");
			const name = magpieModelName(id);
			if (!name) continue;
			(byDisplayName.get(row.name) ?? byDisplayName.set(row.name, []).get(row.name)!).push(catalogCost(row.cost));
			(modelNames.get(name) ?? modelNames.set(name, new Set()).get(name)!).add(row.name);
		}
	}
	const prices: Prices = Object.create(null);
	for (const [name, displays] of modelNames) prices[name] = commonCost([...displays].flatMap((d) => byDisplayName.get(d)!));
	return prices;
}
function resolver(prices: Prices): CatalogPricingResolver {
	return (id) => {
		for (const name of magpiePricingNames(id)) {
			if (!Object.hasOwn(prices, name)) continue;
			const cost = prices[name];
			return cost ? { ...structuredClone(cost), magpiePricing: "estimate" } : { ...UNAVAILABLE_COST };
		}
		return undefined;
	};
}
export const createModelsDevPricingResolver = (value: unknown): CatalogPricingResolver => resolver(modelsDevPrices(value));

const toRawTier = (t: unknown) =>
	object(t)
		? {
				input: t.input,
				output: t.output,
				cache_read: t.cacheRead,
				cache_write: t.cacheWrite,
				tier: { type: "context", size: t.inputTokensAbove },
			}
		: null;
const validFetchedAt = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= Date.now();
function snapshot(value: unknown): Snapshot {
	if (!object(value) || value.version !== 2 || !validFetchedAt(value.fetchedAt) || !object(value.prices))
		throw new Error("Invalid snapshot");
	const prices: Prices = Object.create(null);
	for (const [name, cost] of Object.entries(value.prices)) {
		if (magpieModelName(name) !== name) throw new Error("Invalid name");
		if (cost === null) {
			prices[name] = null;
			continue;
		}
		if (!object(cost)) throw new Error("Invalid cost");
		const tiers = cost.tiers === undefined ? undefined : Array.isArray(cost.tiers) ? cost.tiers.map(toRawTier) : null;
		const [input, output, cache_read, cache_write] = [rate(cost.input), rate(cost.output), rate(cost.cacheRead), rate(cost.cacheWrite)];
		const normalized = catalogCost({ input, output, cache_read, cache_write, ...(tiers !== undefined ? { tiers } : {}) });
		if (!normalized) throw new Error("Invalid tier cost");
		prices[name] = normalized;
	}
	return { version: 2, fetchedAt: value.fetchedAt, prices };
}
async function withFile<T>(path: string, flags: string, mode: number | undefined, fn: (file: FileHandle) => Promise<T>): Promise<T> {
	const file = await open(path, flags, mode);
	try {
		return await fn(file);
	} finally {
		await file.close();
	}
}
/** Fetch and validate the public catalog, then save its prices for later loads. */
async function fetchPrices(path: string, signal?: AbortSignal): Promise<Prices> {
	const bounded = AbortSignal.any([AbortSignal.timeout(PRICING_TIMEOUT_MS), ...(signal ? [signal] : [])]);
	const res = await abortable(fetch(MODELS_DEV_URL, { signal: bounded, redirect: "error", credentials: "omit" }), bounded);
	if (!res.ok) throw new Error("Price source unavailable");
	const onTooLarge = () => new Error("Catalog too large");
	const base = { maxBytes: PRICING_MAX_BYTES, signal: bounded, overflow: "reject" as const, onTooLarge };
	const bytes = await readBoundedBytes(res, { ...base, onMissingBody: () => new Error("Missing catalog body") });
	const prices = modelsDevPrices(JSON.parse(bytes.toString("utf8")));
	if (!Object.keys(prices).length) throw new Error("Empty price catalog");
	bounded.throwIfAborted();
	const tmp = `${path}.${randomUUID()}.tmp`;
	try {
		await mkdir(dirname(path), { recursive: true });
		await withFile(tmp, "wx", 0o600, (file) => file.writeFile(JSON.stringify({ version: 2, fetchedAt: Date.now(), prices })));
		signal?.throwIfAborted();
		await rename(tmp, path);
	} catch {
		/* Persistence is best effort. */
	} finally {
		await unlink(tmp).catch(() => {});
	}
	return prices;
}

const PRICE_REFRESHES_STATE_KEY = "magpie.priceRefreshes";
/** Running background refreshes by cache path (module default when no AgentHostContext is passed). They never reject. */
export const pricingRefreshes = new Map<string, Promise<void>>();

export function getPricingRefreshes(host?: AgentHostContext): Map<string, Promise<void>> {
	return host
		? host.getOrCreateState(PRICE_REFRESHES_STATE_KEY, () => new Map<string, Promise<void>>())
		: pricingRefreshes;
}

function refreshPrices(path: string, host?: AgentHostContext): void {
	const refreshes = getPricingRefreshes(host);
	if (refreshes.has(path)) return;
	// A failed refresh leaves the stale cache in place, so the next load retries.
	refreshes.set(
		path,
		fetchPrices(path)
			.then(
				() => {},
				() => {},
			)
			.finally(() => refreshes.delete(path)),
	);
}

/** Optional unauthenticated lookup; caller cancellation is distinct from pricing source failure. A stale cache never waits for the network. */
export async function loadModelsDevPricing(
	signal?: AbortSignal,
	agentDir = getAgentDir(),
	host?: AgentHostContext,
): Promise<CatalogPricingResolver | undefined> {
	signal?.throwIfAborted();
	const path = join(agentDir, "magpie-prices.json");
	let cached: Snapshot | undefined;
	try {
		cached = await withFile(path, "r", undefined, async (file) => {
			if ((await file.stat()).size > PRICING_MAX_BYTES) throw new Error("Cache too large");
			return snapshot(JSON.parse(await file.readFile("utf8")));
		});
	} catch {
		/* Missing or corrupt cache is optional. */
	}
	signal?.throwIfAborted();
	if (cached) {
		if (Date.now() - cached.fetchedAt >= PRICING_TTL_MS) refreshPrices(path, host);
		return resolver(cached.prices);
	}
	try {
		const prices = await fetchPrices(path, signal);
		signal?.throwIfAborted();
		return resolver(prices);
	} catch {
		signal?.throwIfAborted();
		return undefined;
	}
}
