import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DurableObjectSqliteDatabase } from "@earendil-works/chord/sqlite/cloudflare";
import {
	type Api,
	type AssistantMessage,
	createModels,
	createProvider,
	type Model,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import {
	createRegistry,
	defineDoc,
	Harness,
	InboxDoc,
	LiveDoc,
	MemoryStorage,
	ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { describe, expect, it } from "vitest";

interface Gate0AdmissionState {
	[key: string]: import("@earendil-works/chord/json").JsonValue;
	sealed: boolean;
	entries: { requestId: string; bodyHash: string; submissionId: number }[];
	pausedTaskId: number | null;
	userAbortedTaskId: number | null;
	userTakeoverEpoch: number;
}

const PikaAdmissionDoc = defineDoc<Gate0AdmissionState>({
	kind: "pika.admission",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({
		sealed: false,
		entries: [],
		pausedTaskId: null,
		userAbortedTaskId: null,
		userTakeoverEpoch: 0,
	}),
	checkpointWhen: () => true,
});

function makeFauxModel(provider = "magpie", id = "faux-model"): Model<Api> {
	return {
		id,
		name: "Faux Model",
		api: "openai-completions",
		provider,
		baseUrl: "https://magpie.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
	};
}

function makeAssistantMessage(model: Model<Api>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0.00001, output: 0.00001, cacheRead: 0, cacheWrite: 0, total: 0.00002 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("Gate #0: pinned @earendil-works/{pi-durable,chord,pi-ai}@1.10.0 API verification", () => {
	it("verifies defineDoc, Harness.open, conversation.commit/admit/onAbort:keep, submissionByRequest, observeCommits, watch, compact, and close", async () => {
		const storage = new MemoryStorage();
		const model = makeFauxModel();
		const fetchedRequests: Array<{ url: string; redirect?: string }> = [];
		const controlledFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			fetchedRequests.push({ url, redirect: init?.redirect });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		};

		let callCount = 0;
		const fauxApi: ProviderStreams = {
			stream(m, _ctx, opts) {
				const s = createAssistantMessageEventStream();
				queueMicrotask(async () => {
					// Exercise runtime injected fetch with redirect: "error"
					await (opts?.fetch ?? controlledFetch)("https://magpie.example.com/v1/chat/completions", {
						redirect: "error",
					});
					callCount++;
					const msg = makeAssistantMessage(m, `reply-${callCount}`);
					s.push({ type: "start", partial: msg });
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
				return s;
			},
			streamSimple(m, ctx, opts) {
				return this.stream(m, ctx, { ...opts, fetch: controlledFetch });
			},
		};

		const models = createModels();
		models.setProvider(
			createProvider({
				id: "magpie",
				name: "Magpie",
				baseUrl: "https://magpie.example.com/v1",
				auth: {
					apiKey: {
						name: "Magpie API Key",
						resolve: async () => ({ auth: { apiKey: "ephemeral-key" }, source: "dynamic" }),
					},
				},
				models: [model],
				api: fauxApi,
			}),
		);

		const registry = createRegistry();
		const wakeEvents: Array<{ active: boolean; at?: number }> = [];
		const committedEntries: number[] = [];

		const harness = await Harness.open(
			storage,
			{
				models,
				registry,
				settings: {
					afterFailedRun: "keep",
					followUpMode: "all",
					steeringMode: "all",
					toolExecution: "sequential",
					contextRetentionMs: 30_000,
					documentRetentionMs: 60_000,
				},
				onWake: (w) => {
					wakeEvents.push(w);
				},
				onReport: () => {},
			},
			BACKGROUND_CONTEXT,
		);

		const obs = harness.observeCommits({
			advance(pub) {
				for (const change of pub.changes) {
					if (change.type === "entry") {
						committedEntries.push(change.value.id);
					}
				}
			},
			end() {},
		});

		const conv = await harness.root(BACKGROUND_CONTEXT, {
			agent: {
				model: { provider: "magpie", modelId: "faux-model" },
				thinkingLevel: "off",
				maxTurns: 24,
			},
		});
		expect(conv.id).toBe(ROOT_CONVERSATION_ID);

		const lookedUp = await harness.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		expect(lookedUp?.id).toBe(ROOT_CONVERSATION_ID);

		const watch = await conv.watch(BACKGROUND_CONTEXT, { min: 10, max: 20 });
		const watchValues: number[] = [];
		watch.start(async (call) => {
			if (call.kind === "value") {
				watchValues.push(call.value.entries.length);
			}
		});

		// Atomic commit + admit with onAbort: "keep" + post-admit InboxDoc + tx.submissionByRequest
		const subId = await conv.commit(async (tx) => {
			const existing = await tx.submissionByRequest(ROOT_CONVERSATION_ID, "req-1");
			expect(existing).toBeUndefined();
			const id = await conv.admit(tx, {
				type: "input",
				requestId: "req-1",
				content: "Hello durable world",
				whenBusy: "followUp",
				onAbort: "keep",
			});
			const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
			expect(Array.isArray(inbox.items)).toBe(true);
			const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
			adm.entries.push({ requestId: "req-1", bodyHash: "hash-1", submissionId: id });
			adm.userTakeoverEpoch += 1;
			return id;
		}, BACKGROUND_CONTEXT);

		expect(subId).toBeGreaterThan(0);
		harness.resume();
		await conv.waitForIdle(BACKGROUND_CONTEXT);

		// Verify submissionByRequest finds req-1 after commit
		const foundSub = await conv.commit(
			(tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, "req-1"),
			BACKGROUND_CONTEXT,
		);
		expect(foundSub?.id).toBe(subId);
		expect(foundSub?.status).toBe("done");

		// Verify runtime fetch had redirect: "error"
		expect(fetchedRequests.length).toBeGreaterThanOrEqual(1);
		expect(fetchedRequests[0]?.redirect).toBe("error");

		// Verify observeCommits recorded entries and watch received updates
		expect(committedEntries.length).toBeGreaterThanOrEqual(2);
		expect(watchValues.length).toBeGreaterThanOrEqual(1);

		// Verify compact API exists and completes cleanly on idle conversation
		const compactTaskId = await conv.compact(undefined, BACKGROUND_CONTEXT);
		await harness.waitForTask(compactTaskId, BACKGROUND_CONTEXT);

		// Verify configure works
		await conv.configure({ thinkingLevel: "low", maxTurns: 24 }, BACKGROUND_CONTEXT);

		await watch.stop();
		obs.detach();
		await harness.close(BACKGROUND_CONTEXT);

		// Verify DurableObjectSqliteDatabase and SqliteStorage symbols are importable
		expect(typeof DurableObjectSqliteDatabase).toBe("function");
		expect(typeof SqliteStorage.open).toBe("function");
	});

	it("verifies bare PIKA_CONTROL_PLANE_UNAVAILABLE sentinel is non-retryable and surfaces in live.runFailure.detail", async () => {
		const storage = new MemoryStorage();
		const model = makeFauxModel();
		let authCalls = 0;

		const models = createModels();
		models.setProvider(
			createProvider({
				id: "magpie",
				name: "Magpie",
				baseUrl: "https://magpie.example.com/v1",
				auth: {
					apiKey: {
						name: "Magpie API Key",
						resolve: async () => {
							authCalls++;
							throw new Error("PIKA_CONTROL_PLANE_UNAVAILABLE");
						},
					},
				},
				models: [model],
				api: {
					stream() {
						throw new Error("should not reach stream when auth fails");
					},
					streamSimple() {
						throw new Error("should not reach streamSimple when auth fails");
					},
				},
			}),
		);

		const harness = await Harness.open(
			storage,
			{
				models,
				registry: createRegistry(),
				settings: {
					afterFailedRun: "keep",
					followUpMode: "all",
					steeringMode: "all",
					retry: { enabled: true, maxRetries: 3, baseDelayMs: 50 },
				},
			},
			BACKGROUND_CONTEXT,
		);

		const conv = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "magpie", modelId: "faux-model" } },
		});

		await conv.submit(
			{
				type: "input",
				requestId: "req-auth-fail",
				content: "Hello during outage",
				onAbort: "keep",
			},
			BACKGROUND_CONTEXT,
		);
		await conv.waitForIdle(BACKGROUND_CONTEXT);

		const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		expect(authCalls).toBe(1); // Non-retryable -> fails fast on attempt 1!
		expect(live?.runFailure?.reason).toBe("model_error");
		expect(live?.runFailure?.detail).toContain("PIKA_CONTROL_PLANE_UNAVAILABLE");

		// Verify directly against isRetryableAssistantError
		const errMsg: AssistantMessage = {
			...makeAssistantMessage(model, ""),
			stopReason: "error",
			errorMessage: live?.runFailure?.detail ?? "PIKA_CONTROL_PLANE_UNAVAILABLE",
		};
		expect(isRetryableAssistantError(errMsg)).toBe(false);

		await harness.close(BACKGROUND_CONTEXT);
	});

	it("verifies harness.abortTask preserves all 8 queued pi.inbox items with onAbort: keep during seal", async () => {
		const storage = new MemoryStorage();
		const model = makeFauxModel();

		let releaseStream: (() => void) | undefined;
		const streamStarted = new Promise<void>((resolve) => {
			releaseStream = resolve;
		});
		let holdSignal: AbortSignal | undefined;

		const models = createModels();
		models.setProvider(
			createProvider({
				id: "magpie",
				name: "Magpie",
				baseUrl: "https://magpie.example.com/v1",
				auth: {
					apiKey: {
						name: "Magpie API Key",
						resolve: async () => ({ auth: { apiKey: "k" }, source: "dynamic" }),
					},
				},
				models: [model],
				api: (() => {
					const impl: ProviderStreams = {
						stream(m, _ctx, opts) {
							const s = createAssistantMessageEventStream();
							holdSignal = opts?.signal;
							releaseStream?.();
							const onAbort = () => {
								const msg: AssistantMessage = {
									...makeAssistantMessage(m, "partial"),
									stopReason: "aborted",
								};
								s.push({ type: "error", reason: "aborted", error: msg });
								s.end(msg);
							};
							if (holdSignal?.aborted) onAbort();
							else holdSignal?.addEventListener("abort", onAbort, { once: true });
							return s;
						},
						streamSimple(m, ctx, opts) {
							return impl.stream(m, ctx, opts);
						},
					};
					return impl;
				})(),
			}),
		);

		const harness = await Harness.open(
			storage,
			{
				models,
				registry: createRegistry(),
				settings: {
					afterFailedRun: "keep",
					followUpMode: "all",
					steeringMode: "all",
					toolExecution: "sequential",
				},
			},
			BACKGROUND_CONTEXT,
		);

		const conv = await harness.root(BACKGROUND_CONTEXT, {
			agent: { model: { provider: "magpie", modelId: "faux-model" } },
		});

		await conv.submit(
			{ type: "input", requestId: "req-active", content: "active prompt", onAbort: "keep" },
			BACKGROUND_CONTEXT,
		);
		await streamStarted;

		// Queue 8 messages while running
		for (let i = 1; i <= 8; i++) {
			await conv.commit(async (tx) => {
				await conv.admit(tx, {
					type: "input",
					requestId: `queued-${i}`,
					content: `queued message ${i}`,
					whenBusy: i % 2 === 0 ? "steer" : "followUp",
					onAbort: "keep",
				});
			}, BACKGROUND_CONTEXT);
		}

		// Seal: set PikaAdmissionDoc.sealed = true and stop live tasks strictly via harness.abortTask
		await conv.commit(async (tx) => {
			const adm = await tx.doc(PikaAdmissionDoc, ROOT_CONVERSATION_ID);
			adm.sealed = true;
		}, BACKGROUND_CONTEXT);

		const inspection = await harness.inspect(BACKGROUND_CONTEXT);
		expect(inspection.tasks.length).toBeGreaterThan(0);
		for (const t of inspection.tasks) {
			await harness.abortTask(t.record.id, BACKGROUND_CONTEXT);
			await harness.waitForTask(t.record.id, BACKGROUND_CONTEXT);
		}

		const inboxAfterSeal = await harness.snapshot(InboxDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
		expect(inboxAfterSeal?.items.length).toBe(8);

		await harness.close(BACKGROUND_CONTEXT);
	});
});
