import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseMagpieGatewayOrigin } from "./gateway-url.ts";
import { isRecord as object, abortable as raceAbort, readBoundedBytes } from "./http-stream.ts";
import type { MagpieModel } from "./model-aliases.ts";

export type MagpieConnection = { origin: string; apiKey: string };

/** Only fixed local messages and numeric HTTP status codes can cross the tool/UI boundary. */
export class QuotaLookupError extends Error {}

/** An observed retry opportunity, not a guarantee that the next request can run. */
export type QuotaWait = { dueAt: number; providers: string[] };
type QuotaRequest = { sessionId: string; modelIds: string[]; directModel?: string; startedAt: number; errorMessage: string };

export interface QuotaModelRoute {
	id: string;
	group: boolean;
	concrete: boolean;
}

export interface QuotaWindowReading {
	remaining?: number;
	used?: number;
	resetsAt?: number;
	credits?: boolean;
	unlimited?: boolean;
}

export interface QuotaCard {
	provider: string;
	kind: "subscription" | "plan";
	pin?: string;
	info: string;
	windows: unknown[];
}

export interface MagpieQuotaCardsSnapshot {
	cards: QuotaCard[];
	providers: Set<string>;
	fetchedAt: number;
}

export interface MagpieQuotaAccount {
	provider: string;
	on: boolean;
	models: string[];
}

export type MagpieQuotaAccountIndex = Map<string, MagpieQuotaAccount | undefined>;

export interface ProviderQuota {
	provider: string;
	cards: string[];
	partial?: boolean;
}

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CARDS = 4;
const MAX_WINDOWS = 4;
const FAIL_HINT = "check gateway availability, API credentials, and sharing permissions";
const CAP_RE = /\bpast its (\d+(?:\.\d+)?)% cap\b/i;
const RFC3339_RE =
	/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const EXCLUDED_RE = [
	/\b(?:billing|payment|insufficient quota|usage not included|unauthenticated|unauthori[sz]ed|authentication|invalid api key|invalid key|incorrect api key|permission denied)\b/,
	/\b(?:insufficient|not enough|out of|exhausted) (?:credits?|balance|funds)\b|\bcredit balance\b|\b(?:credits?|balance|funds) (?:exhausted|depleted|too low)\b|\b(?:spending|budget) (?:limit|exceeded|exhausted)\b/,
	/\bcontext (?:length|window|size|limit)\b|\b(?:input|prompt) (?:is )?too long\b|\b(?:input|prompt|token) length\b|\brequest (?:is )?too large\b/,
	/\b(?:input|prompt) token count\b.{0,40}\bexceeds?\b|\bexceed(?:ed|s)? (?:model )?token limit\b/,
	/\bmax(?:imum)? (?:output |completion )?tokens\b|\b(?:output|completion|response) (?:token |length )?(?:limit|budget)\b|\b(?:output|response) (?:is )?too long\b|\btoken limit exceeded\b|\btoo many (?:input |prompt |output )?tokens\b(?! per )/,
];
const INCLUDED_RE = [
	/\b429\b|\brate limit|\btoo many requests\b/,
	/\b(?:usage|quota|allowance)\b[^.\n]{0,80}\b(?:exhausted|exceeded|reached|used up|depleted|spent)\b/,
	/\b(?:exceeded|exhausted|reached|hit|used up|out of|ran out of)\b[^.\n]{0,60}\b(?:usage|quota|allowance)\b/,
	/\bno (?:remaining )?(?:quota|allowance)\b/,
];

const explicitCap = (msg: string) => {
	const c = Number(msg.match(CAP_RE)?.[1]);
	return c > 0 && c <= 100 ? c : undefined;
};
export function isMagpieQuotaError(message: string): boolean {
	const text = message.toLowerCase().replace(/[_-]/g, " ");
	return !EXCLUDED_RE.some((re) => re.test(text)) && (explicitCap(text) !== undefined || INCLUDED_RE.some((re) => re.test(text)));
}

const cancelled = () => new DOMException("Magpie quota lookup cancelled.", "AbortError");
const checkCancelled = (s?: AbortSignal) => {
	if (s?.aborted) throw cancelled();
};

function resolvedConnection(baseUrl: string, apiKey: string): MagpieConnection {
	const parsed = parseMagpieGatewayOrigin(baseUrl, { allowV1: true });
	if (!parsed.ok) throw new QuotaLookupError("Magpie gateway configuration is invalid; check /login magpie.");
	return { origin: parsed.origin, apiKey };
}

