/**
 * Cancelable `models.*` provider auth bridge (RFC-004 §3.3.3):
 * - Bridges `ModelRuntime.login(providerId, authType, interaction)` using `@earendil-works/pi-ai` `AuthInteraction`
 * - Supports `models.status`, `models.login_start`, `models.login_event`, `models.login_prompt` / `models.login_respond`,
 *   `models.login_cancel` / `models.login_prompt_cancel` (`AbortSignal` + `60 s` prompt timeout), `models.logout`,
 *   and `models.sync_magpie` (writes freshly provided creds into `0600` `$PIKA_NODE_HOME/agent/auth.json`,
 *   never reading stored secrets back out).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType, Credential, Provider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	createMagpieProvider,
	fetchMagpieQuotaReport,
	type MagpieConnection,
	type MagpieModel,
	QuotaLookupError,
	type QuotaReport,
	quotaModelRoute,
	readConfig,
} from "@pika/agent-modules/magpie-provider";
import {
	sanitize,
	type AgentModelCost,
	type AgentModelOption,
	type AgentModelProviderCatalog,
	type MagpieQuotaCard,
	type MagpieQuotaGroup,
	type MagpieQuotaResult,
	type MagpieQuotaWindow,
	type ModelAuthType,
	type ModelLoginEventPayload,
	type ModelLoginPromptSpec,
	type ModelProviderStatus,
	type NodeEvent,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { readSyncState, writeSyncState } from "./node-db.ts";
import { ensureDirs, writeAtomic, type Paths } from "./paths.ts";

const MAGPIE_REFRESH_COOLDOWN_MS = 10_000;
export const DEFAULT_MAGPIE_QUOTA_TIMEOUT_MS = 10_000;

export interface SyncedMagpiePayload {
	revision: number;
	configured: boolean;
	cleared: boolean;
	baseUrl: string | null;
	apiKey: string | null;
	updatedAt?: number | null;
}

export interface MagpieSyncResult {
	providerId: string;
	synced: boolean;
	revision?: number;
	modelCount: number;
	effectiveBaseUrl?: string;
	error?: string;
}

export interface StoredMagpieSyncState {
	revision: number;
	syncedAt: number;
	modelCount: number;
	effectiveBaseUrl?: string;
	error?: string;
}

export const DEFAULT_PROMPT_TIMEOUT_MS = 60_000;

export interface ModelsPeer {
	readonly name: string;
	readonly closed: boolean;
	send(message: NodeEvent): void;
}

interface RawModelCostLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	magpiePricing?: string;
}

interface RawModelLike {
	id: string;
	name?: string;
	reasoning?: boolean;
	contextWindow?: number;
	cost?: RawModelCostLike;
}

export interface ModelsRuntimeLike {
	getProviders(): readonly {
		id: string;
		name: string;
		auth?: { apiKey?: unknown; oauth?: unknown };
		getModels?: () => readonly RawModelLike[];
	}[];
	getModels?(providerId?: string): readonly RawModelLike[];
	getAllModels?(providerId?: string): readonly RawModelLike[];
	hasConfiguredAuth?(providerId: string): boolean;
	registerNativeProvider?(provider: Provider): void;
	refresh?(options?: { providers?: string[]; allowNetwork?: boolean; force?: boolean; signal?: AbortSignal }): Promise<{ errors?: ReadonlyMap<string, unknown> }>;
	listCredentials(): Promise<readonly { providerId: string; type: AuthType }[]>;
	login(providerId: string, type: AuthType, interaction: AuthInteraction): Promise<Credential>;
	logout(providerId: string): Promise<void>;
	settleCredentialWrites?(): Promise<void>;
}

export interface ModelsManagerOptions {
	paths: Paths;
	promptTimeoutMs?: number;
	quotaTimeoutMs?: number;
	/** Optional environment override for deterministic tests. */
	env?: NodeJS.ProcessEnv;
	/** Optional runtime override for deterministic tests. */
	runtimeFactory?: () => Promise<ModelsRuntimeLike>;
	log?: (line: string) => void;
}

interface PendingPrompt {
	promptId: string;
	resolve: (value: string) => void;
	reject: (error: Error) => void;
	timer: NodeJS.Timeout;
}

interface ActiveLogin {
	loginId: string;
	providerId: string;
	authType: ModelAuthType;
	peer: ModelsPeer;
	controller: AbortController;
	pendingPrompt?: PendingPrompt;
}

const newId = (): string => randomBytes(9).toString("base64url");

