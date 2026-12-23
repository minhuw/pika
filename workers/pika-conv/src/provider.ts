import {
	type Api,
	type AssistantMessage,
	createModels,
	createProvider,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	type Message,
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
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { estimateActiveContextBytes } from "./admission.ts";
import { utf8ByteLength } from "./auth.ts";
import {
	IsolateSemaphore,
	isolateSemaphore,
	ServiceBindingBudgetExhaustedError,
} from "./limits.ts";
import { createControlledFetch, validateCloudHttpsOrigin } from "./origin.ts";
import {
	type CloudDirectProviderConfig,
	type CloudModelDescriptor,
	type CloudServiceTier,
	MAX_ACTIVE_CONTEXT_BYTES,
	MAX_COMPACTION_SUMMARY_BYTES,
	PIKA_CONTROL_PLANE_UNAVAILABLE,
	SB_BUDGET_EXHAUSTED,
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

const SB_BUDGET_YIELD_MARKER = `__pika_internal_${SB_BUDGET_EXHAUSTED}__`;
const BUDGET_YIELD_DEFERRED_PREFIX = "pika-budget-yield:";
const COMPACTION_SUMMARY_PREFIX =
	"The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
const COMPACTION_TRUNCATION_MARKER = "\n[... summary truncated to 64 KiB limit]";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function measureWorstCaseCompactionItemBytes(summary: string): number {
	const text = `${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTION_SUMMARY_SUFFIX}`;
	return utf8ByteLength(
		JSON.stringify({
			id: 999_999_999_999,
			mode: "write",
			entry: {
				kind: "pi.compaction",
				head: 999_999_999_999,
				model: [{ role: "user", content: [{ type: "text", text }], timestamp: 4102444799999 }],
				data: { reason: "threshold" },
			},
		}),
	);
}

/**
 * Enforces `MAX_COMPACTION_SUMMARY_BYTES` (`64 KiB` JSON-encoded, including worst-case
 * `pi.compaction` entry + `pi.inbox` write envelope and JSON escaping amplification) (Astra P1-06).
 */
export function clampCompactionSummaryToBytes(
	summary: string,
	maxBytes = MAX_COMPACTION_SUMMARY_BYTES,
): string {
	if (measureWorstCaseCompactionItemBytes(summary) <= maxBytes) {
		return summary;
	}
	const marker = COMPACTION_TRUNCATION_MARKER;
	const includeMarker = measureWorstCaseCompactionItemBytes(marker) <= maxBytes;
	const suffix = includeMarker ? marker : "";

	let lo = 0;
	let hi = summary.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		let slice = summary.slice(0, mid);
		if (slice.length > 0) {
			const lastCode = slice.charCodeAt(slice.length - 1);
			if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
				slice = slice.slice(0, -1);
			}
		}
		if (measureWorstCaseCompactionItemBytes(`${slice}${suffix}`) <= maxBytes) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}
	let prefix = summary.slice(0, lo);
	if (prefix.length > 0) {
		const lastCode = prefix.charCodeAt(prefix.length - 1);
		if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
			prefix = prefix.slice(0, -1);
		}
	}
	return `${prefix}${suffix}`;
}

function isCompactionSummaryRequest(
	context: TranscriptContext,
	options?: SimpleStreamOptions | StreamOptions,
): boolean {
	if (options?.cacheRetention !== "none") return false;
	const first = context.messages[0];
	if (!first || first.role !== "system" || typeof first.content !== "string") return false;
	return first.content.includes("context summarization assistant");
}

function clampAssistantCompactionMessage(
	msg: AssistantMessage,
	maxBytes = MAX_COMPACTION_SUMMARY_BYTES,
): AssistantMessage {
	if (msg.stopReason !== "stop" || msg.content.some((b) => b.type === "toolCall")) {
		return msg;
	}
	const joined = msg.content
		.flatMap((b) => (b.type === "text" ? [b.text] : []))
		.join("\n")
		.trim();
	if (joined.length === 0) return msg;
	const clamped = clampCompactionSummaryToBytes(joined, maxBytes);
	if (clamped === joined) return msg;
	return {
		...msg,
		content: [{ type: "text", text: clamped }],
	};
}