export async function magpieConnection(
	ctx: ExtensionContext,
	model = ctx.model,
	signal?: AbortSignal,
): Promise<MagpieConnection> {
	checkCancelled(signal);
	if (model?.provider !== "magpie") throw new Error("Select the original Magpie model before resuming.");
	// Runtime auth or a saved login can supersede the selected model's stale baseUrl.
	const request = ctx.modelRegistry.getApiKeyAndHeaders(model).catch(() => undefined);
	const auth = await (signal ? raceAbort(request, signal, cancelled) : request);
	if (!auth?.ok || !auth.apiKey) throw new QuotaLookupError("Magpie credentials are unavailable; check /login magpie.");
	return resolvedConnection(auth.baseUrl ?? model.baseUrl, auth.apiKey);
}

/** Without a catalog, only Pi's provider resolver can supply both halves of the connection. */
export async function magpieProviderConnection(ctx: ExtensionContext, signal?: AbortSignal): Promise<MagpieConnection> {
	checkCancelled(signal);
	const request = ctx.modelRegistry.getProviderAuth("magpie").catch(() => undefined);
	const auth = (await (signal ? raceAbort(request, signal, cancelled) : request))?.auth;
	if (!auth?.baseUrl || !auth.apiKey) {
		throw new QuotaLookupError("Magpie connection unavailable. Check /login magpie and run /magpie-refresh.");
	}
	return resolvedConnection(auth.baseUrl, auth.apiKey);
}

export function validQuotaId(value: unknown): value is string {
	return typeof value === "string" && /^[\p{L}\p{N}._:+@-]+(?:\/[\p{L}\p{N}._:+@-]+)*$/u.test(value);
}

