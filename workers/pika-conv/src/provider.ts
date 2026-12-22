import {
	type Api,
	createModels,
	createProvider,
	type Model,
	type MutableModels,
	type ProviderStreams,
	type SimpleStreamOptions,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import * as anthropicMessagesApi from "@earendil-works/pi-ai/api/anthropic-messages";
import * as googleGenerativeAiApi from "@earendil-works/pi-ai/api/google-generative-ai";
import * as openaiCompletionsApi from "@earendil-works/pi-ai/api/openai-completions";
import * as openaiResponsesApi from "@earendil-works/pi-ai/api/openai-responses";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { estimateActiveContextBytes } from "./admission.ts";
import { IsolateSemaphore, isolateSemaphore } from "./limits.ts";
import { createControlledFetch, validateCloudHttpsOrigin } from "./origin.ts";
import {
	type CloudDirectProviderConfig,
	type CloudModelDescriptor,
	type CloudServiceTier,
	MAX_ACTIVE_CONTEXT_BYTES,
	PIKA_CONTROL_PLANE_UNAVAILABLE,
} from "./types.ts";

const SERVICE_TIER_MAP: Record<CloudServiceTier, "default" | "priority" | "flex"> = {
	standard: "default",
	fast: "priority",
	flex: "flex",
};

const OPENAI_SERVICE_TIER_APIS = new Set([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
]);

export interface ResolvedProviderCredential {
	baseUrl: string;
	apiKey: string;
	headers?: Record<string, string>;
}

export interface ProviderRuntimeDeps {
	getModelMeta: () => CloudModelDescriptor | null;
	getServiceTier: () => CloudServiceTier | null;
	resolveCredential: (providerId: string, signal?: AbortSignal) => Promise<ResolvedProviderCredential>;
	onControlPlaneUnavailable: (reason: string) => Promise<void>;
	semaphore?: IsolateSemaphore;
	baseFetch?: typeof fetch;
}

/** Optional test-only provider stream factory hook (never set in production). */
export type TestProviderStreamFactory = (
	model: Model<Api>,
	context: TranscriptContext,
	options: SimpleStreamOptions | StreamOptions | undefined,
	controlledFetch: typeof fetch,
) => ReturnType<ProviderStreams["stream"]>;

let testProviderStreamFactory: TestProviderStreamFactory | null = null;

export function setTestProviderStreamFactory(factory: TestProviderStreamFactory | null): void {
	testProviderStreamFactory = factory;
}

const BUILTIN_CHAT_APIS: Record<string, ProviderStreams> = {
	"openai-completions": openaiCompletionsApi,
	"openai-responses": openaiResponsesApi,
	"anthropic-messages": anthropicMessagesApi,
	"google-generative-ai": googleGenerativeAiApi,
};

export function toPiModel(meta: CloudModelDescriptor): Model<Api> {
	return {
		id: meta.id,
		name: meta.name ?? meta.id,
		api: meta.api,
		provider: meta.provider,
		baseUrl: meta.baseUrl ?? "https://magpie.invalid/v1",
		reasoning: Boolean(meta.reasoning),
		input: meta.input && meta.input.length > 0 ? meta.input : ["text"],
		cost: meta.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: meta.contextWindow > 0 ? meta.contextWindow : 128_000,
		maxTokens: meta.maxTokens > 0 ? meta.maxTokens : 4096,
		...(meta.headers ? { headers: meta.headers } : {}),
	};
}

function wrapApiWithRuntimeControls(
	baseApi: ProviderStreams | undefined,
	deps: ProviderRuntimeDeps,
): ProviderStreams {
	const semaphore = deps.semaphore ?? isolateSemaphore;

	const runWithControls = (
		isSimple: boolean,
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions | StreamOptions,
	) => {
		const outerStream = createAssistantMessageEventStream();

		(async () => {
			// Re-verify 4 MiB active context ceiling right before every LLM call
			const activeBytes = estimateActiveContextBytes(context.messages);
			if (activeBytes > MAX_ACTIVE_CONTEXT_BYTES) {
				const errMsg = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error" as const,
					errorMessage: `context_compaction_required: active context (${activeBytes} B) exceeds ${MAX_ACTIVE_CONTEXT_BYTES} B limit`,
					timestamp: Date.now(),
				};
				outerStream.push({ type: "error", reason: "error", error: errMsg });
				outerStream.end(errMsg);
				return;
			}

			// Validate resolved model baseUrl strictly at the runtime boundary
			const validatedOrigin = validateCloudHttpsOrigin(model.baseUrl);
			if (!validatedOrigin.ok) {
				const errMsg = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error" as const,
					errorMessage: `invalid_provider_origin: ${validatedOrigin.reason}`,
					timestamp: Date.now(),
				};
				outerStream.push({ type: "error", reason: "error", error: errMsg });
				outerStream.end(errMsg);
				return;
			}

			const controlledFetch = createControlledFetch(
				deps.baseFetch ?? globalThis.fetch,
				new Set([validatedOrigin.origin]),
			);

			// Queue asynchronously on the isolate generation semaphore (NEVER throwing 503 into pi-ai retries!)
			let release: (() => void) | undefined;
			try {
				release = await semaphore.acquireGeneration(options?.signal);
			} catch {
				const abortMsg = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "aborted" as const,
					timestamp: Date.now(),
				};
				outerStream.push({ type: "error", reason: "aborted", error: abortMsg });
				outerStream.end(abortMsg);
				return;
			}

			try {
				const tier = deps.getServiceTier();
				const prevOnPayload = options?.onPayload;
				const wrappedOnPayload =
					tier && tier !== "standard" && OPENAI_SERVICE_TIER_APIS.has(model.api)
						? async (payload: unknown, payloadModel: Model<Api>) => {
								const next = prevOnPayload ? await prevOnPayload(payload, payloadModel) : undefined;
								const finalPayload = next === undefined ? payload : next;
								if (finalPayload && typeof finalPayload === "object" && !Array.isArray(finalPayload)) {
									return {
										...(finalPayload as Record<string, unknown>),
										service_tier: SERVICE_TIER_MAP[tier],
									};
								}
								return finalPayload;
							}
						: prevOnPayload;

				const runtimeOptions: SimpleStreamOptions = {
					...(options ?? {}),
					fetch: controlledFetch,
					...(wrappedOnPayload ? { onPayload: wrappedOnPayload } : {}),
				};

				const inner = testProviderStreamFactory
					? testProviderStreamFactory(model, context, runtimeOptions, controlledFetch)
					: (() => {
							const impl = baseApi ?? BUILTIN_CHAT_APIS[model.api];
							if (!impl) {
								throw new Error(`Unsupported model API "${model.api}" in pika-conv`);
							}
							return isSimple
								? impl.streamSimple(model, context, runtimeOptions)
								: impl.stream(model, context, runtimeOptions);
						})();

				for await (const ev of inner) {
					outerStream.push(ev);
				}
				const finalMessage = await inner.result();
				outerStream.end(finalMessage);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const errMsg = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: options?.signal?.aborted ? ("aborted" as const) : ("error" as const),
					errorMessage: message,
					timestamp: Date.now(),
				};
				outerStream.push({
					type: "error",
					reason: errMsg.stopReason === "aborted" ? "aborted" : "error",
					error: errMsg,
				});
				outerStream.end(errMsg);
			} finally {
				release();
			}
		})();

		return outerStream;
	};

	return {
		stream: (model, context, options) => runWithControls(false, model, context, options),
		streamSimple: (model, context, options) => runWithControls(true, model, context, options),
	};
}

