import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentHostContext } from "../host-context.ts";
import type { MagpieModel } from "./model-aliases.ts";
import {
	fetchMagpieQuotaCards,
	magpieConnection,
	type ProviderQuota,
	providerFor,
	type QuotaCard,
	QuotaLookupError,
	queryMagpieQuotas,
	quotaModelRoute,
	quotaWindowReading,
	validQuotaId,
} from "./quota.ts";

export interface ForemanWorkerRef {
	provider: string;
	modelId: string;
}

export interface ForemanPoolState {
	workers: readonly ForemanWorkerRef[];
	thinking?: string;
	arena?: true;
}

export interface ForemanQuotaSlotStatus {
	slot: number;
	canonicalId?: string;
	providerGroup?: string;
	status: "available" | "exhausted" | "unknown";
}

export type ForemanQuotaFetcher = (params: {
	sessionId: string;
	pool: ForemanPoolState;
	ctx: ExtensionContext;
	signal: AbortSignal;
}) => Promise<readonly ForemanQuotaSlotStatus[]>;

const FOREMAN_STATE_KEY = "orchestration.foreman";
export const MAGPIE_FOREMAN_QUOTA_STATE_KEY = "magpie.foremanQuota";

export function readForemanPool(ctx: ExtensionContext, host?: AgentHostContext): ForemanPoolState | undefined {
	const id = ctx.sessionManager.getSessionId();
	if (!id || !host) return undefined;
	if (!host.sessionModes.has(id, "foreman")) return undefined;
	const registry = host.getState<Map<string, ForemanPoolState>>(FOREMAN_STATE_KEY);
	if (!(registry instanceof Map)) return undefined;
	const pool = registry.get(id);
	if (!pool || !Array.isArray(pool.workers) || !pool.workers.length) return undefined;
	if (pool.thinking !== undefined && typeof pool.thinking !== "string") return undefined;
	for (const worker of pool.workers) {
		if (typeof worker?.provider !== "string" || typeof worker.modelId !== "string") return undefined;
	}
	return pool;
}

type Candidate = { issue: string } | { route: string; model: MagpieModel };

function candidate(ctx: ExtensionContext, worker: ForemanWorkerRef, offline: boolean): Candidate {
	if (worker.provider !== "magpie") return { issue: "non-Magpie model" };
	if (offline) return { issue: "Pi is offline" };
	let model: MagpieModel | undefined;
	try {
		model = ctx.modelRegistry.find("magpie", worker.modelId) as MagpieModel | undefined;
	} catch {
		return { issue: "catalog unavailable" };
	}
	if (model?.provider !== "magpie" || model.id !== worker.modelId) return { issue: "model missing from catalog" };
	const route = quotaModelRoute(model);
	if (route.group) return { issue: "automatic or group route" };
	if (!route.concrete) return { issue: "no proven concrete route" };
	return { route: route.id, model };
}

function cardAvailability(card: QuotaCard, now: number): "available" | "exhausted" | "unknown" {
	if (!card.windows.length) return "unknown";
	let validCount = 0;
	for (const raw of card.windows) {
		const reading = quotaWindowReading(raw, now);
		if (!reading) continue;
		validCount++;
		if (
			!reading.unlimited &&
			((reading.remaining !== undefined && reading.remaining <= 0) || (reading.used !== undefined && reading.used >= 100))
		) {
			return "exhausted";
		}
	}
	return validCount > 0 ? "available" : "unknown";
}

function providerAvailability(cards: readonly QuotaCard[], provider: string, now: number): "available" | "exhausted" | "unknown" {
	const matching = cards.filter((c) => c.provider === provider);
	if (!matching.length) return "unknown";
	let allExhausted = true;
	for (const card of matching) {
		const status = cardAvailability(card, now);
		if (status === "available") return "available";
		if (status !== "exhausted") allExhausted = false;
	}
	return allExhausted ? "exhausted" : "unknown";
}