export interface ProviderRuntimeDeps {
	getModelMeta: () => CloudModelDescriptor | null;
	getServiceTier: () => CloudServiceTier | null;
	resolveCredential: (providerId: string, signal?: AbortSignal) => Promise<ResolvedProviderCredential>;
	onControlPlaneUnavailable: (reason: string) => Promise<void>;
	onBudgetYield?: (wakeAtMs: number) => Promise<void>;
	shouldAbortCompactionPlacement?: () => Promise<boolean>;
	getActiveMessages?: () => Promise<readonly Message[]>;
	getThinkingLevel?: () => string | null;
	getSessionId?: () => string | null;
	now?: () => number;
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
			const nowMs = deps.now ? deps.now() : Date.now();

			// Clean Service Binding budget yield BEFORE origin validation or LLM fetch:
			// Never turns into `PIKA_CONTROL_PLANE_UNAVAILABLE` and never appends an error entry!
			if (options?.apiKey === SB_BUDGET_YIELD_MARKER) {
				const wakeAt = nowMs + 1_000;
				await deps.onBudgetYield?.(wakeAt);
				if (isCompactionSummaryRequest(context, options)) {
					// CompactionTask does not support `stopReason: "deferred"`, but retries `isRetryableAssistantError`
					// via durable sleep WITHOUT appending an error entry to pi_entries!
					const retryMsg: AssistantMessage = {
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: ZERO_USAGE,
						stopReason: "error",
						errorMessage: "service unavailable: yielding for fresh service binding budget",
						timestamp: nowMs,
					};
					outerStream.push({ type: "error", reason: "error", error: retryMsg });
					outerStream.end(retryMsg);
					return;
				}
				const deferredMsg: AssistantMessage = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: ZERO_USAGE,
					stopReason: "deferred",
					deferred: {
						provider: model.provider,
						modelId: model.id,
						api: model.api,
						id: `${BUDGET_YIELD_DEFERRED_PREFIX}${wakeAt}`,
						pollAfterMs: 1_000,
					},
					timestamp: nowMs,
				};
				outerStream.push({ type: "done", reason: "deferred", message: deferredMsg });
				outerStream.end(deferredMsg);
				return;
			}

			// Re-verify 4 MiB active context ceiling right before every LLM call
			const activeBytes = estimateActiveContextBytes(context.messages);
			if (activeBytes > MAX_ACTIVE_CONTEXT_BYTES) {
				const errMsg = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: ZERO_USAGE,
					stopReason: "error" as const,
					errorMessage: `context_compaction_required: active context (${activeBytes} B) exceeds ${MAX_ACTIVE_CONTEXT_BYTES} B limit`,
					timestamp: nowMs,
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
					usage: ZERO_USAGE,
					stopReason: "error" as const,
					errorMessage: `invalid_provider_origin: ${validatedOrigin.reason}`,
					timestamp: nowMs,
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
					usage: ZERO_USAGE,
					stopReason: "aborted" as const,
					timestamp: nowMs,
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

				const isCompactionReq = isCompactionSummaryRequest(context, runtimeOptions);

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

				let compactionPlacementBlocked = false;
				for await (const ev of inner) {
					if (isCompactionReq && ev.type === "done") {
						if (deps.shouldAbortCompactionPlacement && (await deps.shouldAbortCompactionPlacement())) {
							compactionPlacementBlocked = true;
							const abortMsg: AssistantMessage = {
								...ev.message,
								content: [],
								stopReason: "aborted",
								errorMessage: "compaction_placement_blocked",
							};
							outerStream.push({ type: "error", reason: "aborted", error: abortMsg });
							outerStream.end(abortMsg);
							return;
						}
						const clamped = clampAssistantCompactionMessage(ev.message, MAX_COMPACTION_SUMMARY_BYTES);
						outerStream.push({ ...ev, message: clamped });
					} else {
						outerStream.push(ev);
					}
				}
				const rawFinal = await inner.result();
				if (
					isCompactionReq &&
					!compactionPlacementBlocked &&
					deps.shouldAbortCompactionPlacement &&
					(await deps.shouldAbortCompactionPlacement())
				) {
					const abortMsg: AssistantMessage = {
						...rawFinal,
						content: [],
						stopReason: "aborted",
						errorMessage: "compaction_placement_blocked",
					};
					outerStream.push({ type: "error", reason: "aborted", error: abortMsg });
					outerStream.end(abortMsg);
					return;
				}
				const finalMessage = isCompactionReq
					? clampAssistantCompactionMessage(rawFinal, MAX_COMPACTION_SUMMARY_BYTES)
					: rawFinal;
				outerStream.end(finalMessage);
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const errMsg = {
					role: "assistant" as const,
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: ZERO_USAGE,
					stopReason: options?.signal?.aborted ? ("aborted" as const) : ("error" as const),
					errorMessage: message,
					timestamp: deps.now ? deps.now() : Date.now(),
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

	const fetchDeferred = (
		model: Model<Api>,
		handle: DeferredHandle,
		options?: DeferredFetchOptions,
	) => {
		if (!handle.id.startsWith(BUDGET_YIELD_DEFERRED_PREFIX)) {
			const impl = baseApi ?? BUILTIN_CHAT_APIS[model.api];
			if (impl?.fetchDeferred) {
				return impl.fetchDeferred(model, handle, options);
			}
		}
		const outer = createAssistantMessageEventStream();
		(async () => {
			try {
				const messages = options?.apiKey === SB_BUDGET_YIELD_MARKER
					? []
					: ((await deps.getActiveMessages?.()) ?? []);
				const thinking = deps.getThinkingLevel?.();
				const sessionId = deps.getSessionId?.();
				const deferredStreamOptions: SimpleStreamOptions = {
					...(options as SimpleStreamOptions | undefined),
					...(thinking && thinking !== "off" ? { reasoning: thinking as SimpleStreamOptions["reasoning"] } : {}),
					...(sessionId ? { sessionId } : {}),
				};
				const inner = runWithControls(
					true,
					model,
					normalizeContext({ messages: [...messages] }),
					deferredStreamOptions,
				);
				for await (const ev of inner) {
					outer.push(ev);
				}
				outer.end(await inner.result());
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const errMsg: AssistantMessage = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: ZERO_USAGE,
					stopReason: options?.signal?.aborted ? "aborted" : "error",
					errorMessage: message,
					timestamp: deps.now ? deps.now() : Date.now(),
				};
				outer.push({ type: "error", reason: errMsg.stopReason === "aborted" ? "aborted" : "error", error: errMsg });
				outer.end(errMsg);
			}
		})();
		return outer;
	};

	const cancelDeferred = async (
		model: Model<Api>,
		handle: DeferredHandle,
		options?: DeferredCancelOptions,
	): Promise<void> => {
		if (handle.id.startsWith(BUDGET_YIELD_DEFERRED_PREFIX)) {
			return;
		}
		const impl = baseApi ?? BUILTIN_CHAT_APIS[model.api];
		if (impl?.cancelDeferred) {
			await impl.cancelDeferred(model, handle, options);
		}
	};

	return {
		stream: (model, context, options) => runWithControls(false, model, context, options),
		streamSimple: (model, context, options) => runWithControls(true, model, context, options),
		fetchDeferred,
		cancelDeferred,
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
			fetchDeferred: (m, handle, opts) => (wrappedApiMap[m.api] ?? fallbackApi).fetchDeferred!(m, handle, opts),
			cancelDeferred: (m, handle, opts) => (wrappedApiMap[m.api] ?? fallbackApi).cancelDeferred!(m, handle, opts),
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
								if (err instanceof ServiceBindingBudgetExhaustedError) {
									// Never treat local Service Binding budget exhaustion as a control-plane fault!
									return {
										auth: {
											apiKey: SB_BUDGET_YIELD_MARKER,
											baseUrl: "https://budget-yield.invalid",
										},
										source: "pika-budget-yield",
									};
								}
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
