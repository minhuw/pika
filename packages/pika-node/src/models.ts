/**
 * Cancelable `models.*` provider auth bridge (RFC-004 §3.3.3):
 * - Bridges `ModelRuntime.login(providerId, authType, interaction)` using `@earendil-works/pi-ai` `AuthInteraction`
 * - Supports `models.status`, `models.login_start`, `models.login_event`, `models.login_prompt` / `models.login_respond`,
 *   `models.login_cancel` / `models.login_prompt_cancel` (`AbortSignal` + `60 s` prompt timeout), `models.logout`,
 *   and `models.sync_magpie` (writes freshly provided creds into `0600` `$PIKA_NODE_HOME/agent/auth.json`,
 *   never reading stored secrets back out).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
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
	toBase64Url,
	type AgentModelCost,
	type AgentModelOption,
	type AgentModelProviderCatalog,
	type AgentThinkingLevel,
	type ImagesGenerateResult,
	type ImagesListModelsResult,
	type ImagesReadResult,
	type MagpieImageModel,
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
import { redactSecrets } from "./diagnostics.ts";
import { NodeError } from "./errors.ts";
import { deleteSyncState, readSyncState, writeSyncState } from "./node-db.ts";
import { ensureDirs, writeAtomic, type Paths } from "./paths.ts";

const MAGPIE_REFRESH_COOLDOWN_MS = 10_000;
export const DEFAULT_MAGPIE_QUOTA_TIMEOUT_MS = 10_000;
export const DEFAULT_MAGPIE_IMAGE_TIMEOUT_MS = 120_000;
export const MAGPIE_IMAGE_JOB_TTL_MS = 5 * 60_000;
export const MAX_MAGPIE_IMAGE_CHUNK_BYTES = 256 * 1024;
export const MAX_MAGPIE_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_MAGPIE_IMAGE_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_MAGPIE_IMAGE_JOBS = 16;
const MAX_RELEASED_IMAGE_JOBS = 4096;
const DEFAULT_MAGPIE_IMAGE_MODEL = "grok/grok-imagine-image";

function normalizeMagpieBaseUrl(raw: string | null | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const cleaned = trimmed.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
	return cleaned || undefined;
}

function isLoopbackBaseUrl(baseUrl: string | undefined): boolean {
	return !baseUrl || /^https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?$/i.test(baseUrl);
}

function isMagpieLocalId(providerId: string): boolean {
	return /^magpie-local(?:-\d+|-migrated)?$/i.test(providerId);
}

function isMagpieSnapshotEntry(providerId: string, entry: ProviderSnapshotEntry): boolean {
	if (providerId.toLowerCase() === "magpie") return true;
	if (entry.kind === "magpie") return true;
	if (entry.kind === "direct") return false;
	return isMagpieLocalId(providerId);
}

function sanitizeSnapshotModel(
	raw: unknown,
	defaults: { contextWindow?: number; maxTokens?: number },
): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	const id = typeof rec.id === "string" ? rec.id.trim() : "";
	if (!id) return undefined;
	const out: Record<string, unknown> = { id };
	if (typeof rec.name === "string" && rec.name.trim()) out.name = rec.name.trim();
	if (typeof rec.api === "string" && rec.api.trim()) out.api = rec.api.trim();
	if (typeof rec.baseUrl === "string" && rec.baseUrl.trim()) out.baseUrl = rec.baseUrl.trim();
	if (typeof rec.reasoning === "boolean") out.reasoning = rec.reasoning;
	const cw =
		typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) && rec.contextWindow > 0
			? rec.contextWindow
			: defaults.contextWindow;
	if (cw !== undefined) out.contextWindow = cw;
	const mt =
		typeof rec.maxTokens === "number" && Number.isFinite(rec.maxTokens) && rec.maxTokens > 0
			? rec.maxTokens
			: defaults.maxTokens;
	if (mt !== undefined) out.maxTokens = mt;
	if (Array.isArray(rec.input)) {
		const modalities = rec.input.filter((v): v is "text" | "image" => v === "text" || v === "image");
		if (modalities.length > 0) out.input = modalities;
	}
	if (rec.cost && typeof rec.cost === "object" && !Array.isArray(rec.cost)) {
		const c = rec.cost as Record<string, unknown>;
		if (
			typeof c.input === "number" &&
			Number.isFinite(c.input) &&
			c.input >= 0 &&
			typeof c.output === "number" &&
			Number.isFinite(c.output) &&
			c.output >= 0 &&
			typeof c.cacheRead === "number" &&
			Number.isFinite(c.cacheRead) &&
			c.cacheRead >= 0 &&
			typeof c.cacheWrite === "number" &&
			Number.isFinite(c.cacheWrite) &&
			c.cacheWrite >= 0
		) {
			out.cost = { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite };
		}
	}
	if (rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)) {
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(rec.headers as Record<string, unknown>)) {
			if (typeof v === "string") headers[k] = v;
		}
		if (Object.keys(headers).length > 0) out.headers = headers;
	}
	if (rec.compat && typeof rec.compat === "object" && !Array.isArray(rec.compat)) {
		out.compat = rec.compat;
	}
	if (rec.thinkingLevelMap && typeof rec.thinkingLevelMap === "object" && !Array.isArray(rec.thinkingLevelMap)) {
		out.thinkingLevelMap = rec.thinkingLevelMap;
	}
	return out;
}

/** RFC-016 §6.1 unified provider snapshot entry (full descriptors + decrypted credentials over TLS). */
export interface ProviderSnapshotEntry {
	providerId: string;
	kind?: "magpie" | "direct";
	api?: string;
	baseUrl?: string;
	headers?: Record<string, string>;
	models?: unknown[];
	credentials?: unknown;
	credential?: unknown;
	apiKey?: string;
	key?: string;
	deleted?: boolean;
	disabled?: boolean;
	enabled?: boolean;
	[key: string]: unknown;
}