/** Structured slot availability fetcher for orchestration's Foreman mode (never fetches account listings). */
export async function fetchForemanQuotaSlots(params: {
	sessionId: string;
	pool: ForemanPoolState;
	ctx: ExtensionContext;
	signal?: AbortSignal;
	offline?: boolean;
}): Promise<readonly ForemanQuotaSlotStatus[]> {
	const { pool, ctx, offline = false } = params;
	const signal = AbortSignal.any([...(params.signal ? [params.signal] : []), ...(ctx.signal ? [ctx.signal] : [])]);
	const workers = Array.isArray(pool.workers) ? pool.workers : [];
	const candidates = workers.map((worker, index) => {
		const slot = index + 1;
		if (!validQuotaId(worker?.provider) || !validQuotaId(worker?.modelId)) {
			return { slot, issue: "unsupported identifier" as const };
		}
		return { slot, ...candidate(ctx, worker, offline) };
	});
	const concrete = candidates.filter((item): item is { slot: number; route: string; model: MagpieModel } => "route" in item);
	if (!concrete.length || signal.aborted) {
		return candidates.map((item) => ({
			slot: item.slot,
			...("route" in item ? { canonicalId: item.route } : {}),
			status: "unknown" as const,
		}));
	}
	try {
		const connection = await magpieConnection(ctx, concrete[0]!.model, signal);
		const snapshot = await fetchMagpieQuotaCards(connection, signal);
		if (signal.aborted) {
			return candidates.map((item) => ({
				slot: item.slot,
				...("route" in item ? { canonicalId: item.route } : {}),
				status: "unknown" as const,
			}));
		}
		const statusByProvider = new Map<string, "available" | "exhausted" | "unknown">();
		return candidates.map((item): ForemanQuotaSlotStatus => {
			if (!("route" in item)) return { slot: item.slot, status: "unknown" };
			const providerGroup = providerFor(item.route, snapshot.providers);
			if (!providerGroup) return { slot: item.slot, canonicalId: item.route, status: "unknown" };
			let status = statusByProvider.get(providerGroup);
			if (!status) {
				status = providerAvailability(snapshot.cards, providerGroup, snapshot.fetchedAt);
				statusByProvider.set(providerGroup, status);
			}
			return { slot: item.slot, canonicalId: item.route, providerGroup, status };
		});
	} catch {
		return candidates.map((item) => ({
			slot: item.slot,
			...("route" in item ? { canonicalId: item.route } : {}),
			status: "unknown" as const,
		}));
	}
}

export async function foremanQuota(
	ctx: ExtensionContext,
	toolSignal: AbortSignal | undefined,
	offline: boolean,
	host?: AgentHostContext,
): Promise<string> {
	const pool = readForemanPool(ctx, host);
	const workers = pool?.workers;
	if (!workers) return "Foreman is not active with a valid worker pool in this session. Configure /foreman first.";
	const signal = AbortSignal.any([...(toolSignal ? [toolSignal] : []), ...(ctx.signal ? [ctx.signal] : [])]);
	const cancelled = "Magpie quota lookup cancelled.";
	const changed = "Foreman candidates changed during the lookup. Request a new reading.";
	if (signal.aborted) return cancelled;
	const candidates = workers.map((worker, index): Candidate & { label: string } => {
		if (!validQuotaId(worker.provider) || !validQuotaId(worker.modelId)) {
			return { label: `${index + 1}. [identifier withheld]`, issue: "unsupported identifier" };
		}
		return { label: `${index + 1}. ${worker.provider}/${worker.modelId}`, ...candidate(ctx, worker, offline) };
	});
	const concrete = candidates.filter((item): item is { label: string; route: string; model: MagpieModel } => "route" in item);
	let quotas = new Map<string, ProviderQuota>();
	let failure: string | undefined;
	if (concrete.length) {
		try {
			const connection = await magpieConnection(ctx, concrete[0]!.model, signal);
			if (readForemanPool(ctx, host)?.workers !== workers) return changed;
			quotas = await queryMagpieQuotas(
				connection,
				concrete.map((item) => item.route),
				signal,
			);
		} catch (error) {
			failure = error instanceof QuotaLookupError ? error.message : "Magpie lookup failed. Check the gateway and /login magpie.";
		}
		if (signal.aborted) return cancelled;
		if (readForemanPool(ctx, host)?.workers !== workers) return changed;
	}
	const seen = new Map<string, number>();
	const lines = candidates.map((item, index) => {
		const { label } = item;
		if ("issue" in item) return `${label} — unknown (${item.issue})`;
		const quota = quotas.get(item.route);
		if (!quota) return `${label} — unknown (${failure ? "lookup failed" : "no matching provider"})`;
		const prefix = `${label} — provider ${quota.provider} · `;
		if (!quota.cards.length) return `${prefix}unknown (no current subscription windows)`;
		const first = seen.get(quota.provider);
		if (first) return `${prefix}shared with #${first}`;
		seen.set(quota.provider, index + 1);
		return prefix + quota.cards.join(" · ") + (quota.partial ? " · additional readings unknown or omitted" : "");
	});
	const header =
		"Magpie provider-level subscription quota. Models on the same provider share readings. Availability is not guaranteed. Unknown values and API prices give no quota evidence.";
	return [header, ...(failure ? [failure] : []), ...lines].join("\n");
}