/** Only the catalog can establish a shortened route. Owners and final model names are insufficient. */
export function quotaModelRoute(model: MagpieModel): QuotaModelRoute {
	const { id, magpieAliasTarget: target, magpieRoute: metadata } = model;
	const group = Boolean(
		metadata?.group ||
			[id, target, metadata?.canonicalId].some((value) => typeof value === "string" && /^(?:auto|group)\//.test(value)),
	);
	const route = target !== undefined ? target : (metadata?.canonicalId ?? id);
	if (!validQuotaId(route) || (target !== undefined && metadata && target !== metadata.canonicalId)) {
		return { id, group, concrete: false };
	}
	return { id: route, group, concrete: !group && route.includes("/") };
}

function connectionOrigin(c: MagpieConnection): string {
	const parsed = parseMagpieGatewayOrigin(c.origin, { allowV1: false });
	if (!parsed.ok || typeof c.apiKey !== "string" || !c.apiKey.trim() || /[\r\n]/.test(c.apiKey)) {
		throw new QuotaLookupError("Invalid Magpie connection; check the gateway origin and API credentials.");
	}
	return parsed.origin;
}

async function withChildAbort<T>(
	signal: AbortSignal | undefined,
	fn: (c: AbortController) => Promise<T>,
	timeoutMs?: number,
): Promise<T> {
	const c = new AbortController();
	const abort = () => c.abort();
	signal?.addEventListener("abort", abort, { once: true });
	const timer = timeoutMs ? setTimeout(abort, timeoutMs) : undefined;
	try {
		return await fn(c);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		c.abort();
	}
}

async function getJSON(
	conn: MagpieConnection,
	path: string,
	endpoint: "quotas" | "route" | "accounts",
	parent?: AbortSignal,
): Promise<unknown> {
	checkCancelled(parent);
	let res: Response | undefined;
	let failure = `request failed; ${FAIL_HINT}`;
	return withChildAbort(
		parent,
		async ({ signal }) => {
			try {
				const headers = { Authorization: `Bearer ${conn.apiKey}`, Accept: "application/json" };
				const init: RequestInit = { method: "GET", headers, signal, redirect: "error", cache: "no-store", credentials: "omit" };
				res = await raceAbort(fetch(`${conn.origin}${path}`, init), signal, cancelled);
				if (!res.ok) {
					if (Number.isInteger(res.status)) failure = `request failed (HTTP ${res.status}); ${FAIL_HINT}`;
					throw new Error();
				}
				failure = "returned an invalid response; check gateway compatibility";
				const onTooLarge = () => ((failure = "response exceeds 1 MiB; check gateway compatibility"), new Error());
				const base = { maxBytes: MAX_BODY_BYTES, signal, overflow: "reject" as const, onTooLarge };
				const bytes = await readBoundedBytes(res, { ...base, onMissingBody: () => new Error(), makeAbortError: cancelled });
				checkCancelled(parent);
				return JSON.parse(bytes.toString("utf8"));
			} catch {
				checkCancelled(parent);
				if (signal.aborted) throw new QuotaLookupError(`Magpie ${endpoint} request timed out after 15 seconds.`);
				// Neither transport errors nor response bodies are safe to put in a footer or tool result.
				throw new QuotaLookupError(`Magpie ${endpoint} ${failure}.`);
			} finally {
				if (res?.body && !res.body.locked) void res.body.cancel().catch(() => {});
			}
		},
		REQUEST_TIMEOUT_MS,
	);
}

function timestamp(v: unknown): number | undefined {
	if (typeof v !== "string" || !RFC3339_RE.test(v)) return undefined;
	const at = Date.parse(v);
	return Number.isFinite(at) && new Date(`${v.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === v.slice(0, 10) ? at : undefined;
}
const failedStatus = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 400 && v <= 599;
const providerId = (v: unknown): v is string =>
	typeof v === "string" && v.length > 0 && v === v.trim() && !/[\u0000-\u001f\u007f]/.test(v) && v.split("/").every((p) => p.length > 0);

export function providerFor(model: string | undefined, providers: ReadonlySet<string>): string | undefined {
	if (!model) return undefined;
	// Include even unusable/balance cards in prefix selection: a parent's card
	// must not stand in for a more specific remote provider's missing reading.
	for (let end = model.lastIndexOf("/", model.length - 2); end > 0; end = model.lastIndexOf("/", end - 1)) {
		const prefix = model.slice(0, end);
		if (providers.has(prefix)) return prefix;
	}
	return undefined;
}

function quotaCards(quotas: unknown) {
	if (!object(quotas) || quotas.object !== "list" || !Array.isArray(quotas.data)) {
		throw new QuotaLookupError("Magpie quotas returned an invalid list; check gateway compatibility.");
	}
	const cards = quotas.data.filter(object);
	const providers = new Set(cards.flatMap((card) => (providerId(card.provider) ? [card.provider] : [])));
	return { cards, providers };
}

function triedModels(value: unknown, req: QuotaRequest): string[] | undefined {
	if (!object(value) || value.session !== req.sessionId || !object(value.route)) return undefined;
	const r = value.route;
	const time = timestamp(r.time);
	const bad =
		r.done !== true ||
		!failedStatus(r.status) ||
		(r.kind !== undefined && r.kind !== "") ||
		typeof r.asked !== "string" ||
		!req.modelIds.includes(r.asked) ||
		!Number.isFinite(req.startedAt) ||
		time === undefined ||
		time < req.startedAt - 1000;
	if (bad || !Array.isArray(r.tries) || !r.tries.length) return undefined;
	const isQuotaTry = (a: unknown): a is Record<string, unknown> & { model: string } =>
		object(a) &&
		a.done === true &&
		failedStatus(a.status) &&
		typeof a.model === "string" &&
		(a.fail === "quota" || a.fail === "rate" || ((a.fail === undefined || a.fail === "") && a.status === 429));
	return r.tries.filter(isQuotaTry).map((a) => a.model);
}

function percentageWindow(w: Record<string, unknown>): w is Record<string, unknown> & { used?: number; remaining?: number } {
	if ((w.unlimited !== undefined && w.unlimited !== false) || (w.text !== undefined && w.text !== false) || w.balance !== undefined) {
		return false;
	}
	for (const f of ["used", "remaining"] as const) {
		if (w[f] !== undefined && (typeof w[f] !== "number" || !Number.isFinite(w[f]))) return false;
	}
	return true;
}

function exhausted(w: Record<string, unknown>, threshold: number): boolean {
	if (!percentageWindow(w) || (typeof w.used === "number" && w.used < 0)) return false;
	return (typeof w.used === "number" && w.used >= threshold) || (typeof w.remaining === "number" && w.remaining <= 100 - threshold);
}

export function quotaWindowReading(window: unknown, now: number): QuotaWindowReading | undefined {
	// Magpie fills unread windows with 100% after a reset. Separate lanes and side allowances don't govern model usage.
	if (!object(window) || window.stale || window.notReadSince !== undefined || window.lane || window.aside || window.apart) {
		return undefined;
	}
	const resetsAt = timestamp(window.resetsAt);
	if (window.resetsAt !== undefined && (resetsAt === undefined || resetsAt <= now)) return undefined;
	if (window.unlimited === true && (window.text === undefined || window.text === false) && window.balance === undefined) {
		return { unlimited: true, resetsAt };
	}
	if (!percentageWindow(window)) return undefined;
	const { remaining, used } = window;
	if (
		(remaining === undefined && used === undefined) ||
		(remaining !== undefined && (remaining < 0 || remaining > 100)) ||
		(used !== undefined && (used < 0 || (used > 100 && remaining !== 0))) ||
		(remaining !== undefined && used !== undefined && Math.abs(remaining - Math.max(0, 100 - used)) > 1e-6)
	) {
		return undefined;
	}
	return { remaining, used, resetsAt, credits: window.credits === true };
}

function describeWindow(window: unknown, now: number): string | undefined {
	const reading = quotaWindowReading(window, now);
	if (!reading || reading.unlimited) return undefined;
	const { remaining, used, resetsAt, credits } = reading;
	const readings: string[] = [];
	if (remaining !== undefined) readings.push(`${remaining}% remaining`);
	if (used !== undefined) readings.push(`${used}% used`);
	readings.push(resetsAt === undefined ? "reset unknown" : `resets ${new Date(resetsAt).toISOString()}`);
	if (credits) readings.push("may spend other credits after exhaustion");
	return readings.join(", ");
}

// Only local cards have a pin in this gateway's account namespace. It is a join key, never a display label.
function localPin(provider: string, row: Record<string, unknown>): string | undefined {
	if (row.from !== undefined && row.from !== "") return undefined;
	if (!/^[\p{L}\p{N}._-]+$/u.test(provider) || typeof row.pin !== "string" || !row.pin.startsWith(`${provider}/`)) return undefined;
	return /^[^/\s\p{C}]+$/u.test(row.pin.slice(provider.length + 1)) ? row.pin : undefined;
}

/** Retain all provider prefixes, including those offering only a balance, for longest-prefix matching. */
export async function fetchMagpieQuotaCards(
	connection: MagpieConnection,
	signal?: AbortSignal,
): Promise<MagpieQuotaCardsSnapshot> {
	const scoped = { origin: connectionOrigin(connection), apiKey: connection.apiKey };
	const { cards, providers } = quotaCards(await getJSON(scoped, "/v1/magpie/quotas", "quotas", signal));
	checkCancelled(signal);
	const fetchedAt = Date.now();
	const subscriptions: QuotaCard[] = [];
	for (const card of cards) {
		const { provider, kind } = card;
		if (!providerId(provider) || (kind !== "subscription" && kind !== "plan")) continue;
		const pin = localPin(provider, card);
		const asOf = timestamp(card.asOf);
		const readAt = timestamp(card.readAt);
		if (
			card.stale ||
			card.error ||
			card.readError ||
			!Array.isArray(card.windows) ||
			!card.windows.length ||
			(card.asOf !== undefined && (asOf === undefined || asOf > fetchedAt)) ||
			(card.readAt !== undefined && (readAt === undefined || readAt > fetchedAt))
		) {
			subscriptions.push({ provider, kind, pin, info: card.stale ? " (stale)" : " (reading unavailable)", windows: [] });
			continue;
		}
		// The underlying reading can predate the cached card. Show only normalized timestamps.
		const observed = readAt ?? asOf;
		const cached = asOf !== undefined || card.readDeferred || card.readWhenAsked;
		const info: string[] = [];
		if (cached) info.push("cached");
		if (observed !== undefined) info.push(`read ${new Date(observed).toISOString()}`);
		else if (cached) info.push("reading time unknown");
		subscriptions.push({ provider, kind, pin, info: info.length ? ` (${info.join(", ")})` : "", windows: card.windows });
	}
	return { cards: subscriptions, providers, fetchedAt };
}

/** Optional /quota evidence only. Duplicated pins cannot identify an account, even if one row looks valid. */
export async function fetchMagpieQuotaAccounts(
	connection: MagpieConnection,
	signal?: AbortSignal,
): Promise<MagpieQuotaAccountIndex> {
	const scoped = { origin: connectionOrigin(connection), apiKey: connection.apiKey };
	const list = await getJSON(scoped, "/v1/magpie/accounts?models=1", "accounts", signal);
	checkCancelled(signal);
	if (!object(list) || list.object !== "list" || !Array.isArray(list.data)) {
		throw new QuotaLookupError("Magpie accounts returned an invalid list. Check gateway compatibility.");
	}
	const accounts: MagpieQuotaAccountIndex = new Map();
	for (const row of list.data) {
		if (!object(row) || typeof row.pin !== "string") continue;
		const { provider, pin, kind, on, models } = row;
		if (accounts.has(pin) || !providerId(provider) || localPin(provider, row) !== pin) {
			accounts.set(pin, undefined);
		} else if (on === false) {
			accounts.set(pin, { provider, on, models: [] });
		} else if (on === true && (kind === "account" || kind === "key") && Array.isArray(models) && models.every(validQuotaId)) {
			accounts.set(pin, { provider, on, models });
		} else {
			accounts.set(pin, undefined);
		}
	}
	return accounts;
}

/** Only return anonymous readings for the requested concrete routes. Never consult the last session route. */
export async function queryMagpieQuotas(
	connection: MagpieConnection,
	routes: readonly string[],
	signal?: AbortSignal,
): Promise<Map<string, ProviderQuota>> {
	const { cards, providers, fetchedAt } = await fetchMagpieQuotaCards(connection, signal);
	const matched = new Map<string, ProviderQuota>();
	const result = new Map<string, ProviderQuota>();
	for (const route of routes) {
		const provider = providerFor(route, providers);
		if (!provider) continue;
		const quota = matched.get(provider) ?? { provider, cards: [] };
		matched.set(provider, quota);
		result.set(route, quota);
	}
	for (const card of cards) {
		const quota = matched.get(card.provider);
		if (!quota) continue;
		// Bound output per provider without letting failed or malformed rows crowd out usable readings.
		if (!card.windows.length || quota.cards.length >= MAX_CARDS) {
			quota.partial = true;
			continue;
		}
		const readings: string[] = [];
		for (const window of card.windows) {
			if (readings.length >= MAX_WINDOWS) {
				quota.partial = true;
				break;
			}
			const reading = describeWindow(window, fetchedAt);
			if (reading) readings.push(reading);
			else quota.partial = true;
		}
		if (readings.length) quota.cards.push(`card ${quota.cards.length + 1}${card.info} [${readings.join(" / ")}]`);
	}
	return result;
}

/** Fetch fresh public observations only after a quota-like failure; never infers providers or guesses resets. */
export async function queryMagpieQuotaWait(
	conn: MagpieConnection,
	request: QuotaRequest,
	signal?: AbortSignal,
): Promise<QuotaWait | undefined> {
	checkCancelled(signal);
	if (!isMagpieQuotaError(request.errorMessage)) return undefined;
	const scoped = { origin: connectionOrigin(conn), apiKey: conn.apiKey };
	return withChildAbort(signal, async (c) => {
		const routePath = `/v1/magpie/route?session=${encodeURIComponent(request.sessionId)}`;
		const routeReq = getJSON(scoped, routePath, "route", c.signal).then(
			(value) => ({ value, error: undefined }),
			(error: Error) => ({ value: undefined, error }),
		);
		const [quotas, route] = await Promise.all([getJSON(scoped, "/v1/magpie/quotas", "quotas", c.signal), routeReq]);
		checkCancelled(signal);
		const { cards, providers } = quotaCards(quotas);
		const directProvider = providerFor(request.directModel, providers);
		if (route.error && !directProvider) throw route.error;
		const models = triedModels(route.value, request);
		const rawMatched = models === undefined ? [directProvider] : models.map((m) => providerFor(m, providers));
		const matched = new Set(rawMatched.filter((p): p is string => Boolean(p)));
		const [threshold, now] = [explicitCap(request.errorMessage) ?? 100, Date.now()];
		let dueAt = Infinity;
		const exhaustedProviders = new Set<string>();
		for (const card of cards) {
			const eligible = providerId(card.provider) && matched.has(card.provider) && ["subscription", "plan"].includes(card.kind as string);
			if (!eligible || !Array.isArray(card.windows)) continue;
			for (const w of card.windows) {
				const reset = object(w) && exhausted(w, threshold) ? timestamp(w.resetsAt) : undefined;
				if (reset === undefined || reset <= now) continue;
				dueAt = Math.min(dueAt, reset);
				exhaustedProviders.add(card.provider as string);
			}
		}
		return Number.isFinite(dueAt) ? { dueAt, providers: [...exhaustedProviders] } : undefined;
	});
}
