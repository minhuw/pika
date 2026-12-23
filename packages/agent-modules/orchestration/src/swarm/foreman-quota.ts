import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	type AgentHostContext,
	FOREMAN_QUOTA_STATE_KEY,
	type ForemanPool,
	type ForemanQuotaFetcher,
	type ForemanQuotaSlot,
	getHostForemanPools,
} from "../../../host-context.ts";

export type { ForemanQuotaSlot as ForemanQuota };

export type ForemanCandidate = {
	slot: number;
	id: string;
	verified: boolean;
	group?: string;
};

const identity = (provider: string, modelId: string): string => JSON.stringify([provider, modelId]);

function waitForQuota(response: Promise<readonly ForemanQuotaSlot[]>, signal: AbortSignal): Promise<readonly ForemanQuotaSlot[]> {
	return new Promise((resolve, reject) => {
		const abort = () => resolve([]);
		signal.addEventListener("abort", abort, { once: true });
		response.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
		if (signal.aborted) abort();
	});
}

function queryEventBusQuota(
	pi: ExtensionAPI | undefined,
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<readonly ForemanQuotaSlot[]> | undefined {
	if (!pi?.events) return undefined;
	let response: Promise<readonly ForemanQuotaSlot[]> | undefined;
	pi.events.emit("pi-extensions.foreman-quota", {
		ctx,
		signal,
		respond: (result: Promise<readonly ForemanQuotaSlot[]>) => {
			response = result;
		},
	});
	return response;
}

/**
 * Reads per-slot quota for the session's active Foreman pool via (in order):
 * 1. `host.foremanQuota.fetchQuotaSlots` (typed `AgentHostContext` bridge wired by `pika-node`)
 * 2. `host.getState("magpie.foremanQuota")` (headless module-provided fetcher without cross-module imports)
 * 3. `pi.events` `"pi-extensions.foreman-quota"` compatibility fallback
 *
 * Always overlays `ctx.modelRegistry.getAvailable()` catalog checks so unavailable catalog entries are marked exhausted.
 */
export async function readForemanQuota(
	host: AgentHostContext,
	pi: ExtensionAPI | undefined,
	ctx: ExtensionContext,
	signal: AbortSignal,
): Promise<readonly ForemanQuotaSlot[]> {
	const ctxSignal = (ctx as { signal?: AbortSignal }).signal;
	const cancel = ctxSignal ? AbortSignal.any([signal, ctxSignal]) : signal;
	if (cancel.aborted) return [];

	const sessionId = ctx.sessionManager.getSessionId();
	const pools = getHostForemanPools(host);
	const pool = pools.get(sessionId);
	if (!pool) return [];

	const fetcher: ForemanQuotaFetcher | undefined =
		host.foremanQuota?.fetchQuotaSlots.bind(host.foremanQuota) ?? host.getState<ForemanQuotaFetcher>(FOREMAN_QUOTA_STATE_KEY);

	let response: Promise<readonly ForemanQuotaSlot[]> | undefined;
	if (typeof fetcher === "function") {
		response = Promise.resolve().then(() => fetcher({ sessionId, pool, ctx, signal: cancel }));
	} else {
		response = queryEventBusQuota(pi, ctx, cancel);
	}

	const rows = response ? await waitForQuota(response, cancel) : [];
	if (cancel.aborted || pools.get(sessionId) !== pool) return [];

	const availableList = typeof ctx.modelRegistry?.getAvailable === "function" ? ctx.modelRegistry.getAvailable() : undefined;
	const available = availableList ? new Set(availableList.map((m) => identity(m.provider, m.id))) : undefined;
	const bySlot = new Map(rows.map((row) => [row.slot, row]));

	return pool.workers.map(({ provider, modelId }, i): ForemanQuotaSlot => {
		const slot = i + 1;
		const row = bySlot.get(slot);
		// A missing catalog entry disqualifies just this slot; preserve any actual group/canonical exhaustion.
		if (row?.status === "exhausted") return row;
		if (available && !available.has(identity(provider, modelId))) {
			return { slot, status: "exhausted" };
		}
		return row ?? { slot, status: "unknown" };
	});
}

/** One representative per eligible route, ordered by slot, with shared exhaustion applied across aliases and provider groups. */
export function foremanCandidates(pool: ForemanPool, rows: readonly ForemanQuotaSlot[]): Map<string, ForemanCandidate> {
	const bySlot = new Map(rows.map((row) => [row.slot, row]));
	const exhaustedGroups = new Set<string>();
	const exhaustedRoutes = new Set<string>();
	for (const { slot, status, providerGroup, canonicalId } of rows) {
		const worker = pool.workers[slot - 1];
		if (!worker || status !== "exhausted") continue;
		if (providerGroup) exhaustedGroups.add(providerGroup);
		if (worker.provider === "magpie" && canonicalId) exhaustedRoutes.add(canonicalId);
	}

	const models = new Map<string, ForemanCandidate>();
	for (const [i, { provider, modelId }] of pool.workers.entries()) {
		const slot = i + 1;
		const row = bySlot.get(slot);
		const group = row?.providerGroup;
		if (row?.status === "exhausted" || (group && exhaustedGroups.has(group))) continue;
		const route = provider === "magpie" ? (row?.canonicalId ?? modelId) : modelId;
		if (provider === "magpie" && exhaustedRoutes.has(route)) continue;
		const id = identity(provider, route);
		// Unknown quota stays eligible for providers that never report Magpie quota.
		const verified = row?.status === "available";
		const previous = models.get(id);
		if (previous && (previous.verified || !verified)) continue;
		models.delete(id); // Keep representatives in ascending slot order when replacing an alias.
		models.set(id, { slot, id, verified, ...(group !== undefined ? { group } : {}) });
	}
	return models;
}
