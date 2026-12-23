import type { ApiKeyCredential, Model, Provider, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
	readStoredCredential,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentHostContext } from "../host-context.ts";
import { registerMagpieAutoContinue } from "./auto-continue.ts";
import { emptyMagpieCatalog, type MagpieCatalogs, sharedMagpieCatalogs } from "./catalog.ts";
import { loadModelsDevPricing } from "./catalog-pricing.ts";
import { registerMagpieCompaction } from "./compaction.ts";
import { registerMagpieFast } from "./fast.ts";
import { parseMagpieGatewayOrigin } from "./gateway-url.ts";
import { isRecord as object } from "./http-stream.ts";
import { MAGPIE_SEARCH_SERVER, type MagpieSearchConnection, magpieSearchConfig } from "./mcp.ts";
import * as aliases from "./model-aliases.ts";
import { isOpenAiModelName, magpieModelName } from "./model-identity.ts";
import { selectMagpiePickerModels } from "./model-picker.ts";
import { assertNativeCatalog } from "./models-config.ts";
import { hasConfiguredModelScope } from "./picker-scope.ts";
import { createMagpiePricingResolver, type MagpiePricing, withMagpiePricing } from "./pricing.ts";
import { QuotaLookupError } from "./quota.ts";
import { formatQuotaReportText, loadQuotaReport } from "./quota-report.ts";
import {
	type ForemanPoolState,
	type ForemanQuotaFetcher,
	type ForemanQuotaSlotStatus,
	fetchForemanQuotaSlots,
	foremanQuota,
	MAGPIE_FOREMAN_QUOTA_STATE_KEY,
	readForemanPool,
} from "./quota-tool.ts";
import { createMagpieStreams, type MagpieApi } from "./streams.ts";

export type { MagpieModel } from "./model-aliases.ts";
export {
	fetchMagpieQuotaAccounts,
	fetchMagpieQuotaCards,
	isMagpieQuotaError,
	type MagpieConnection,
	type MagpieQuotaAccount,
	type MagpieQuotaAccountIndex,
	type MagpieQuotaCardsSnapshot,
	magpieConnection,
	magpieProviderConnection,
	type ProviderQuota,
	providerFor,
	type QuotaCard,
	QuotaLookupError,
	type QuotaModelRoute,
	type QuotaWait,
	type QuotaWindowReading,
	queryMagpieQuotas,
	queryMagpieQuotaWait,
	quotaModelRoute,
	quotaWindowReading,
	validQuotaId,
} from "./quota.ts";
export {
	type BuildMagpieQuotaReportParams,
	buildMagpieQuotaReport,
	type FetchMagpieQuotaReportParams,
	fetchMagpieQuotaReport,
	filterQuotaReport,
	formatQuotaReportText,
	loadQuotaReport,
	type QuotaCardReport,
	type QuotaGroup,
	type QuotaReport,
	type QuotaWindow,
} from "./quota-report.ts";
export {
	type ForemanPoolState,
	type ForemanQuotaFetcher,
	type ForemanQuotaSlotStatus,
	type ForemanWorkerRef,
	fetchForemanQuotaSlots,
	foremanQuota,
	MAGPIE_FOREMAN_QUOTA_STATE_KEY,
} from "./quota-tool.ts";

export const DISCOVERY_TIMEOUT_MS = 3000;
type Config = { origin: string; apiKey?: string };
type ApiKeyAuth = NonNullable<Provider<MagpieApi>["auth"]["apiKey"]>;

const CLAUDE_VER_RE =
	/(?:^|[^a-z0-9])(?:claude-)?(?:opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2}))?(?:[^0-9]|$)|claude-(\d+)(?:[-.](\d))?-(?:opus|sonnet|haiku)/;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const isLoopbackHost = (host: string) => host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
export const isPlainRemote = (origin: string) => {
	const u = new URL(origin);
	return u.protocol === "http:" && !isLoopbackHost(u.hostname);
};
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const limit = (v: unknown, fallback: number) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : fallback);