function mapAuthEvent(event: AuthEvent): ModelLoginEventPayload {
	switch (event.type) {
		case "info":
			return {
				type: "info",
				message: event.message,
				...(event.links ? { links: event.links.map((l) => ({ url: l.url, ...(l.label ? { label: l.label } : {}) })) } : {}),
			};
		case "auth_url":
			return {
				type: "auth_url",
				url: event.url,
				...(event.instructions ? { instructions: event.instructions } : {}),
			};
		case "device_code":
			return {
				type: "device_code",
				userCode: event.userCode,
				verificationUri: event.verificationUri,
				...(event.openBrowserOnConfirm !== undefined ? { openBrowserOnConfirm: event.openBrowserOnConfirm } : {}),
				...(event.copyCodeOnConfirm !== undefined ? { copyCodeOnConfirm: event.copyCodeOnConfirm } : {}),
				...(event.intervalSeconds !== undefined ? { intervalSeconds: event.intervalSeconds } : {}),
				...(event.expiresInSeconds !== undefined ? { expiresInSeconds: event.expiresInSeconds } : {}),
			};
		case "progress":
			return { type: "progress", message: event.message };
	}
}

function mapAuthPrompt(prompt: AuthPrompt): ModelLoginPromptSpec {
	if (prompt.type === "select") {
		return {
			type: "select",
			message: prompt.message,
			options: prompt.options.map((opt) => ({
				id: opt.id,
				label: opt.label,
				...(opt.description ? { description: opt.description } : {}),
			})),
		};
	}
	return {
		type: prompt.type,
		message: prompt.message,
		...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
	};
}

function mapModelCost(raw: RawModelCostLike | undefined): AgentModelCost | undefined {
	if (!raw || typeof raw !== "object" || raw.magpiePricing === "unavailable") return undefined;
	const input = typeof raw.input === "number" && Number.isFinite(raw.input) && raw.input >= 0 ? raw.input : undefined;
	const output = typeof raw.output === "number" && Number.isFinite(raw.output) && raw.output >= 0 ? raw.output : undefined;
	if (input === undefined || output === undefined || (input === 0 && output === 0)) return undefined;
	const cacheRead =
		typeof raw.cacheRead === "number" && Number.isFinite(raw.cacheRead) && raw.cacheRead > 0 ? raw.cacheRead : undefined;
	const cacheWrite =
		typeof raw.cacheWrite === "number" && Number.isFinite(raw.cacheWrite) && raw.cacheWrite > 0 ? raw.cacheWrite : undefined;
	return {
		input,
		output,
		...(cacheRead !== undefined ? { cacheRead } : {}),
		...(cacheWrite !== undefined ? { cacheWrite } : {}),
	};
}

function mapModelOptions(rawModels: readonly RawModelLike[]): AgentModelOption[] {
	return rawModels.map((m) => {
		const name = typeof m.name === "string" ? m.name.trim() : "";
		const cost = mapModelCost(m.cost);
		return {
			id: m.id,
			...(name ? { name } : {}),
			...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
			...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
				? { contextWindow: Math.round(m.contextWindow) }
				: {}),
			...(cost ? { cost } : {}),
		};
	});
}

export interface CachedModelMetadata {
	contextWindow?: number;
	cost?: AgentModelCost;
}

function cleanQuotaLine(value: string, maxLen: number): string {
	return sanitize(value).replace(/[\r\n\t]+/g, " ").trim().slice(0, maxLen);
}

function sanitizeQuotaErrorMessage(message: string, secret?: string): string {
	const cleaned = cleanQuotaLine(message, 512);
	if (!cleaned) return "Magpie quota is currently unavailable.";
	if (secret && secret.length >= 4 && cleaned.includes(secret)) {
		return "Magpie quota is currently unavailable.";
	}
	return cleaned;
}