/**
 * Hydrates a synchronous `MutableModels` resolver from `host_meta.model_meta_json` (plus optional
 * Stage 4 direct provider descriptors) BEFORE `Harness.open()` / `harness.resume()`.
 * Zero secrets or functions ever enter Pi checkpoints: credentials are resolved dynamically at
 * request time via `auth.apiKey.resolve`, and controlled `fetch` (`redirect: "error"`) is injected
 * strictly at the runtime `ProviderStreams` boundary (RFC-010 §4.2.2 item 1).
 */
export function buildCloudModels(
	deps: ProviderRuntimeDeps,
	directProviders: readonly CloudDirectProviderConfig[] = [],
): MutableModels {
	const models = createModels();
	const activeMeta = deps.getModelMeta();
	const wrappedApiMap: Record<string, ProviderStreams> = {};
	for (const [apiName, impl] of Object.entries(BUILTIN_CHAT_APIS)) {
		wrappedApiMap[apiName] = wrapApiWithRuntimeControls(impl, deps);
	}
	const fallbackApi = wrapApiWithRuntimeControls(undefined, deps);

	const registerProviderId = (
		providerId: string,
		providerModels: Model<Api>[],
		baseUrlHint?: string,
	) => {
		const apiForProvider: ProviderStreams = {
			stream: (m, ctx, opts) => (wrappedApiMap[m.api] ?? fallbackApi).stream(m, ctx, opts),
			streamSimple: (m, ctx, opts) => (wrappedApiMap[m.api] ?? fallbackApi).streamSimple(m, ctx, opts),
		};
		models.setProvider(
			createProvider({
				id: providerId,
				name: providerId,
				baseUrl: baseUrlHint,
				auth: {
					apiKey: {
						name: `${providerId} dynamic cloud credential`,
						resolve: async ({ signal }) => {
							try {
								const cred = await deps.resolveCredential(providerId, signal);
								const originCheck = validateCloudHttpsOrigin(cred.baseUrl);
								if (!originCheck.ok) {
									throw new Error(`Invalid provider origin: ${originCheck.reason}`);
								}
								return {
									auth: {
										apiKey: cred.apiKey,
										baseUrl: cred.baseUrl,
										...(cred.headers ? { headers: cred.headers } : {}),
									},
									source: "pika-cloud-control-plane",
								};
							} catch (err) {
								if (err instanceof Error && err.message === PIKA_CONTROL_PLANE_UNAVAILABLE) {
									await deps.onControlPlaneUnavailable("control_plane_unavailable");
									// Re-throw bare fixed sentinel with NO cause and NO retryable substrings!
									throw new Error(PIKA_CONTROL_PLANE_UNAVAILABLE);
								}
								throw err;
							}
						},
					},
				},
				models: providerModels,
				api: apiForProvider,
			}),
		);
	};

	const grouped = new Map<string, { models: Model<Api>[]; baseUrl?: string }>();
	if (activeMeta) {
		const piModel = toPiModel(activeMeta);
		grouped.set(activeMeta.provider, { models: [piModel], baseUrl: activeMeta.baseUrl });
	}
	for (const dp of directProviders) {
		const existing = grouped.get(dp.id) ?? { models: [], baseUrl: dp.baseUrl };
		if (!existing.baseUrl) existing.baseUrl = dp.baseUrl;
		grouped.set(dp.id, existing);
	}
	if (!grouped.has("magpie")) {
		grouped.set("magpie", { models: [], baseUrl: undefined });
	}

	for (const [providerId, entry] of grouped.entries()) {
		registerProviderId(providerId, entry.models, entry.baseUrl);
	}

	return models;
}