const ENDPOINT_APIS = {
	"/v1/chat/completions": "openai-completions",
	"/v1/responses": "openai-responses",
	"/v1/messages": "anthropic-messages",
} as const satisfies Record<string, MagpieApi>;

/** The vendor's own API when the gateway relays it untranslated, else Chat, Responses, then Messages. */
function nativeApi(endpoints: string[], vendor?: keyof typeof ENDPOINT_APIS): MagpieApi {
	const order = [...(vendor ? [vendor] : []), "/v1/chat/completions", "/v1/responses", "/v1/messages"] as const;
	const endpoint = order.find((path) => endpoints.includes(path));
	return endpoint ? ENDPOINT_APIS[endpoint] : "openai-completions";
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
	const parsed = parseMagpieGatewayOrigin(env.MAGPIE_BASE_URL ?? "http://127.0.0.1:3425", { allowV1: true });
	if (!parsed.ok)
		throw new Error(
			parsed.reason === "invalid-url"
				? "MAGPIE_BASE_URL must be an HTTP(S) gateway origin."
				: "MAGPIE_BASE_URL must be an HTTP(S) origin, optionally ending in /v1, without credentials, query, or fragment.",
		);
	return { origin: parsed.origin, apiKey: env.MAGPIE_API_KEY?.trim() || (isLoopbackHost(parsed.url.hostname) ? "magpie-pi" : undefined) };
}

function parseEntry(
	entry: Record<string, unknown> & { id: string },
	origin: string,
	resolvePricing: ReturnType<typeof createMagpiePricingResolver>,
): Model<MagpieApi> | undefined {
	const mod = object(entry.modalities) ? entry.modalities : {};
	const output = strings(mod.output);
	if (output.length && !output.includes("text") && output.some((v) => v === "image" || v === "audio")) return undefined;
	const ep = strings(entry.native_endpoints);
	const rawTiers = Array.isArray(entry.service_tiers) ? entry.service_tiers : [];
	const tiers = [...new Set(rawTiers.flatMap((t) => (typeof t === "string" ? [t] : object(t) && typeof t.id === "string" ? [t.id] : [])))];
	const rawEfforts = Array.isArray(entry.supported_reasoning_levels)
		? entry.supported_reasoning_levels.flatMap((v) => (object(v) && typeof v.effort === "string" ? [v.effort] : []))
		: [];
	const efforts = rawEfforts.length ? rawEfforts : strings(entry.reasoning_levels);
	const ver = entry.id.toLowerCase().match(CLAUDE_VER_RE);
	const claude = /(?:^|[/.:-])claude-/i.test(entry.id) || ver !== null;
	const api = nativeApi(
		ep,
		claude ? "/v1/messages" : isOpenAiModelName(magpieModelName(entry.id) ?? "") ? "/v1/responses" : undefined,
	);
	const [major, minor] = [Number(ver?.[3] ?? ver?.[1]), Number(ver?.[4] ?? ver?.[2] ?? 0)];
	const adaptive = api === "anthropic-messages" && ver !== null && (major > 4 || (major === 4 && minor >= 6));
	const thinkingLevelMap = efforts.length
		? (Object.fromEntries(
				THINKING_LEVELS.map((l) => [l, efforts.includes(l === "off" ? "none" : l) ? (l === "off" ? "none" : l) : null]),
			) as ThinkingLevelMap)
		: undefined;
	if (api === "anthropic-messages" && claude && thinkingLevelMap?.off === null) delete thinkingLevelMap.off;
	const contextWindow = limit(entry.context_window, 32768);
	const maxTokens = Math.min(contextWindow, limit(entry.max_output_tokens, 4096));
	const cost = resolvePricing(entry.id);
	const name = typeof entry.display_name === "string" && entry.display_name.trim() ? entry.display_name : entry.id;
	const baseUrl = api === "anthropic-messages" ? origin : `${origin}/v1`;
	const input = strings(mod.input).includes("image") ? ["text", "image"] : ["text"];
	const compat =
		api !== "openai-responses" ? { sendSessionAffinityHeaders: true, ...(adaptive ? { forceAdaptiveThinking: true } : {}) } : undefined;
	// promptCache stays unset, so Pi never warms these: subscription routes (Claude Code, ChatGPT) ignore the
	// one-token cap and replay the whole turn, and /v1/models does not say which routes those are.
	const base = { magpiePricing: cost.magpiePricing, id: entry.id, name, provider: "magpie" as const, api, baseUrl };
	const caps = { reasoning: entry.reasoning === true || efforts.length > 0, input, contextWindow, maxTokens, cost };
	const extra = {
		...(tiers.length ? { magpieServiceTiers: tiers } : {}),
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(compat ? { compat } : {}),
	};
	return { ...base, ...caps, ...extra } as Model<MagpieApi>;
}