function toWireQuotaReport(
	report: QuotaReport,
	catalog: readonly MagpieModel[],
	pickerModels: readonly RawModelLike[],
): MagpieQuotaResult {
	const routeToModelIds = new Map<string, Set<string>>();
	const recordModel = (raw: MagpieModel | RawModelLike) => {
		if (!raw || typeof raw.id !== "string" || !raw.id.trim()) return;
		const route = quotaModelRoute(raw as MagpieModel);
		if (!route.concrete) return;
		const cleanId = cleanQuotaLine(raw.id, 256);
		if (!cleanId) return;
		let set = routeToModelIds.get(route.id);
		if (!set) {
			set = new Set();
			routeToModelIds.set(route.id, set);
		}
		set.add(cleanId);
	};
	for (const m of catalog) recordModel(m);
	for (const raw of pickerModels) recordModel(raw);

	const groups: MagpieQuotaGroup[] = [];
	for (const group of report.groups.slice(0, 128)) {
		const provider = cleanQuotaLine(group.provider, 256) || "Unassigned";
		const models = group.models
			.map((m) => cleanQuotaLine(m, 256))
			.filter(Boolean)
			.slice(0, 2_048);
		const catalogIds = new Set<string>();
		if (provider !== "Unassigned") {
			for (const modelName of models) {
				const matched = routeToModelIds.get(`${provider}/${modelName}`);
				if (matched) {
					for (const id of matched) catalogIds.add(id);
				}
			}
		}
		const catalogModelIds = [...catalogIds].sort().slice(0, 2_048);

		const cards: MagpieQuotaCard[] = group.cards.slice(0, 64).map((card) => {
			const windows: MagpieQuotaWindow[] = card.windows.slice(0, 32).map((w) => {
				const winLabel = cleanQuotaLine(w.label, 256) || "Window";
				const unlimited = winLabel.includes("Unlimited");
				const remaining =
					typeof w.remaining === "number" && Number.isFinite(w.remaining) && w.remaining >= 0 && w.remaining <= 100
						? w.remaining
						: undefined;
				const resetsAt =
					typeof w.resetsAt === "number" && Number.isSafeInteger(w.resetsAt) && w.resetsAt >= 0 ? w.resetsAt : undefined;
				return {
					label: winLabel,
					...(remaining !== undefined ? { remaining } : {}),
					...(resetsAt !== undefined ? { resetsAt } : {}),
					...(w.credits === true ? { credits: true } : {}),
					...(unlimited ? { unlimited: true } : {}),
				};
			});
			return {
				label: cleanQuotaLine(card.label, 256) || "Subscription",
				windows,
			};
		});

		const note = group.note !== undefined ? cleanQuotaLine(group.note, 512) : undefined;
		const shared = Boolean(note && /shared across models/i.test(note));
		const hasReadableWindow = cards.some((card) =>
			card.windows.some((w) => w.remaining !== undefined || w.unlimited === true),
		);
		const uncertain = Boolean(
			!hasReadableWindow ||
				(note && /(?:provider-level only|applicability unknown|quota unknown|unavailable)/i.test(note)),
		);

		groups.push({
			provider,
			models,
			...(catalogModelIds.length > 0 ? { catalogModelIds } : {}),
			...(group.selected ? { selected: true } : {}),
			...(note !== undefined ? { note } : {}),
			...(shared ? { shared: true } : {}),
			...(uncertain ? { uncertain: true } : {}),
			cards,
		});
	}

	const fetchedAt =
		typeof report.fetchedAt === "number" && Number.isSafeInteger(report.fetchedAt) && report.fetchedAt >= 0
			? report.fetchedAt
			: Date.now();
	return { report: { fetchedAt, groups } };
}

export class ModelsManager {
	#options: ModelsManagerOptions;
	#promptTimeoutMs: number;
	#quotaTimeoutMs: number;
	#env: NodeJS.ProcessEnv;
	#runtimePromise: Promise<ModelsRuntimeLike> | undefined;
	#magpieRefreshPromise: Promise<{ modelCount: number; error?: string }> | undefined;
	#lastMagpieRefreshAt = 0;
	#activeLogins = new Map<string, ActiveLogin>();
	#activeQuotaControllers = new Set<AbortController>();
	#modelInfoCache = new Map<string, CachedModelMetadata>();

	constructor(options: ModelsManagerOptions) {
		this.#options = options;
		this.#promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
		this.#quotaTimeoutMs = options.quotaTimeoutMs ?? DEFAULT_MAGPIE_QUOTA_TIMEOUT_MS;
		this.#env = options.env ?? process.env;
	}

	async #runtime(): Promise<ModelsRuntimeLike> {
		if (!this.#runtimePromise) {
			const created: Promise<ModelsRuntimeLike> = this.#options.runtimeFactory
				? this.#options.runtimeFactory()
				: (async (): Promise<ModelsRuntimeLike> => {
						ensureDirs(this.#options.paths);
						// Root Pi's extension guards (`assertNativeCatalog`) strictly inside `$PIKA_NODE_HOME/agent`
						// rather than reading an unrelated `~/.pi/agent/models.json`.
						process.env.PI_CODING_AGENT_DIR = this.#options.paths.agentDir;
						const runtime = await ModelRuntime.create({
							authPath: this.#options.paths.agentAuth,
							modelsPath: null,
							refreshOnCreate: false,
						});
						try {
							const magpie = createMagpieProvider(this.#env);
							runtime.registerNativeProvider(magpie as unknown as Provider);
						} catch (error) {
							this.#options.log?.(`models: failed to register magpie provider: ${error instanceof Error ? error.message : String(error)}`);
						}
						return runtime as unknown as ModelsRuntimeLike;
					})();
			this.#runtimePromise = created;
		}
		return await this.#runtimePromise;
	}

	async #resetRuntime(): Promise<void> {
		const prev = this.#runtimePromise;
		this.#runtimePromise = undefined;
		this.#lastMagpieRefreshAt = 0;
		this.#modelInfoCache.clear();
		if (prev) {
			const runtime = await prev.catch(() => undefined);
			await runtime?.settleCredentialWrites?.();
		}
	}

