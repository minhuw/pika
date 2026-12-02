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
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType, Credential } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
	AgentModelOption,
	AgentModelProviderCatalog,
	ModelAuthType,
	ModelLoginEventPayload,
	ModelLoginPromptSpec,
	ModelProviderStatus,
	NodeEvent,
} from "@pika/protocol/protocol";
import { NodeError } from "./errors.ts";
import { ensureDirs, writeAtomic, type Paths } from "./paths.ts";

export const DEFAULT_PROMPT_TIMEOUT_MS = 60_000;

export interface ModelsPeer {
	readonly name: string;
	readonly closed: boolean;
	send(message: NodeEvent): void;
}

export interface ModelsRuntimeLike {
	getProviders(): readonly {
		id: string;
		name: string;
		auth?: { apiKey?: unknown; oauth?: unknown };
		getModels?: () => readonly { id: string; name?: string; reasoning?: boolean; contextWindow?: number }[];
	}[];
	getModels?(providerId?: string): readonly { id: string; name?: string; reasoning?: boolean; contextWindow?: number }[];
	hasConfiguredAuth?(providerId: string): boolean;
	listCredentials(): Promise<readonly { providerId: string; type: AuthType }[]>;
	login(providerId: string, type: AuthType, interaction: AuthInteraction): Promise<Credential>;
	logout(providerId: string): Promise<void>;
	settleCredentialWrites?(): Promise<void>;
}

export interface ModelsManagerOptions {
	paths: Paths;
	promptTimeoutMs?: number;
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

function mapModelOptions(
	rawModels: readonly { id: string; name?: string; reasoning?: boolean; contextWindow?: number }[],
): AgentModelOption[] {
	return rawModels.map((m) => {
		const name = typeof m.name === "string" ? m.name.trim() : "";
		return {
			id: m.id,
			...(name ? { name } : {}),
			...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
			...(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0
				? { contextWindow: Math.round(m.contextWindow) }
				: {}),
		};
	});
}

export class ModelsManager {
	#options: ModelsManagerOptions;
	#promptTimeoutMs: number;
	#runtimePromise: Promise<ModelsRuntimeLike> | undefined;
	#activeLogins = new Map<string, ActiveLogin>();

	constructor(options: ModelsManagerOptions) {
		this.#options = options;
		this.#promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
	}

	async #runtime(): Promise<ModelsRuntimeLike> {
		if (!this.#runtimePromise) {
			const created: Promise<ModelsRuntimeLike> = this.#options.runtimeFactory
				? this.#options.runtimeFactory()
				: (async (): Promise<ModelsRuntimeLike> => {
						ensureDirs(this.#options.paths);
						return await ModelRuntime.create({
							authPath: this.#options.paths.agentAuth,
							modelsPath: null,
							refreshOnCreate: false,
						});
					})();
			this.#runtimePromise = created;
		}
		return await this.#runtimePromise;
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

	async status(): Promise<{ providers: ModelProviderStatus[] }> {
		const runtime = await this.#runtime();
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
				configured: storedType !== undefined,
				...(storedType ? { activeType: storedType } : {}),
				...(models.length > 0 ? { models } : {}),
			});
		}
		return { providers };
	}

	/**
	 * Read-only model catalog (`agent.models`), callable by both `admin` and `member`:
	 * exposes ONLY `{ providerId, name, configured, models }` — never credentials, tokens, or authTypes.
	 * Configured providers sort first, alphabetical within each group.
	 */
	async catalog(): Promise<{ providers: AgentModelProviderCatalog[] }> {
		const runtime = await this.#runtime();
		const creds = await runtime.listCredentials();
		const configuredIds = new Set(creds.map((c) => c.providerId));
		const providers: AgentModelProviderCatalog[] = [];

		for (const p of runtime.getProviders()) {
			const models = mapModelOptions(runtime.getModels ? runtime.getModels(p.id) : (p.getModels?.() ?? []));
			providers.push({
				providerId: p.id,
				name: p.name?.trim() || p.id,
				configured: configuredIds.has(p.id) || runtime.hasConfiguredAuth?.(p.id) === true,
				models,
			});
		}

		providers.sort((a, b) => {
			if (a.configured !== b.configured) return a.configured ? -1 : 1;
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
	 * NEVER reads or returns stored secrets from any node's `auth.json`.
	 */
	syncMagpie(params: { providerId?: string; apiKey: string; baseUrl?: string; env?: Record<string, string> }): {
		providerId: string;
		synced: boolean;
	} {
		ensureDirs(this.#options.paths);
		const providerId = params.providerId ?? "magpie";
		let existing: Record<string, unknown> = {};
		if (existsSync(this.#options.paths.agentAuth)) {
			try {
				const parsed = JSON.parse(readFileSync(this.#options.paths.agentAuth, "utf8")) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					existing = parsed as Record<string, unknown>;
				}
			} catch {
				existing = {};
			}
		}
		const env: Record<string, string> = { ...(params.env ?? {}) };
		if (params.baseUrl) {
			env.MAGPIE_BASE_URL = params.baseUrl.replace(/\/+$/, "");
		}
		existing[providerId] = {
			type: "api_key",
			key: params.apiKey,
			...(Object.keys(env).length > 0 ? { env } : {}),
		};
		writeAtomic(this.#options.paths.agentAuth, `${JSON.stringify(existing, null, 2)}\n`, 0o600);
		return { providerId, synced: true };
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
		if (this.#runtimePromise) {
			const runtime = await this.#runtimePromise.catch(() => undefined);
			await runtime?.settleCredentialWrites?.();
		}
	}
}