export function parseModels(value: unknown, origin: string, resolvePricing = createMagpiePricingResolver()): aliases.MagpieModel[] {
	if (!object(value) || !Array.isArray(value.data)) throw new Error("Magpie returned an invalid model catalog.");
	const models: Model<MagpieApi>[] = [];
	const seen = new Set<string>();
	for (const entry of value.data) {
		if (!object(entry) || typeof entry.id !== "string" || !entry.id.trim() || seen.has(entry.id)) continue;
		const parsed = parseEntry(entry as Record<string, unknown> & { id: string }, origin, resolvePricing);
		if (!parsed) continue;
		models.push(parsed);
		seen.add(entry.id);
	}
	if (!models.length) throw new Error("Magpie returned no usable chat models; keeping the previous catalog.");
	const routed = aliases.addMagpieModelAliases(models, value.data);
	const advertised = new Set(value.data.flatMap((e) => (object(e) && strings(e.native_endpoints).length ? [e.id] : [])));
	const concreteApis = new Map<string, Set<MagpieApi>>();
	for (const m of routed) {
		const name = !m.magpieRoute?.group && !m.magpieAliasTarget ? magpieModelName(m.id) : undefined;
		if (name) (concreteApis.get(name) ?? concreteApis.set(name, new Set()).get(name)!).add(m.api);
	}
	return routed.map((m) => {
		const apis = concreteApis.get(magpieModelName(m.id) ?? "");
		return m.magpieRoute?.group && !advertised.has(m.magpieAliasTarget ?? m.id) && apis?.size === 1 && apis.has("openai-responses")
			? { ...m, api: "openai-responses" as const, compat: undefined }
			: m;
	});
}

export async function discoverModels(
	config: Config,
	signal?: AbortSignal,
	allowEmpty = false,
	agentDir?: string,
	host?: AgentHostContext,
): Promise<Model<MagpieApi>[]> {
	assertNativeCatalog();
	if (!config.apiKey) throw new Error("MAGPIE_API_KEY is required for a non-loopback gateway.");
	const bounded = AbortSignal.any([AbortSignal.timeout(DISCOVERY_TIMEOUT_MS), ...(signal ? [signal] : [])]);
	let body: unknown;
	try {
		bounded.throwIfAborted();
		const init: RequestInit = { headers: { Authorization: `Bearer ${config.apiKey}` }, signal: bounded, redirect: "error" };
		const res = await fetch(`${config.origin}/v1/models`, init);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		body = await res.json();
		bounded.throwIfAborted();
	} catch {
		if (bounded.aborted) throw new Error(signal?.aborted ? "Magpie discovery cancelled." : "Magpie discovery timed out.");
		throw new Error("Magpie model discovery failed; check gateway availability, credentials, and /v1/models response.");
	}
	if (allowEmpty && object(body) && Array.isArray(body.data) && body.data.length === 0) return [];
	const models = parseModels(body, config.origin);
	if (allowEmpty) return models;
	const catalogPricing = await loadModelsDevPricing(signal, agentDir, host);
	signal?.throwIfAborted();
	if (!catalogPricing) return models;
	const bundled = createMagpiePricingResolver();
	return parseModels(body, config.origin, (id) => catalogPricing(id) ?? bundled(id));
}