export interface ProviderSnapshotPayload {
	tenantId: string;
	pairingGen: number;
	snapshotRev: number;
	snapshotLoaded: true;
	providers: ProviderSnapshotEntry[];
}

export interface ProviderSnapshotState {
	revision: number;
	tenantId?: string;
	pairingGen?: number;
	loaded: boolean;
	providerCount?: number;
	modelCount?: number;
	syncedAt?: number;
	managedAuthIds?: string[];
	managedModelIds?: string[];
}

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
	thinkingLevelMap?: Partial<Record<AgentThinkingLevel, string | null>>;
	contextWindow?: number;
	cost?: RawModelCostLike;
}

const EXTENDED_THINKING_LEVELS: readonly AgentThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Matches `@earendil-works/pi-ai` `getSupportedThinkingLevels(model)` so clients only offer levels the runtime accepts. */
export function supportedThinkingLevelsOf(model: RawModelLike): AgentThinkingLevel[] | undefined {
	if (model.reasoning === false) return ["off"];
	if (model.reasoning !== true) return undefined;
	return EXTENDED_THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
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
	imageTimeoutMs?: number;
	imageJobTtlMs?: number;
	imageMaxTotalBytes?: number;
	/** Optional environment override for deterministic tests. */
	env?: NodeJS.ProcessEnv;
	/** Optional runtime override for deterministic tests. */
	runtimeFactory?: () => Promise<ModelsRuntimeLike>;
	/** Optional fetch override for deterministic image RPC tests. */
	fetchFn?: typeof fetch;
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
		const thinkingLevels = supportedThinkingLevelsOf(m);
		return {
			id: m.id,
			...(name ? { name } : {}),
			...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
			...(thinkingLevels ? { thinkingLevels } : {}),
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

interface MagpieImageJob {
	jobId: string;
	createdAt: number;
	expiresAt: number;
	status: "running" | "done" | "error";
	model?: string;
	mimeType?: string;
	totalBytes?: number;
	bytes?: Buffer;
	error?: string;
	cancelled: boolean;
	cancelReason?: string;
	promise?: Promise<ImagesGenerateResult>;
	controller?: AbortController;
	timer?: NodeJS.Timeout;
}

function cleanGatewayMetadata(raw: unknown, maxLen: number, secret?: string): string {
	if (typeof raw !== "string") return "";
	if (secret && secret.length >= 4 && raw.includes(secret)) return "";
	return cleanQuotaLine(redactSecrets(raw), maxLen);
}

function sanitizeImageErrorMessage(message: unknown, secret?: string): string {
	const text = message instanceof Error ? message.message : typeof message === "string" ? message : "";
	const cleaned = cleanQuotaLine(redactSecrets(text), 512);
	if (!cleaned) return "Magpie image request failed.";
	if (secret && secret.length >= 4 && (text.includes(secret) || cleaned.includes(secret))) return "Magpie image request failed.";
	return cleaned;
}

function imageUpstreamError(status: number, bodyText: string, secret?: string): string {
	if (secret && secret.length >= 4 && bodyText.includes(secret)) return `Magpie returned HTTP ${status}.`;
	const safeBody = cleanQuotaLine(redactSecrets(bodyText), 200);
	return safeBody ? `Magpie returned HTTP ${status}: ${safeBody}` : `Magpie returned HTTP ${status}.`;
}

function detectImageMimeType(bytes: Buffer): string | undefined {
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) return "image/png";
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
	if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
	if (bytes.length >= 6) {
		const head = bytes.subarray(0, 6).toString("ascii");
		if (head === "GIF87a" || head === "GIF89a") return "image/gif";
	}
	return undefined;
}

function decodeImagePayload(raw: string): { bytes: Buffer; mimeType: string } | undefined {
	const cleaned = raw.trim().replace(/^data:[^,]+,/, "").replace(/\s+/g, "");
	if (!cleaned || cleaned.length > Math.ceil((MAX_MAGPIE_IMAGE_BYTES * 4) / 3) + 64) return undefined;
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) return undefined;
	const bytes = Buffer.from(cleaned, "base64");
	if (bytes.length === 0) return undefined;
	const mimeType = detectImageMimeType(bytes);
	if (!mimeType) return undefined;
	return { bytes, mimeType };
}

export class ModelsManager {
	#options: ModelsManagerOptions;
	#promptTimeoutMs: number;
	#quotaTimeoutMs: number;
	#imageTimeoutMs: number;
	#imageJobTtlMs: number;
	#imageMaxTotalBytes: number;
	#imageShuttingDown = false;
	#env: NodeJS.ProcessEnv;
	#fetch: typeof fetch;
	#runtimePromise: Promise<ModelsRuntimeLike> | undefined;
	#magpieRefreshPromise: Promise<{ modelCount: number; error?: string }> | undefined;
	#lastMagpieRefreshAt = 0;
	#activeLogins = new Map<string, ActiveLogin>();
	#activeQuotaControllers = new Set<AbortController>();
	#activeImageControllers = new Set<AbortController>();
	#imageJobs = new Map<string, MagpieImageJob>();
	#releasedImageJobs = new Map<string, number>();
	#releasedImageJobTimers = new Map<string, NodeJS.Timeout>();
	#imageQueue: Promise<unknown> = Promise.resolve();
	#modelInfoCache = new Map<string, CachedModelMetadata>();

