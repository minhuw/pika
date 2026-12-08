import { parseMagpieGatewayOrigin } from "./gateway-url.ts";
import { isRecord as object, abortable as raceAbort, readBoundedBytes } from "./http-stream.ts";

export type MagpieConnection = { origin: string; apiKey: string };
/** An observed retry opportunity, not a guarantee that the next request can run. */
export type QuotaWait = { dueAt: number; providers: string[] };
type QuotaRequest = { sessionId: string; modelIds: string[]; directModel?: string; startedAt: number; errorMessage: string };

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 1024 * 1024;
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
function connectionOrigin(c: MagpieConnection): string {
	const parsed = parseMagpieGatewayOrigin(c.origin, { allowV1: false });
	if (!parsed.ok || typeof c.apiKey !== "string" || !c.apiKey.trim() || /[\r\n]/.test(c.apiKey))
		throw new Error("Invalid Magpie connection; check the gateway origin and API credentials.");
	return parsed.origin;
}
async function withChildAbort<T>(signal: AbortSignal | undefined, fn: (c: AbortController) => Promise<T>, timeoutMs?: number): Promise<T> {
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
async function getJSON(conn: MagpieConnection, path: string, endpoint: "quotas" | "route", parent: AbortSignal): Promise<unknown> {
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
					failure = `request failed (HTTP ${res.status}); ${FAIL_HINT}`;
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
				if (signal.aborted) throw new Error(`Magpie ${endpoint} request timed out after 15 seconds.`);
				throw new Error(`Magpie ${endpoint} ${failure}.`);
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
const providerFor = (model: string | undefined, providers: string[]) =>
	model
		? providers.filter((p) => model.startsWith(`${p}/`) && model.length > p.length + 1).sort((a, b) => b.length - a.length)[0]
		: undefined;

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
function exhausted(w: Record<string, unknown>, threshold: number): boolean {
	if ((w.unlimited !== undefined && w.unlimited !== false) || (w.text !== undefined && w.text !== false) || w.balance !== undefined)
		return false;
	for (const f of ["used", "remaining"] as const)
		if (w[f] !== undefined && (typeof w[f] !== "number" || !Number.isFinite(w[f]))) return false;
	if (typeof w.used === "number" && w.used < 0) return false;
	return (typeof w.used === "number" && w.used >= threshold) || (typeof w.remaining === "number" && w.remaining <= 100 - threshold);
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
		if (!object(quotas) || quotas.object !== "list" || !Array.isArray(quotas.data))
			throw new Error("Magpie quotas returned an invalid list; check gateway compatibility.");
		const cards = quotas.data.filter(object);
		const providers = [...new Set(cards.flatMap((card) => (providerId(card.provider) ? [card.provider] : [])))];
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