export function createMagpieProvider(
	env: NodeJS.ProcessEnv = process.env,
	publishConnection?: (connection: MagpieSearchConnection | undefined) => void,
	recordPricing?: (pricing: MagpiePricing) => void,
	preserveScope: () => boolean = () => false,
	catalogs?: MagpieCatalogs,
	agentDir?: string,
	host?: AgentHostContext,
): Provider<MagpieApi> {
	const ambient = { MAGPIE_BASE_URL: env.MAGPIE_BASE_URL, MAGPIE_API_KEY: env.MAGPIE_API_KEY };
	const connection = (cred?: ApiKeyCredential) =>
		readConfig({
			MAGPIE_BASE_URL: cred?.env?.MAGPIE_BASE_URL ?? ambient.MAGPIE_BASE_URL,
			MAGPIE_API_KEY: cred?.key ?? ambient.MAGPIE_API_KEY,
		});
	let current = connection();
	let storedIdentity: string | undefined;
	let catalog = catalogs?.(current.origin, current.apiKey, storedIdentity) ?? emptyMagpieCatalog();
	let epoch = 0;
	const adoptCatalog = (config: Config, identity: string | undefined, publishSearch: boolean) => {
		[current, storedIdentity, catalog] = [config, identity, catalogs?.(config.origin, config.apiKey, identity) ?? emptyMagpieCatalog()];
		epoch++;
		if (publishSearch)
			publishConnection?.(identity !== undefined && config.apiKey ? { origin: config.origin, apiKey: config.apiKey } : undefined);
	};
	const apis = createMagpieStreams();
	const run = <K extends "stream" | "streamSimple">(
		method: K,
		model: Model<MagpieApi>,
		context: Parameters<Provider<MagpieApi>[K]>[1],
		options?: Parameters<Provider<MagpieApi>[K]>[2],
	) => {
		aliases.assertMagpieAliasRoute(model, catalog.models, context.messages);
		const resolved = aliases.resolveMagpieAlias(model);
		const reqModel = resolved.api === "anthropic-messages" ? { ...resolved, baseUrl: resolved.baseUrl.replace(/\/v1\/?$/, "") } : resolved;
		const stream = apis[model.api][method](reqModel, aliases.magpieRequestContext(context), options as never);
		return withMagpiePricing(stream, model, recordPricing);
	};
	const login: NonNullable<ApiKeyAuth["login"]> = async (interaction) => {
		assertNativeCatalog();
		const { signal } = interaction;
		const check = () => {
			if (signal.aborted) throw new Error("Magpie login cancelled.");
		};
		const ask = async (type: "text" | "secret", message: string, placeholder?: string) => {
			check();
			const ans = await interaction.prompt({ type, message, ...(placeholder ? { placeholder } : {}), signal });
			check();
			return ans;
		};
		const url = await ask("text", `Gateway URL (blank uses ${current.origin})`, current.origin);
		const origin = readConfig({ MAGPIE_BASE_URL: url.trim() || current.origin }).origin;
		if (isPlainRemote(origin)) {
			const message = `Warning: ${origin} uses plain HTTP to a non-loopback host, so the API key will travel unencrypted. Use HTTPS for remote gateways.`;
			interaction.notify({ type: "info", message });
		}
		const key = await ask("secret", "Gateway API key (blank uses magpie-pi on loopback only)");
		const config = readConfig({ MAGPIE_BASE_URL: origin, MAGPIE_API_KEY: key });
		interaction.notify({ type: "progress", message: "Validating Magpie connection…" });
		await discoverModels(config, signal, true);
		check();
		return { type: "api_key", key: config.apiKey, env: { MAGPIE_BASE_URL: origin } };
	};
	const resolve: NonNullable<ApiKeyAuth["resolve"]> = async ({ credential, ctx, signal }) => {
		assertNativeCatalog();
		signal.throwIfAborted();
		const config = readConfig({
			MAGPIE_BASE_URL: credential?.env?.MAGPIE_BASE_URL ?? ambient.MAGPIE_BASE_URL ?? (await ctx.env("MAGPIE_BASE_URL")),
			MAGPIE_API_KEY: credential?.key ?? ambient.MAGPIE_API_KEY ?? (await ctx.env("MAGPIE_API_KEY")),
		});
		signal.throwIfAborted();
		if (!config.apiKey) return undefined;
		const auth = { apiKey: config.apiKey, baseUrl: `${config.origin}/v1` };
		return { auth, env: { MAGPIE_BASE_URL: config.origin }, source: "Magpie API key" };
	};
	const refreshModels: NonNullable<Provider<MagpieApi>["refreshModels"]> = async (context) => {
		assertNativeCatalog();
		const credential = context.credential?.type === "api_key" ? context.credential : undefined;
		const config = connection(credential);
		context.signal.throwIfAborted();
		if (!context.allowNetwork) {
			const identity = credential ? JSON.stringify([credential.key, credential.env?.MAGPIE_BASE_URL]) : undefined;
			if (identity !== storedIdentity) await context.publish({ update: () => adoptCatalog(config, identity, true) });
			return;
		}
		if (config.origin !== current.origin || config.apiKey !== current.apiKey) {
			const before = epoch;
			let adopted = false;
			const ok = await context.publish({
				update: () => {
					if (epoch !== before) return;
					adoptCatalog(config, storedIdentity, storedIdentity !== undefined);
					adopted = true;
				},
			});
			if (!ok || !adopted) return;
		}
		if (!config.apiKey) return;
		const [pending, before, generation] = [catalog, epoch, ++catalog.generation];
		const next = await discoverModels(config, context.signal, false, agentDir, host);
		context.signal.throwIfAborted();
		await context.publish({
			update: () => {
				if (!context.signal.aborted && epoch === before && catalog === pending && pending.generation === generation) pending.models = next;
			},
		});
	};
	const filter = (models: Model<MagpieApi>[]) => selectMagpiePickerModels(models, preserveScope());
	return {
		id: "magpie",
		name: "Magpie",
		auth: { apiKey: { name: "Magpie API key", login, resolve } },
		getModels: () => catalog.models,
		filterModels: filter,
		filterAllModels: filter,
		refreshModels,
		stream: (m, c, o) => run("stream", m, c, o),
		streamSimple: (m, c, o) => run("streamSimple", m, c, o),
	};
}