	constructor(options: ModelsManagerOptions) {
		this.#options = options;
		this.#promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
		this.#quotaTimeoutMs = options.quotaTimeoutMs ?? DEFAULT_MAGPIE_QUOTA_TIMEOUT_MS;
		this.#imageTimeoutMs = options.imageTimeoutMs ?? DEFAULT_MAGPIE_IMAGE_TIMEOUT_MS;
		this.#imageJobTtlMs = Math.max(1, options.imageJobTtlMs ?? MAGPIE_IMAGE_JOB_TTL_MS);
		this.#imageMaxTotalBytes = Math.max(0, options.imageMaxTotalBytes ?? MAX_MAGPIE_IMAGE_TOTAL_BYTES);
		this.#env = options.env ?? process.env;
		this.#fetch = options.fetchFn ?? ((input, init) => fetch(input, init));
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
							modelsPath: join(this.#options.paths.agentDir, "models.json"),
							refreshOnCreate: false,
						});
						try {
							const magpie = createMagpieProvider(this.#env);
							// `registerNativeProvider` fires an un-awaited `void this.refresh({ allowNetwork: false })`.
							// Settle that initial local refresh before returning so an immediate `#refreshMagpie(true)`
							// never races with `adoptCatalog()` (`epoch++`) and silently aborts `/v1/models` discovery.
							const pendingRefreshes: Promise<unknown>[] = [];
							const origRefresh = runtime.refresh.bind(runtime);
							runtime.refresh = ((...args) => {
								const p = origRefresh(...args);
								pendingRefreshes.push(p);
								return p;
							}) as typeof runtime.refresh;
							try {
								runtime.registerNativeProvider(magpie as unknown as Provider);
							} finally {
								runtime.refresh = origRefresh;
							}
							if (pendingRefreshes.length > 0) {
								await Promise.allSettled(pendingRefreshes);
							}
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

	#readModelsFileObject(): {
		existed: boolean;
		doc: Record<string, unknown>;
		providers: Record<string, unknown>;
	} {
		const modelsPath = join(this.#options.paths.agentDir, "models.json");
		if (!existsSync(modelsPath)) return { existed: false, doc: {}, providers: {} };
		try {
			const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return { existed: true, doc: {}, providers: {} };
			}
			const doc = parsed as Record<string, unknown>;
			const rawProviders = doc.providers;
			const providers =
				rawProviders && typeof rawProviders === "object" && !Array.isArray(rawProviders)
					? { ...(rawProviders as Record<string, unknown>) }
					: {};
			return { existed: true, doc, providers };
		} catch {
			return { existed: true, doc: {}, providers: {} };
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
		const hasMagpieEnv = Boolean(this.#env.MAGPIE_BASE_URL?.trim() || this.#env.MAGPIE_API_KEY?.trim());
		const providers: AgentModelProviderCatalog[] = [];

		for (const p of runtime.getProviders()) {
			const models = mapModelOptions(runtime.getModels ? runtime.getModels(p.id) : (p.getModels?.() ?? []));
			// `createMagpieProvider` synthesizes a loopback fallback (`127.0.0.1:3425` / `"magpie-pi"`)
			// in `auth.apiKey.resolve`, so `runtime.hasConfiguredAuth("magpie")` is always true even
			// when Magpie is completely unconfigured; require stored auth, explicit env, or discovered models.
			const configured =
				configuredIds.has(p.id) ||
				(p.id === "magpie" ? hasMagpieEnv || models.length > 0 : runtime.hasConfiguredAuth?.(p.id) === true);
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

	readProviderSnapshotState(): ProviderSnapshotState | undefined {
		try {
			const raw = readSyncState(this.#options.paths.db, "providers_snapshot");
			if (!raw) return undefined;
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			const rec = parsed as Record<string, unknown>;
			if (typeof rec.revision !== "number") return undefined;
			const readIdList = (rawVal: unknown): string[] | undefined => {
				if (!Array.isArray(rawVal)) return undefined;
				return rawVal.filter((v): v is string => typeof v === "string" && v.length > 0);
			};
			const managedAuthIds = readIdList(rec.managedAuthIds);
			const managedModelIds = readIdList(rec.managedModelIds);
			return {
				revision: rec.revision,
				loaded: rec.loaded === true,
				...(typeof rec.tenantId === "string" ? { tenantId: rec.tenantId } : {}),
				...(typeof rec.pairingGen === "number" ? { pairingGen: rec.pairingGen } : {}),
				...(typeof rec.providerCount === "number" ? { providerCount: rec.providerCount } : {}),
				...(typeof rec.modelCount === "number" ? { modelCount: rec.modelCount } : {}),
				...(typeof rec.syncedAt === "number" ? { syncedAt: rec.syncedAt } : {}),
				...(managedAuthIds ? { managedAuthIds } : {}),
				...(managedModelIds ? { managedModelIds } : {}),
			};
		} catch {
			return undefined;
		}
	}

	#writeProviderSnapshotState(state: ProviderSnapshotState): void {
		try {
			ensureDirs(this.#options.paths);
			writeSyncState(this.#options.paths.db, "providers_snapshot", JSON.stringify(state));
		} catch {
			// Best effort.
		}
	}

	/**
	 * Applies an authoritative `(tenantId, pairingGen, snapshotRev)` provider snapshot from
	 * `/api/node/sync/providers` using ownership-scoped merging into `0600` `agent/auth.json` +
	 * `agent/models.json` (updating/removing ONLY cloud-managed provider IDs while preserving
	 * unrelated local OAuth logins and custom local models across both rev-0 and non-empty syncs),
	 * resets the daemon `ModelRuntime` when disk state changed, and persists the committed snapshot.
	 */
	async applyProviderSnapshot(payload: ProviderSnapshotPayload): Promise<{
		revision: number;
		providerCount: number;
		modelCount: number;
	}> {
		ensureDirs(this.#options.paths);
		const prevState = this.readProviderSnapshotState();
		const prevManagedAuthIds = new Set(prevState?.managedAuthIds ?? []);
		if (!prevState && payload.snapshotRev > 0 && this.readStoredMagpieSyncState()) {
			prevManagedAuthIds.add("magpie");
		}
		const prevManagedModelIds = new Set(prevState?.managedModelIds ?? []);
		const rawProviders = Array.isArray(payload.providers) ? payload.providers : [];

		const cloudAuth: Record<string, unknown> = {};
		const cloudModelProviders: Record<string, unknown> = {};
		let providerCount = 0;
		let modelCount = 0;

		interface MagpieCandidate {
			providerId: string;
			baseUrl?: string;
			key?: string;
			env: Record<string, string>;
			entry: ProviderSnapshotEntry;
			credential: Record<string, unknown>;
		}
		let canonicalMagpie: MagpieCandidate | undefined;
		let preferredLocalMagpie: MagpieCandidate | undefined;
		let fallbackLocalMagpie: MagpieCandidate | undefined;
		const nonCanonicalMagpieEntries: MagpieCandidate[] = [];

		const writeDirectEntry = (
			providerId: string,
			entry: ProviderSnapshotEntry,
			credential: Record<string, unknown>,
			cleanKey: string | undefined,
			requireExplicitModels: boolean,
		): boolean => {
			const trimmedBaseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl.trim() : "";
			const cleanHeaders: Record<string, string> = {};
			if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
				for (const [hk, hv] of Object.entries(entry.headers)) {
					if (typeof hv === "string") cleanHeaders[hk] = hv;
				}
			}
			const providerDefaults = {
				...(typeof entry.contextWindow === "number" && Number.isFinite(entry.contextWindow) && entry.contextWindow > 0
					? { contextWindow: entry.contextWindow }
					: {}),
				...(typeof entry.maxTokens === "number" && Number.isFinite(entry.maxTokens) && entry.maxTokens > 0
					? { maxTokens: entry.maxTokens }
					: {}),
			};
			const cleanModels = Array.isArray(entry.models)
				? entry.models
						.map((m) => sanitizeSnapshotModel(m, providerDefaults))
						.filter((m): m is Record<string, unknown> => m !== undefined)
				: [];
			if (requireExplicitModels && cleanModels.length === 0) {
				return false;
			}

			const directCred: Record<string, unknown> = { ...credential };
			if (cleanKey) directCred.key = cleanKey;
			if (!directCred.type && (cleanKey || typeof entry.baseUrl === "string")) {
				directCred.type = "api_key";
			}
			if (trimmedBaseUrl || Object.keys(cleanHeaders).length > 0) {
				const env =
					directCred.env && typeof directCred.env === "object" && !Array.isArray(directCred.env)
						? { ...(directCred.env as Record<string, string>) }
						: {};
				if (trimmedBaseUrl && !env.BASE_URL) env.BASE_URL = trimmedBaseUrl;
				for (const [hk, hv] of Object.entries(cleanHeaders)) {
					if (/^[A-Za-z0-9_-]+$/.test(hk)) env[`HEADER_${hk.toUpperCase().replace(/-/g, "_")}`] = hv;
				}
				if (Object.keys(env).length > 0) directCred.env = env;
			}
			if (directCred.type === "oauth" || directCred.type === "api_key") {
				cloudAuth[providerId] = directCred;
			}

			const descriptor: Record<string, unknown> = {};
			if (typeof entry.name === "string" && entry.name.trim()) descriptor.name = entry.name.trim();
			if (typeof entry.api === "string" && entry.api.trim()) descriptor.api = entry.api.trim();
			if (trimmedBaseUrl) descriptor.baseUrl = trimmedBaseUrl;
			if (Object.keys(cleanHeaders).length > 0) descriptor.headers = cleanHeaders;
			if (cleanModels.length > 0) {
				descriptor.models = cleanModels;
				modelCount += cleanModels.length;
			}
			if (descriptor.baseUrl || descriptor.headers || descriptor.models) {
				cloudModelProviders[providerId] = descriptor;
			}
			providerCount++;
			return true;
		};

		for (const entry of rawProviders) {
			if (!entry || typeof entry !== "object") continue;
			const providerId = typeof entry.providerId === "string" ? entry.providerId.trim() : "";
			if (!providerId) continue;
			if (entry.deleted === true || entry.disabled === true || entry.enabled === false) continue;
			const rawCredential = entry.credentials ?? entry.credential;
			let credential: Record<string, unknown>;
			if (typeof rawCredential === "string") {
				credential = { type: "api_key", key: rawCredential };
			} else if (rawCredential && typeof rawCredential === "object" && !Array.isArray(rawCredential)) {
				credential = { ...(rawCredential as Record<string, unknown>) };
			} else {
				credential = {};
			}
			const rawKey =
				typeof credential.key === "string"
					? credential.key
					: typeof credential.apiKey === "string"
						? credential.apiKey
						: typeof entry.apiKey === "string"
							? entry.apiKey
							: typeof entry.key === "string"
								? entry.key
								: undefined;
			delete credential.apiKey;
			const cleanKey = rawKey?.trim() || undefined;

			// Astra 6.3 P1-1: Magpie gateway entries MUST NEVER be written as model-less stubs
			// into `models.json`, and canonical `"magpie"` MUST NEVER be written into `models.json`
			// at all (`assertNativeCatalog()` throws if `providers.magpie` exists). Collect enabled
			// Magpie entries first so a migrated local/node Magpie entry (`providerId !== "magpie"`,
			// e.g. `"magpie-local"`) is preferred for `auth.magpie` over Cloud's public `"magpie"`.
			if (isMagpieSnapshotEntry(providerId, entry)) {
				const existingEnv =
					credential.env && typeof credential.env === "object" && !Array.isArray(credential.env)
						? { ...(credential.env as Record<string, string>) }
						: {};
				const cleanBaseUrl =
					normalizeMagpieBaseUrl(typeof entry.baseUrl === "string" ? entry.baseUrl : undefined) ??
					normalizeMagpieBaseUrl(existingEnv.MAGPIE_BASE_URL);
				if (!cleanBaseUrl && !cleanKey) continue;
				const candidate: MagpieCandidate = {
					providerId,
					...(cleanBaseUrl ? { baseUrl: cleanBaseUrl } : {}),
					...(cleanKey ? { key: cleanKey } : {}),
					env: existingEnv,
					entry,
					credential,
				};
				if (providerId.toLowerCase() === "magpie") {
					canonicalMagpie = candidate;
				} else {
					if (isMagpieLocalId(providerId) && !preferredLocalMagpie) {
						preferredLocalMagpie = candidate;
					} else if (!fallbackLocalMagpie) {
						fallbackLocalMagpie = candidate;
					}
					nonCanonicalMagpieEntries.push(candidate);
				}
				continue;
			}

			writeDirectEntry(providerId, entry, credential, cleanKey, false);
		}

		const selectedMagpie = preferredLocalMagpie ?? fallbackLocalMagpie ?? canonicalMagpie;
		if (selectedMagpie) {
			// Astra 6.3 P1-1: NEVER pair a key-only local/node Magpie entry (`selectedMagpie.baseUrl === undefined`)
			// with `canonicalMagpie.baseUrl` — omitting `MAGPIE_BASE_URL` keeps `magpie-provider` targeting the
			// node's own default local origin (`http://127.0.0.1:3425` / ambient env) instead of leaking the node
			// key to a separately configured public Cloud origin.
			const effectiveBaseUrl = selectedMagpie.baseUrl;
			const effectiveKey = selectedMagpie.key ?? (isLoopbackBaseUrl(effectiveBaseUrl) ? "magpie-pi" : undefined);
			const env: Record<string, string> = { ...selectedMagpie.env };
			if (effectiveBaseUrl) {
				env.MAGPIE_BASE_URL = effectiveBaseUrl;
			} else {
				delete env.MAGPIE_BASE_URL;
			}
			cloudAuth.magpie = {
				type: "api_key",
				...(effectiveKey ? { key: effectiveKey } : {}),
				...(Object.keys(env).length > 0 ? { env } : {}),
			};
			providerCount++;
		}

		// Non-primary Magpie entries are NEVER written as model-less stubs into `models.json`;
		// only emit an additional non-selected entry if it explicitly carries non-empty `models[]`.
		for (const candidate of nonCanonicalMagpieEntries) {
			if (candidate === selectedMagpie) continue;
			writeDirectEntry(candidate.providerId, candidate.entry, candidate.credential, candidate.key, true);
		}

		// Astra 6.3 P1-2: Ownership-scoped merge — mutate ONLY cloud-managed provider IDs so
		// unrelated local OAuth logins (`agent/auth.json`) and custom local models (`agent/models.json`)
		// survive both empty rev-0 syncs and non-empty cloud snapshots + subsequent cloud removals.
		const nextManagedAuthIds = Object.keys(cloudAuth).sort();
		const nextManagedModelIds = Object.keys(cloudModelProviders).sort();

		const existingAuth = this.#readAuthFileObject();
		const mergedAuth: Record<string, unknown> = { ...existingAuth };
		let removedAuth = false;
		for (const prevId of prevManagedAuthIds) {
			if (!Object.hasOwn(cloudAuth, prevId) && Object.hasOwn(mergedAuth, prevId)) {
				delete mergedAuth[prevId];
				removedAuth = true;
			}
		}
		for (const [id, cred] of Object.entries(cloudAuth)) {
			mergedAuth[id] = cred;
		}
		const authTouched = nextManagedAuthIds.length > 0 || removedAuth;
		if (authTouched) {
			writeAtomic(this.#options.paths.agentAuth, `${JSON.stringify(mergedAuth, null, 2)}\n`, 0o600);
		}

		const modelsPath = join(this.#options.paths.agentDir, "models.json");
		const existingModels = this.#readModelsFileObject();
		const mergedModelProviders: Record<string, unknown> = { ...existingModels.providers };
		let removedModel = false;
		for (const prevId of prevManagedModelIds) {
			if (!Object.hasOwn(cloudModelProviders, prevId) && Object.hasOwn(mergedModelProviders, prevId)) {
				delete mergedModelProviders[prevId];
				removedModel = true;
			}
		}
		for (const [id, descriptor] of Object.entries(cloudModelProviders)) {
			mergedModelProviders[id] = descriptor;
		}
		const modelsTouched = nextManagedModelIds.length > 0 || removedModel;
		if (modelsTouched) {
			if (Object.keys(mergedModelProviders).length > 0) {
				writeAtomic(
					modelsPath,
					`${JSON.stringify({ ...existingModels.doc, providers: mergedModelProviders }, null, 2)}\n`,
					0o600,
				);
			} else if (existingModels.existed) {
				const extraKeys = Object.keys(existingModels.doc).filter((k) => k !== "providers");
				if (extraKeys.length > 0) {
					writeAtomic(
						modelsPath,
						`${JSON.stringify({ ...existingModels.doc, providers: {} }, null, 2)}\n`,
						0o600,
					);
				} else {
					try {
						rmSync(modelsPath, { force: true });
					} catch {
						// Best effort.
					}
				}
			}
		}

		if (authTouched || modelsTouched) {
			await this.#resetRuntime();
		}
		if (Object.hasOwn(cloudAuth, "magpie")) {
			const refreshed = await this.#refreshMagpie(true);
			modelCount += refreshed.modelCount;
		}
		this.#writeProviderSnapshotState({
			revision: payload.snapshotRev,
			tenantId: payload.tenantId,
			pairingGen: payload.pairingGen,
			loaded: true,
			providerCount,
			modelCount,
			syncedAt: Date.now(),
			managedAuthIds: nextManagedAuthIds,
			managedModelIds: nextManagedModelIds,
		});
		return { revision: payload.snapshotRev, providerCount, modelCount };
	}

	/** Wipes cached tenant provider credentials/catalog on safe hard reset / account switch. */
	async clearTenantProviders(): Promise<void> {
		try {
			rmSync(this.#options.paths.agentAuth, { force: true });
		} catch {
			// Best effort.
		}
		try {
			rmSync(join(this.#options.paths.agentDir, "models.json"), { force: true });
		} catch {
			// Best effort.
		}
		try {
			rmSync(join(this.#options.paths.agentDir, "models-store.json"), { force: true });
		} catch {
			// Best effort.
		}
		try {
			deleteSyncState(this.#options.paths.db, "providers_snapshot");
		} catch {
			// Best effort.
		}
		try {
			deleteSyncState(this.#options.paths.db, "magpie");
		} catch {
			// Best effort.
		}
		await this.#resetRuntime();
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
			// Do not trust `runtime.hasConfiguredAuth("magpie")` here: `createMagpieProvider`'s
			// `auth.apiKey.resolve` always falls back to `http://127.0.0.1:3425` / `"magpie-pi"`,
			// which would turn an unconfigured node into a failing `quota_unavailable` request
			// once `agent.models` initializes the runtime.
			const hasDiscoveredModels = runtime ? this.#getMagpieCatalogModels(runtime).length > 0 : false;
			if (!hasDiscoveredModels) {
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

	/** True when this node has an explicit Magpie gateway connection (for `magpie-images` capability). */
	magpieImagesAvailable(): boolean {
		try {
			this.#resolveMagpieConnection(undefined);
			return true;
		} catch {
			return false;
		}
	}

	async #resolveMagpieImageConnection(): Promise<MagpieConnection> {
		const existingRuntime = this.#runtimePromise ? await this.#runtimePromise.catch(() => undefined) : undefined;
		return this.#resolveMagpieConnection(existingRuntime);
	}

	#discardImageJob(job: MagpieImageJob, reason: string): void {
		job.cancelled = true;
		job.cancelReason = reason;
		if (job.timer) {
			clearTimeout(job.timer);
			job.timer = undefined;
		}
		job.controller?.abort(new Error(reason));
		job.bytes = undefined;
		if (this.#imageJobs.get(job.jobId) === job) this.#imageJobs.delete(job.jobId);
	}

	#clearReleasedImageJobTimer(jobId: string): void {
		const timer = this.#releasedImageJobTimers.get(jobId);
		if (!timer) return;
		clearTimeout(timer);
		this.#releasedImageJobTimers.delete(jobId);
	}

	#pruneReleasedImageJobs(now: number): void {
		for (const [jobId, expiresAt] of [...this.#releasedImageJobs]) {
			if (expiresAt > now) continue;
			this.#clearReleasedImageJobTimer(jobId);
			this.#releasedImageJobs.delete(jobId);
		}
	}

	#recordReleasedImageJob(jobId: string, expiresAt: number): void {
		const now = Date.now();
		this.#pruneReleasedImageJobs(now);
		this.#clearReleasedImageJobTimer(jobId);
		this.#releasedImageJobs.delete(jobId);
		this.#releasedImageJobs.set(jobId, expiresAt);
		const timer = setTimeout(() => {
			this.#releasedImageJobTimers.delete(jobId);
			if (this.#releasedImageJobs.get(jobId) === expiresAt) this.#releasedImageJobs.delete(jobId);
		}, Math.max(0, expiresAt - now));
		timer.unref();
		this.#releasedImageJobTimers.set(jobId, timer);
		while (this.#releasedImageJobs.size > MAX_RELEASED_IMAGE_JOBS) {
			const oldest = this.#releasedImageJobs.keys().next().value;
			if (oldest === undefined) break;
			this.#releasedImageJobs.delete(oldest);
			this.#clearReleasedImageJobTimer(oldest);
		}
	}

	#releasedImageJobError(jobId: string): NodeError | undefined {
		const now = Date.now();
		this.#pruneReleasedImageJobs(now);
		const expiresAt = this.#releasedImageJobs.get(jobId);
		if (expiresAt === undefined || expiresAt <= now) return undefined;
		return new NodeError("conflict", "Image job already released; use a new jobId to generate again");
	}

	#pruneExpiredImageJobs(now: number): void {
		for (const job of [...this.#imageJobs.values()]) {
			if (job.expiresAt > now) continue;
			this.#discardImageJob(job, "Magpie image job expired.");
		}
	}

	#scheduleImageJobExpiry(job: MagpieImageJob): void {
		if (job.timer) {
			clearTimeout(job.timer);
			job.timer = undefined;
		}
		if (this.#imageJobs.get(job.jobId) !== job) return;
		const delay = Math.max(0, job.expiresAt - Date.now());
		job.timer = setTimeout(() => {
			job.timer = undefined;
			if (this.#imageJobs.get(job.jobId) !== job) return;
			this.#discardImageJob(job, "Magpie image job expired.");
		}, delay);
		job.timer.unref();
	}

	#imageTotalBytes(): number {
		let total = 0;
		for (const job of this.#imageJobs.values()) total += job.bytes?.length ?? 0;
		return total;
	}

	/** Bounded image-job accounting for diagnostics/tests. */
	imageJobStats(): { jobs: number; bufferedBytes: number } {
		return { jobs: this.#imageJobs.size, bufferedBytes: this.#imageTotalBytes() };
	}

	#imageJobResult(job: MagpieImageJob): ImagesGenerateResult {
		if (job.status === "done") {
			return {
				jobId: job.jobId,
				status: "done",
				...(job.totalBytes !== undefined ? { totalBytes: job.totalBytes } : {}),
				...(job.mimeType ? { mimeType: job.mimeType } : {}),
				...(job.model ? { model: job.model } : {}),
			};
		}
		if (job.status === "error") {
			return {
				jobId: job.jobId,
				status: "error",
				...(job.model ? { model: job.model } : {}),
				...(job.error ? { error: job.error } : {}),
			};
		}
		return { jobId: job.jobId, status: "running", ...(job.model ? { model: job.model } : {}) };
	}

	/** `images.listModels`: lists image models from Magpie; credentials stay on the node. */
	async imagesListModels(): Promise<ImagesListModelsResult> {
		const connection = await this.#resolveMagpieImageConnection();
		const controller = new AbortController();
		this.#activeImageControllers.add(controller);
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error("Magpie image model listing timed out."));
		}, this.#imageTimeoutMs);
		timer.unref();
		try {
			const res = await this.#fetch(`${connection.origin}/v1/models?kind=image`, {
				method: "GET",
				headers: { Authorization: `Bearer ${connection.apiKey}`, Accept: "application/json" },
				signal: controller.signal,
			});
			if (!res.ok) {
				const bodyText = await res.text().catch(() => "");
				throw new NodeError("io", imageUpstreamError(res.status, bodyText, connection.apiKey));
			}
			const body = (await res.json().catch(() => undefined)) as unknown;
			const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
			const models: MagpieImageModel[] = [];
			if (Array.isArray(data)) {
				for (const item of data) {
					if (!item || typeof item !== "object") continue;
					const rec = item as Record<string, unknown>;
					const rawId = typeof rec.id === "string" ? rec.id : "";
					if (!rawId || /[\x00-\x1f\x7f-\x9f]/.test(rawId)) continue;
					const id = cleanGatewayMetadata(rawId, 160, connection.apiKey);
					if (!id) continue;
					const rawName =
						typeof rec.name === "string" ? rec.name : typeof rec.display_name === "string" ? rec.display_name : "";
					const rawOwnedBy =
						typeof rec.owned_by === "string" ? rec.owned_by : typeof rec.ownedBy === "string" ? rec.ownedBy : "";
					const rawLabel = typeof rec.label === "string" ? rec.label : "";
					const name = cleanGatewayMetadata(rawName, 160, connection.apiKey);
					const ownedBy = cleanGatewayMetadata(rawOwnedBy, 160, connection.apiKey);
					const label = cleanGatewayMetadata(rawLabel, 160, connection.apiKey);
					models.push({
						id,
						...(name ? { name } : {}),
						...(ownedBy ? { ownedBy } : {}),
						...(label ? { label } : {}),
					});
					if (models.length >= 512) break;
				}
			}
			return { models };
		} catch (error) {
			if (error instanceof NodeError) throw error;
			if (timedOut) throw new NodeError("io", "Magpie image model listing timed out.");
			if (controller.signal.aborted) throw new NodeError("io", "Magpie image model listing cancelled.");
			throw new NodeError("io", sanitizeImageErrorMessage(error, connection.apiKey));
		} finally {
			clearTimeout(timer);
			this.#activeImageControllers.delete(controller);
		}
	}

	/**
	 * `images.generate`: idempotent by `jobId` (existing jobs always replay before capacity checks, never
	 * auto-retries a billable call on reconnect), serialized to one in-flight generation per node, and keeps
	 * decoded bytes in memory only for a bounded TTL with a strict total byte ceiling.
	 */
	async imagesGenerate(params: { jobId: string; model?: string; prompt: string; size?: string }): Promise<ImagesGenerateResult> {
		if (!params.jobId || typeof params.jobId !== "string") throw new NodeError("invalid", "jobId is required");
		if (!params.prompt || typeof params.prompt !== "string" || !params.prompt.trim()) {
			throw new NodeError("invalid", "prompt is required");
		}
		if (this.#imageShuttingDown) throw new NodeError("busy", "node is shutting down");
		const now = Date.now();
		this.#pruneExpiredImageJobs(now);
		const existing = this.#imageJobs.get(params.jobId);
		if (existing) {
			if (existing.promise) return await existing.promise;
			return this.#imageJobResult(existing);
		}
		const released = this.#releasedImageJobError(params.jobId);
		if (released) throw released;
		const connection = await this.#resolveMagpieImageConnection();
		if (this.#imageShuttingDown) throw new NodeError("busy", "node is shutting down");
		const afterAwait = Date.now();
		this.#pruneExpiredImageJobs(afterAwait);
		const existingAfter = this.#imageJobs.get(params.jobId);
		if (existingAfter) {
			if (existingAfter.promise) return await existingAfter.promise;
			return this.#imageJobResult(existingAfter);
		}
		const releasedAfter = this.#releasedImageJobError(params.jobId);
		if (releasedAfter) throw releasedAfter;
		if (this.#imageJobs.size >= MAX_MAGPIE_IMAGE_JOBS) {
			throw new NodeError("busy", "too many active Magpie image jobs; release a finished job or wait for expiry");
		}
		const job: MagpieImageJob = {
			jobId: params.jobId,
			createdAt: afterAwait,
			expiresAt: afterAwait + this.#imageJobTtlMs,
			status: "running",
			cancelled: false,
			...(params.model ? { model: cleanGatewayMetadata(params.model, 256, connection.apiKey) || undefined } : {}),
		};
		this.#imageJobs.set(params.jobId, job);
		this.#scheduleImageJobExpiry(job);
		const finishError = (message: string): ImagesGenerateResult => {
			job.status = "error";
			job.error = message;
			delete job.promise;
			if (this.#imageJobs.get(job.jobId) === job) {
				job.expiresAt = Date.now() + this.#imageJobTtlMs;
				this.#scheduleImageJobExpiry(job);
			}
			return this.#imageJobResult(job);
		};
		const run = async (): Promise<ImagesGenerateResult> => {
			if (job.cancelled || job.expiresAt <= Date.now() || this.#imageShuttingDown) {
				return finishError(job.cancelReason ?? "Magpie image generation cancelled.");
			}
			const controller = new AbortController();
			job.controller = controller;
			this.#activeImageControllers.add(controller);
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort(new Error("Magpie image generation timed out."));
			}, this.#imageTimeoutMs);
			timer.unref();
			try {
				const model = params.model?.trim() || DEFAULT_MAGPIE_IMAGE_MODEL;
				const payload: Record<string, unknown> = { model, prompt: params.prompt, n: 1, response_format: "b64_json" };
				if (params.size) payload.size = params.size;
				if (job.cancelled || job.expiresAt <= Date.now() || this.#imageShuttingDown) {
					return finishError(job.cancelReason ?? "Magpie image generation cancelled.");
				}
				const res = await this.#fetch(`${connection.origin}/v1/images/generations`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${connection.apiKey}`,
						"Content-Type": "application/json",
						Accept: "application/json",
					},
					body: JSON.stringify(payload),
					signal: controller.signal,
				});
				if (job.cancelled || job.expiresAt <= Date.now() || this.#imageShuttingDown) {
					return finishError(job.cancelReason ?? "Magpie image generation cancelled.");
				}
				if (!res.ok) {
					const bodyText = await res.text().catch(() => "");
					throw new Error(imageUpstreamError(res.status, bodyText, connection.apiKey));
				}
				const body = (await res.json().catch(() => undefined)) as unknown;
				if (job.cancelled || this.#imageShuttingDown) {
					return finishError(job.cancelReason ?? "Magpie image generation cancelled.");
				}
				const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
				const data = Array.isArray(rec.data) ? rec.data : [];
				const first = data[0] && typeof data[0] === "object" ? (data[0] as Record<string, unknown>) : undefined;
				const b64 = typeof first?.b64_json === "string" ? first.b64_json : undefined;
				if (!b64) throw new Error("Magpie returned no image data.");
				const decoded = decodeImagePayload(b64);
				if (!decoded) throw new Error("Magpie returned invalid image data.");
				if (decoded.bytes.length > MAX_MAGPIE_IMAGE_BYTES) throw new Error("Magpie returned an image that is too large.");
				const declaredMime = cleanGatewayMetadata(first?.mime_type, 128, connection.apiKey).toLowerCase();
				const normalizedDeclaredMime = declaredMime === "image/jpg" ? "image/jpeg" : declaredMime;
				if (normalizedDeclaredMime && normalizedDeclaredMime !== decoded.mimeType) {
					throw new Error("Magpie returned an image whose media type does not match its data.");
				}
				if (this.#imageTotalBytes() + decoded.bytes.length > this.#imageMaxTotalBytes) {
					throw new Error("Magpie image result exceeds the node buffer limit.");
				}
				const responseModel = cleanGatewayMetadata(rec.model, 256, connection.apiKey);
				const fallbackModel = cleanGatewayMetadata(model, 256, connection.apiKey);
				job.status = "done";
				job.bytes = decoded.bytes;
				job.totalBytes = decoded.bytes.length;
				job.mimeType = decoded.mimeType;
				if (responseModel || fallbackModel) job.model = responseModel || fallbackModel;
				else delete job.model;
				if (this.#imageJobs.get(job.jobId) === job) {
					job.expiresAt = Date.now() + this.#imageJobTtlMs;
					this.#scheduleImageJobExpiry(job);
				}
				delete job.promise;
				return this.#imageJobResult(job);
			} catch (error) {
				const message = timedOut
					? "Magpie image generation timed out."
					: controller.signal.aborted || job.cancelled || this.#imageShuttingDown
						? (job.cancelReason ?? "Magpie image generation cancelled.")
						: sanitizeImageErrorMessage(error, connection.apiKey);
				return finishError(message);
			} finally {
				clearTimeout(timer);
				this.#activeImageControllers.delete(controller);
				job.controller = undefined;
			}
		};
		const previous = this.#imageQueue.catch(() => undefined);
		const promise = previous.then(run, run);
		job.promise = promise;
		this.#imageQueue = promise.then(
			() => undefined,
			() => undefined,
		);
		return await promise;
	}

	/** `images.read`: ranged base64url read capped to 256 KiB raw bytes and the peer producer budget. */
	imagesRead(params: { jobId: string; offset: number; length?: number }, maxJsonBytes?: number): ImagesReadResult {
		const now = Date.now();
		this.#pruneExpiredImageJobs(now);
		const job = this.#imageJobs.get(params.jobId);
		if (!job) throw new NodeError("not_found", "image job not found");
		if (job.status === "running") throw new NodeError("busy", "image is still being generated");
		if (job.status === "error") throw new NodeError("io", job.error ?? "Magpie image generation failed");
		if (!job.bytes) throw new NodeError("not_found", "image result is no longer available");
		const totalBytes = job.bytes.length;
		const offset = Math.max(0, Math.floor(params.offset));
		if (offset >= totalBytes) {
			job.bytes = undefined;
			return { data: "", offset, totalBytes, eof: true };
		}
		const budget = maxJsonBytes ?? 700 * 1024;
		const budgetRawCap = Math.max(1, Math.floor((Math.max(0, budget - 1_024) * 3) / 4));
		const requested = typeof params.length === "number" && Number.isFinite(params.length) ? Math.floor(params.length) : MAX_MAGPIE_IMAGE_CHUNK_BYTES;
		const maxChunk = Math.max(1, Math.min(requested, MAX_MAGPIE_IMAGE_CHUNK_BYTES, budgetRawCap));
		const length = Math.min(maxChunk, totalBytes - offset);
		const data = toBase64Url(job.bytes.subarray(offset, offset + length));
		const eof = offset + length >= totalBytes;
		if (eof) job.bytes = undefined;
		return { data, offset, totalBytes, eof };
	}

	/** `images.release`: frees the job slot and drops any temporary bytes immediately (cancels queued/running jobs). */
	imagesRelease(jobId: string): void {
		const job = this.#imageJobs.get(jobId);
		if (!job) return;
		this.#recordReleasedImageJob(jobId, Math.max(job.expiresAt, Date.now() + this.#imageJobTtlMs));
		this.#discardImageJob(job, "Magpie image job released.");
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
		this.#imageShuttingDown = true;
		for (const job of [...this.#imageJobs.values()]) this.#discardImageJob(job, "daemon shutting down");
		for (const controller of this.#activeImageControllers) {
			controller.abort(new Error("daemon shutting down"));
		}
		this.#activeImageControllers.clear();
		this.#imageJobs.clear();
		for (const timer of this.#releasedImageJobTimers.values()) clearTimeout(timer);
		this.#releasedImageJobTimers.clear();
		this.#releasedImageJobs.clear();
		if (this.#runtimePromise) {
			const runtime = await this.#runtimePromise.catch(() => undefined);
			await runtime?.settleCredentialWrites?.();
		}
	}
}