	#indexRuntimeModels(runtime: ModelsRuntimeLike): void {
		for (const p of runtime.getProviders()) {
			const rawModels = runtime.getModels ? runtime.getModels(p.id) : (p.getModels?.() ?? []);
			for (const m of rawModels) {
				if (!m || typeof m.id !== "string" || !m.id) continue;
				const contextWindow =
					typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
						? Math.round(m.contextWindow)
						: undefined;
				const cost = mapModelCost(m.cost);
				if (contextWindow === undefined && !cost) continue;
				const meta: CachedModelMetadata = {
					...(contextWindow !== undefined ? { contextWindow } : {}),
					...(cost ? { cost } : {}),
				};
				this.#modelInfoCache.set(`${p.id}/${m.id}`, meta);
				if (!this.#modelInfoCache.has(m.id)) {
					this.#modelInfoCache.set(m.id, meta);
				}
			}
		}
	}

	/** Synchronous O(1) metadata lookup from models already loaded by `status()` / `catalog()` / `resolveModelInfo()`. */
	lookupCachedModel(providerId?: string, modelId?: string): CachedModelMetadata | undefined {
		if (providerId && modelId) {
			const exact = this.#modelInfoCache.get(`${providerId}/${modelId}`);
			if (exact) return exact;
		}
		if (modelId) {
			return this.#modelInfoCache.get(modelId);
		}
		return undefined;
	}

	/** Resolves model `contextWindow` and pricing metadata on demand without spawning an agent worker. */
	async resolveModelInfo(providerId?: string, modelId?: string): Promise<CachedModelMetadata | undefined> {
		const cached = this.lookupCachedModel(providerId, modelId);
		if (cached?.contextWindow) return cached;
		try {
			const runtime = await this.#runtime();
			this.#indexRuntimeModels(runtime);
			const afterInit = this.lookupCachedModel(providerId, modelId);
			if (afterInit?.contextWindow) return afterInit;
			const magpieModels = runtime.getModels ? runtime.getModels("magpie") : [];
			if ((providerId === "magpie" || !providerId) && magpieModels.length === 0 && runtime.getProviders().some((p) => p.id === "magpie")) {
				await this.#refreshMagpie(false);
				this.#indexRuntimeModels(runtime);
			}
			return this.lookupCachedModel(providerId, modelId);
		} catch {
			return cached;
		}
	}

	async #refreshMagpie(force = false, signal?: AbortSignal): Promise<{ modelCount: number; error?: string }> {
		if (this.#magpieRefreshPromise) return await this.#magpieRefreshPromise;
		const now = Date.now();
		if (!force && now - this.#lastMagpieRefreshAt < MAGPIE_REFRESH_COOLDOWN_MS) {
			const runtime = await this.#runtime();
			const existing = runtime.getModels ? runtime.getModels("magpie") : [];
			return { modelCount: existing.length };
		}
		const run = (async (): Promise<{ modelCount: number; error?: string }> => {
			try {
				const runtime = await this.#runtime();
				if (!runtime.refresh) {
					const existing = runtime.getModels ? runtime.getModels("magpie") : [];
					return { modelCount: existing.length };
				}
				// Ensure the magpie provider exists before refreshing (custom test runtimes may omit it).
				if (!runtime.getProviders().some((p) => p.id === "magpie")) {
					return { modelCount: 0 };
				}
				const result = await runtime.refresh({
					providers: ["magpie"],
					allowNetwork: true,
					force,
					...(signal ? { signal } : {}),
				});
				this.#lastMagpieRefreshAt = Date.now();
				const models = runtime.getModels ? runtime.getModels("magpie") : [];
				const errVal = result?.errors?.get("magpie");
				if (errVal) {
					const msg = errVal instanceof Error ? errVal.message : String(errVal);
					return { modelCount: models.length, error: msg };
				}
				return { modelCount: models.length };
			} catch (error) {
				this.#lastMagpieRefreshAt = Date.now();
				return { modelCount: 0, error: error instanceof Error ? error.message : String(error) };
			} finally {
				this.#magpieRefreshPromise = undefined;
			}
		})();
		this.#magpieRefreshPromise = run;
		return await run;
	}

	readStoredMagpieSyncState(): StoredMagpieSyncState | undefined {
		try {
			const raw = readSyncState(this.#options.paths.db, "magpie");
			if (!raw) return undefined;
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			const rec = parsed as Record<string, unknown>;
			if (typeof rec.revision !== "number") return undefined;
			return {
				revision: rec.revision,
				syncedAt: typeof rec.syncedAt === "number" ? rec.syncedAt : 0,
				modelCount: typeof rec.modelCount === "number" ? rec.modelCount : 0,
				...(typeof rec.effectiveBaseUrl === "string" ? { effectiveBaseUrl: rec.effectiveBaseUrl } : {}),
				...(typeof rec.error === "string" ? { error: rec.error } : {}),
			};
		} catch {
			return undefined;
		}
	}

	#writeMagpieSyncState(state: StoredMagpieSyncState): void {
		try {
			ensureDirs(this.#options.paths);
			writeSyncState(this.#options.paths.db, "magpie", JSON.stringify(state));
		} catch {
			// Best effort.
		}
	}

	#tightenAuthFilePermissions(): void {
		try {
			if (existsSync(this.#options.paths.agentAuth)) {
				chmodSync(this.#options.paths.agentAuth, 0o600);
			}
		} catch {
			// Best effort.
		}
	}

	async #prepareRuntime() {
		const runtime = await this.#runtime();
		const magpieModelsBefore = runtime.getModels ? runtime.getModels("magpie") : [];
		if (magpieModelsBefore.length === 0 && runtime.getProviders().some((p) => p.id === "magpie")) {
			await this.#refreshMagpie(false);
		}
		this.#indexRuntimeModels(runtime);
		return runtime;
	}

	#readAuthFileObject(): Record<string, unknown> {
		if (!existsSync(this.#options.paths.agentAuth)) return {};
		try {
			const parsed = JSON.parse(readFileSync(this.#options.paths.agentAuth, "utf8")) as unknown;
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
		} catch {
			return {};
		}
	}

	async status(): Promise<{ providers: ModelProviderStatus[] }> {
		const runtime = await this.#prepareRuntime();
		const creds = await runtime.listCredentials();
		const credMap = new Map(creds.map((c) => [c.providerId, c.type]));
		const providers: ModelProviderStatus[] = [];

		for (const p of runtime.getProviders()) {
			const authTypes: ModelAuthType[] = [];
			if (p.auth?.apiKey) authTypes.push("api_key");
			if (p.auth?.oauth) authTypes.push("oauth");
			if (authTypes.length === 0) authTypes.push("api_key");

			const storedType = credMap.get(p.id);
			const models = mapModelOptions(runtime.getModels ? runtime.getModels(p.id) : (p.getModels?.() ?? []));

			providers.push({
				providerId: p.id,
				name: p.name?.trim() || p.id,
				authTypes,
				configured: storedType !== undefined || (p.id === "magpie" && models.length > 0),
				...(storedType ? { activeType: storedType } : {}),
				...(models.length > 0 ? { models } : {}),
			});
		}
		return { providers };
	}

	/**
	 * Read-only model catalog (`agent.models`), callable by both `admin` and `member`:
	 * exposes ONLY `{ providerId, name, configured, models }` — never credentials, tokens, or authTypes.
	 * Configured providers sort first (with Magpie surfaced first when configured), alphabetical within each group.
	 */
	async catalog(): Promise<{ providers: AgentModelProviderCatalog[] }> {
		const runtime = await this.#prepareRuntime();
		const creds = await runtime.listCredentials();
		const configuredIds = new Set(creds.map((c) => c.providerId));
		const providers: AgentModelProviderCatalog[] = [];

		for (const p of runtime.getProviders()) {
			const models = mapModelOptions(runtime.getModels ? runtime.getModels(p.id) : (p.getModels?.() ?? []));
			const configured =
				configuredIds.has(p.id) ||
				runtime.hasConfiguredAuth?.(p.id) === true ||
				(p.id === "magpie" && models.length > 0);
			providers.push({
				providerId: p.id,
				name: p.name?.trim() || p.id,
				configured,
				models,
			});
		}

		providers.sort((a, b) => {
			if (a.configured !== b.configured) return a.configured ? -1 : 1;
			if (a.configured && (a.providerId === "magpie") !== (b.providerId === "magpie")) {
				return a.providerId === "magpie" ? -1 : 1;
			}
			return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.providerId.localeCompare(b.providerId);
		});

		return { providers };
	}

	async loginStart(
		peer: ModelsPeer,
		params: { providerId: string; authType: ModelAuthType },
	): Promise<{ loginId: string; providerId: string; authType: ModelAuthType }> {
		const runtime = await this.#runtime();
		const loginId = newId();
		const controller = new AbortController();
		const active: ActiveLogin = {
			loginId,
			providerId: params.providerId,
			authType: params.authType,
			peer,
			controller,
		};
		this.#activeLogins.set(loginId, active);

		const emitEvent = (event: ModelLoginEventPayload) => {
			if (!peer.closed) {
				peer.send({ type: "models.login_event", loginId, event });
			}
		};

		const interaction: AuthInteraction = {
			signal: controller.signal,
			notify: (event: AuthEvent) => {
				emitEvent(mapAuthEvent(event));
			},
			prompt: (promptSpec: AuthPrompt): Promise<string> => {
				if (controller.signal.aborted || promptSpec.signal?.aborted) {
					return Promise.reject(new Error("login cancelled"));
				}
				const promptId = `mp-${randomBytes(6).toString("hex")}`;
				return new Promise<string>((resolvePromise, rejectPromise) => {
					const cancel = (reason: string) => {
						if (active.pendingPrompt?.promptId !== promptId) return;
						clearTimeout(active.pendingPrompt.timer);
						active.pendingPrompt = undefined;
						if (!peer.closed) {
							peer.send({ type: "models.login_prompt_cancel", loginId, promptId, reason });
						}
						rejectPromise(new Error(`login prompt cancelled (${reason})`));
					};

					const timer = setTimeout(() => cancel("timeout"), this.#promptTimeoutMs);
					timer.unref();

					const onFlowAbort = () => cancel("cancelled");
					const onPromptAbort = () => cancel("aborted");
					controller.signal.addEventListener("abort", onFlowAbort, { once: true });
					promptSpec.signal?.addEventListener("abort", onPromptAbort, { once: true });

					active.pendingPrompt = {
						promptId,
						timer,
						resolve: (value) => {
							clearTimeout(timer);
							controller.signal.removeEventListener("abort", onFlowAbort);
							promptSpec.signal?.removeEventListener("abort", onPromptAbort);
							if (active.pendingPrompt?.promptId === promptId) active.pendingPrompt = undefined;
							resolvePromise(value);
						},
						reject: (error) => {
							clearTimeout(timer);
							controller.signal.removeEventListener("abort", onFlowAbort);
							promptSpec.signal?.removeEventListener("abort", onPromptAbort);
							if (active.pendingPrompt?.promptId === promptId) active.pendingPrompt = undefined;
							rejectPromise(error);
						},
					};

					if (!peer.closed) {
						peer.send({
							type: "models.login_prompt",
							loginId,
							promptId,
							prompt: mapAuthPrompt(promptSpec),
							timeoutMs: this.#promptTimeoutMs,
						});
					}
				});
			},
		};

		// Kick off async login flow so `models.login_start` replies immediately with `loginId`.
		void (async () => {
			try {
				await runtime.login(params.providerId, params.authType, interaction);
				this.#tightenAuthFilePermissions();
				emitEvent({ type: "complete", providerId: params.providerId, authType: params.authType });
			} catch (error) {
				if (controller.signal.aborted) {
					emitEvent({ type: "cancelled", reason: "cancelled by user" });
				} else {
					emitEvent({ type: "error", message: error instanceof Error ? error.message : String(error) });
				}
			} finally {
				if (active.pendingPrompt) {
					clearTimeout(active.pendingPrompt.timer);
					active.pendingPrompt = undefined;
				}
				this.#activeLogins.delete(loginId);
			}
		})();

		return { loginId, providerId: params.providerId, authType: params.authType };
	}

	loginRespond(peer: ModelsPeer, params: { loginId: string; promptId: string; value?: string; cancelled?: true }): void {
		const active = this.#activeLogins.get(params.loginId);
		if (!active || active.peer !== peer) {
			throw new NodeError("not_found", `no active login ${params.loginId}`);
		}
		if (!active.pendingPrompt || active.pendingPrompt.promptId !== params.promptId) {
			throw new NodeError("not_found", `no pending prompt ${params.promptId} for login ${params.loginId}`);
		}
		const pending = active.pendingPrompt;
		if (params.cancelled) {
			active.controller.abort(new Error("prompt cancelled by user"));
			pending.reject(new Error("prompt cancelled by user"));
		} else {
			pending.resolve(params.value ?? "");
		}
	}

	loginCancel(peer: ModelsPeer, loginId: string): void {
		const active = this.#activeLogins.get(loginId);
		if (!active || active.peer !== peer) {
			throw new NodeError("not_found", `no active login ${loginId}`);
		}
		active.controller.abort(new Error("cancelled by user"));
	}

	async logout(providerId: string): Promise<void> {
		const runtime = await this.#runtime();
		await runtime.logout(providerId);
		this.#tightenAuthFilePermissions();
	}

	/**
	 * `models.sync_magpie` (RFC-004 §3.3.3):
	 * Writes freshly supplied credentials into `0600` `$PIKA_NODE_HOME/agent/auth.json` —
	 * NEVER reads or returns stored secrets from any node's `auth.json` — and refreshes
	 * the daemon's `ModelRuntime` so newly discovered Magpie models appear immediately.
	 */
	async syncMagpie(params: { providerId?: string; apiKey: string; baseUrl?: string; env?: Record<string, string> }): Promise<MagpieSyncResult> {
		ensureDirs(this.#options.paths);
		const providerId = params.providerId ?? "magpie";
		const existing = this.#readAuthFileObject();
		const env: Record<string, string> = { ...(params.env ?? {}) };
		const cleanBaseUrl = params.baseUrl?.trim().replace(/\/v1\/?$/, "").replace(/\/+$/, "");
		if (cleanBaseUrl) env.MAGPIE_BASE_URL = cleanBaseUrl;
		existing[providerId] = {
			type: "api_key",
			key: params.apiKey,
			...(Object.keys(env).length > 0 ? { env } : {}),
		};
		writeAtomic(this.#options.paths.agentAuth, `${JSON.stringify(existing, null, 2)}\n`, 0o600);
		await this.#resetRuntime();
		const refreshed = providerId === "magpie" ? await this.#refreshMagpie(true) : { modelCount: 0 };
		return {
			providerId,
			synced: true,
			modelCount: refreshed.modelCount,
			...(cleanBaseUrl ? { effectiveBaseUrl: cleanBaseUrl } : {}),
			...(refreshed.error ? { error: refreshed.error } : {}),
		};
	}

	/**
	 * Applies an authoritative server-synced Magpie vault payload (`GET /api/node-sync/v1/magpie`)
	 * into `0600` `$PIKA_NODE_HOME/agent/auth.json`, reloads `ModelRuntime`, refreshes `/v1/models`,
	 * and persists the synced revision marker locally.
	 */
	async applySyncedMagpie(payload: SyncedMagpiePayload): Promise<MagpieSyncResult> {
		ensureDirs(this.#options.paths);
		const existing = this.#readAuthFileObject();

		const cleanBaseUrl = payload.baseUrl?.trim().replace(/\/v1\/?$/, "").replace(/\/+$/, "") || undefined;
		const cleanKey = payload.apiKey?.trim() || undefined;

		if (payload.cleared || (!cleanBaseUrl && !cleanKey)) {
			delete existing.magpie;
		} else {
			const isLoopback =
				!cleanBaseUrl || /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i.test(cleanBaseUrl);
			const effectiveKey = cleanKey ?? (isLoopback ? "magpie-pi" : undefined);
			const env: Record<string, string> = {};
			if (cleanBaseUrl) env.MAGPIE_BASE_URL = cleanBaseUrl;
			existing.magpie = {
				type: "api_key",
				...(effectiveKey ? { key: effectiveKey } : {}),
				...(Object.keys(env).length > 0 ? { env } : {}),
			};
		}

		writeAtomic(this.#options.paths.agentAuth, `${JSON.stringify(existing, null, 2)}\n`, 0o600);
		await this.#resetRuntime();
		const refreshed = payload.cleared ? { modelCount: 0 } : await this.#refreshMagpie(true);
		const syncState: StoredMagpieSyncState = {
			revision: payload.revision,
			syncedAt: Date.now(),
			modelCount: refreshed.modelCount,
			...(cleanBaseUrl ? { effectiveBaseUrl: cleanBaseUrl } : {}),
			...(refreshed.error ? { error: refreshed.error } : {}),
		};
		this.#writeMagpieSyncState(syncState);
		return {
			providerId: "magpie",
			synced: true,
			revision: payload.revision,
			modelCount: refreshed.modelCount,
			...(cleanBaseUrl ? { effectiveBaseUrl: cleanBaseUrl } : {}),
			...(refreshed.error ? { error: refreshed.error } : {}),
		};
	}

	#getMagpieCatalogModels(runtime: ModelsRuntimeLike): MagpieModel[] {
		if (runtime.getAllModels) {
			const all = runtime.getAllModels("magpie");
			if (all.length > 0) return all as MagpieModel[];
		}
		const providerModels = runtime.getProviders().find((p) => p.id === "magpie")?.getModels?.();
		if (providerModels && providerModels.length > 0) return providerModels as MagpieModel[];
		return (runtime.getModels ? runtime.getModels("magpie") : []) as MagpieModel[];
	}

	#resolveMagpieConnection(runtime?: ModelsRuntimeLike): MagpieConnection {
		const auth = this.#readAuthFileObject();
		const rawMagpie = auth.magpie;
		const stored =
			rawMagpie && typeof rawMagpie === "object" && !Array.isArray(rawMagpie)
				? (rawMagpie as Record<string, unknown>)
				: undefined;
		const storedEnv =
			stored?.env && typeof stored.env === "object" && !Array.isArray(stored.env)
				? (stored.env as Record<string, unknown>)
				: undefined;
		const storedBaseUrl =
			typeof storedEnv?.MAGPIE_BASE_URL === "string" && storedEnv.MAGPIE_BASE_URL.trim()
				? storedEnv.MAGPIE_BASE_URL.trim()
				: undefined;
		const storedKey = typeof stored?.key === "string" && stored.key.trim() ? stored.key.trim() : undefined;
		const envBaseUrl = this.#env.MAGPIE_BASE_URL?.trim() || undefined;
		const envApiKey = this.#env.MAGPIE_API_KEY?.trim() || undefined;

		const hasExplicitConfig = Boolean(stored || envBaseUrl || envApiKey);
		if (!hasExplicitConfig) {
			const hasDiscoveredModels = runtime ? this.#getMagpieCatalogModels(runtime).length > 0 : false;
			const hasRuntimeAuth = runtime?.hasConfiguredAuth?.("magpie") === true;
			if (!hasDiscoveredModels && !hasRuntimeAuth) {
				throw new NodeError("magpie_unconfigured", "Magpie is not configured on this node.");
			}
		}

		let config: { origin: string; apiKey?: string };
		try {
			config = readConfig({
				MAGPIE_BASE_URL: storedBaseUrl ?? envBaseUrl,
				MAGPIE_API_KEY: storedKey ?? envApiKey,
			});
		} catch {
			throw new NodeError("magpie_unconfigured", "Magpie gateway configuration is invalid.");
		}
		if (!config.apiKey) {
			throw new NodeError("magpie_unconfigured", "Magpie API key is required for a non-loopback gateway.");
		}
		return { origin: config.origin, apiKey: config.apiKey };
	}

	/**
	 * `magpie.quota`: resolves this node's configured Magpie connection + live model catalog,
	 * queries Magpie subscription quota with a bounded abort timeout, and returns a sanitized
	 * `MagpieQuotaResult` without ever exposing API keys or account identifiers.
	 */
	async magpieQuota(params?: { selectedModelId?: string; refreshCatalog?: boolean }): Promise<MagpieQuotaResult> {
		const existingRuntime = this.#runtimePromise ? await this.#runtimePromise.catch(() => undefined) : undefined;
		const connection = this.#resolveMagpieConnection(existingRuntime);

		const controller = new AbortController();
		this.#activeQuotaControllers.add(controller);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error("Magpie quota request timed out."));
		}, this.#quotaTimeoutMs);
		timer.unref();

		const abortWait = new Promise<never>((_resolve, reject) => {
			const onAbort = () => reject(new Error("aborted"));
			if (controller.signal.aborted) onAbort();
			else controller.signal.addEventListener("abort", onAbort, { once: true });
		});
		// Prevent unhandled rejections if the main path finishes first.
		abortWait.catch(() => {});

		try {
			let catalog: MagpieModel[] = [];
			let pickerModels: readonly RawModelLike[] = [];
			try {
				const runtime = await Promise.race([this.#runtime(), abortWait]);
				catalog = this.#getMagpieCatalogModels(runtime);
				if ((params?.refreshCatalog || catalog.length === 0) && runtime.getProviders().some((p) => p.id === "magpie")) {
					await Promise.race([this.#refreshMagpie(params?.refreshCatalog === true, controller.signal), abortWait]);
					catalog = this.#getMagpieCatalogModels(runtime);
				}
				pickerModels = runtime.getModels ? runtime.getModels("magpie") : [];
			} catch {
				// Proceed with whatever catalog we have; provider-level quota still works without /v1/models.
			}

			if (controller.signal.aborted) {
				throw new NodeError("quota_unavailable", timedOut ? "Magpie quota request timed out." : "Magpie quota request cancelled.");
			}

			const report = await fetchMagpieQuotaReport({
				connection,
				catalog,
				...(params?.selectedModelId ? { selectedModelId: params.selectedModelId } : {}),
				signal: controller.signal,
			});
			return toWireQuotaReport(report, catalog, pickerModels);
		} catch (error) {
			if (error instanceof NodeError) throw error;
			if (timedOut) {
				throw new NodeError("quota_unavailable", "Magpie quota request timed out.");
			}
			if (error instanceof QuotaLookupError) {
				throw new NodeError("quota_unavailable", sanitizeQuotaErrorMessage(error.message, connection.apiKey));
			}
			throw new NodeError("quota_unavailable", "Magpie quota is currently unavailable.");
		} finally {
			clearTimeout(timer);
			this.#activeQuotaControllers.delete(controller);
		}
	}

	cancelPeer(peer: ModelsPeer): void {
		for (const active of this.#activeLogins.values()) {
			if (active.peer === peer) {
				active.controller.abort(new Error("peer disconnected"));
			}
		}
	}

	async dispose(): Promise<void> {
		for (const active of this.#activeLogins.values()) {
			active.controller.abort(new Error("daemon shutting down"));
		}
		this.#activeLogins.clear();
		for (const controller of this.#activeQuotaControllers) {
			controller.abort(new Error("daemon shutting down"));
		}
		this.#activeQuotaControllers.clear();
		if (this.#runtimePromise) {
			const runtime = await this.#runtimePromise.catch(() => undefined);
			await runtime?.settleCredentialWrites?.();
		}
	}
}