// Pi normalizes --offline to PI_OFFLINE=1 before loading extensions.
function isOffline(): boolean {
	return ["1", "true", "yes"].includes(process.env.PI_OFFLINE?.toLowerCase() ?? "");
}

export function createModule(host?: AgentHostContext): ExtensionFactory {
	return async function magpie(pi: ExtensionAPI): Promise<void> {
		assertNativeCatalog();
		const preserveScope = () => hasConfiguredModelScope(() => pi.getSettings());
		const onConn = (c: MagpieSearchConnection | undefined) =>
			c ? pi.registerMcpServer(MAGPIE_SEARCH_SERVER, magpieSearchConfig(c)) : pi.unregisterMcpServer(MAGPIE_SEARCH_SERVER);
		const record = (pricing: MagpiePricing) => pi.appendEntry("magpie-pricing", { pricing });
		const hostAgentDir = host?.config.agentDir?.trim() || undefined;
		const agentDir = hostAgentDir ?? getAgentDir();
		const provider = createMagpieProvider(
			process.env,
			onConn,
			record,
			preserveScope,
			sharedMagpieCatalogs(agentDir, host),
			hostAgentDir,
			host,
		);
		const credential = readStoredCredential("magpie");
		if (credential?.type === "api_key")
			readConfig({ ...process.env, ...credential.env, MAGPIE_API_KEY: credential.key ?? process.env.MAGPIE_API_KEY });
		try {
			const publish = async ({ update }: { update?: () => void }) => (update?.(), true);
			const ctx = { credential, allowNetwork: false, signal: new AbortController().signal, publish };
			await provider.refreshModels!(ctx);
			if (!isOffline()) await provider.refreshModels!({ ...ctx, allowNetwork: true });
		} catch {
			/* Optional gateway may be stopped. /model retries and reports discovery errors. */
		}
		pi.registerProvider(provider);
		const foremanQuotaFetcher: ForemanQuotaFetcher = ({ sessionId, pool, ctx, signal }) =>
			fetchForemanQuotaSlots({ sessionId, pool, ctx, signal, offline: isOffline() });
		host?.setState(MAGPIE_FOREMAN_QUOTA_STATE_KEY, foremanQuotaFetcher);
		pi.events?.on("pi-extensions.foreman-quota", (data) => {
			const req = data as {
				sessionId?: string;
				pool?: ForemanPoolState;
				ctx?: ExtensionContext;
				signal?: AbortSignal;
				respond?: (promise: Promise<readonly ForemanQuotaSlotStatus[]>) => void;
			};
			if (!req?.ctx || typeof req.respond !== "function") return;
			const pool = req.pool ?? readForemanPool(req.ctx, host);
			if (!pool) return;
			const sessionId = req.sessionId ?? req.ctx.sessionManager.getSessionId();
			req.respond(fetchForemanQuotaSlots({ sessionId, pool, ctx: req.ctx, signal: req.signal, offline: isOffline() }));
		});
		pi.registerTool({
			name: "magpie_quota",
			label: "Magpie quota",
			description:
				"Read provider-level subscription quota and reset times for this session's numbered /foreman worker candidates. Availability is not guaranteed.",
			annotations: { readOnlyHint: true },
			parameters: Type.Object({}, { additionalProperties: false }),
			async execute(_id, _args, signal, _update, ctx) {
				const text = await foremanQuota(ctx, signal, isOffline(), host);
				return { content: [{ type: "text", text }], details: undefined };
			},
		});
		const handleQuota: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] = async (args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "quota", kind: "extension", extension: "magpie-provider" });
			if (isOffline()) {
				ctx.ui.notify("Magpie quota is unavailable while Pi is offline.", "warning");
				return;
			}
			try {
				const report = await loadQuotaReport(ctx, ctx.signal);
				ctx.ui.notify(formatQuotaReportText(report, args.trim()), "info");
			} catch (error) {
				const msg = error instanceof QuotaLookupError ? error.message : "Magpie quota lookup failed.";
				ctx.ui.notify(msg, ctx.signal?.aborted ? "warning" : "error");
			}
		};
		pi.registerCommand("quota", {
			description: "Show remaining Magpie quota by provider and model, optionally filtered by name",
			handler: handleQuota,
		});
		const handleRefresh: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] = async (_args, ctx) => {
			pi.appendEntry("pi-extensions.command", { command: "magpie-refresh", kind: "extension", extension: "magpie-provider" });
			try {
				const res = await ctx.modelRegistry.refresh({ providers: ["magpie"], allowNetwork: true, force: true, signal: ctx.signal });
				if (res.aborted) return ctx.ui.notify("Magpie model refresh cancelled.", "warning");
				if (res.errors.has("magpie")) throw new Error("Magpie refresh failed");
				const models = ctx.modelRegistry.getAll().filter((m) => m.provider === "magpie");
				const count = selectMagpiePickerModels(models, preserveScope()).length;
				const msg = count
					? `Magpie model list refreshed: ${count} model${count === 1 ? "" : "s"}.`
					: "No Magpie models available. Configure the gateway with /login magpie, then retry /magpie-refresh.";
				ctx.ui.notify(msg, count ? "info" : "warning");
			} catch {
				const err = "Magpie model refresh failed; check gateway availability, /login magpie credentials, and models.json configuration.";
				ctx.ui.notify(err, "error");
			}
		};
		pi.registerCommand("magpie-refresh", { description: "Refresh Magpie's model list immediately", handler: handleRefresh });
		registerMagpieCompaction(pi);
		registerMagpieFast(pi);
		registerMagpieAutoContinue(pi);
	};
}

export default async function magpie(pi: ExtensionAPI): Promise<void> {
	await createModule()(pi);
}
