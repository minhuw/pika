import { describe, expect, it, vi } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	isEligibleModel,
	type MagpieCompactionConfig,
} from "../lifecycle.ts";
import {
	buildCompactHeaders,
	buildCompactRequestBody,
	buildRemoteCompactionV2ReplacementHistory,
	callRemoteCompaction,
	DEFAULT_REMOTE_COMPACTION_TIMEOUT_MS,
	effectiveInputForBranch,
	findNativeCheckpoint,
	MAX_COMPACT_RESPONSE_BYTES,
	MAX_ERROR_PREFIX_BYTES,
	MAX_RETRY_DELAY_MS,
	modelKey,
	NATIVE_COMPACTION_KIND,
	NATIVE_COMPACTION_VERSION,
	parseCompactResponse,
	RemoteCompactionError,
	resolveCompactUrl,
	shouldFallbackToBuiltinCompaction,
} from "../native-compaction.ts";

const model = {
	id: "codex/gpt-6-luna",
	name: "GPT-6 Luna",
	api: "openai-responses",
	provider: "magpie",
	baseUrl: "http://127.0.0.1:3425/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 372000,
	maxTokens: 16384,
} as Model<any>;

const config: MagpieCompactionConfig = {
	enabled: true,
	models: [model.id],
	fallbackToBuiltin: true,
};

describe("compact endpoint transport", () => {
	it("derives the Magpie /v1/responses endpoint from an origin or /v1 base URL", () => {
		expect(resolveCompactUrl("https://gateway.example")).toBe("https://gateway.example/v1/responses");
		expect(resolveCompactUrl("https://gateway.example/")).toBe("https://gateway.example/v1/responses");
		expect(resolveCompactUrl("https://gateway.example/v1")).toBe("https://gateway.example/v1/responses");
		expect(resolveCompactUrl("https://gateway.example/v1/")).toBe("https://gateway.example/v1/responses");
		expect(resolveCompactUrl("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425/v1/responses");
	});

	it.each([
		"https://gateway.example/v1/responses/compact",
		"https://gateway.example/responses/compact/",
	])("rejects legacy compact endpoint %s", (legacyUrl) => {
		expect(() => resolveCompactUrl(legacyUrl)).toThrow(/legacy \/responses\/compact endpoint is unsafe/);
	});

	it.each([
		undefined,
		"",
		"   ",
		"not-a-url",
		"ftp://gateway.example/v1",
		"https://user:pass@gateway.example/v1",
		"https://gateway.example/v1?x=1",
		"https://gateway.example/v1#frag",
		"http://127.0.0.1:3425/?",
		"http://127.0.0.1:3425/#",
		"https://gateway.example/v1?",
		"https://gateway.example/v1#",
		"https://gateway.example/v1/responses",
		"https://gateway.example/v2",
	])("fails closed on invalid base URL %j", (invalidUrl) => {
		expect(() => resolveCompactUrl(invalidUrl)).toThrow();
	});

	it("uses a plain gateway bearer key without a ChatGPT account header", () => {
		const headers = buildCompactHeaders({
			apiKey: "plain-gateway-key",
			headers: { "chatgpt-account-id": "must-be-removed", "x-extra": "kept" },
			sessionId: "session-1",
		});
		expect(headers.get("authorization")).toBe("Bearer plain-gateway-key");
		expect(headers.get("chatgpt-account-id")).toBeNull();
		expect(headers.get("x-extra")).toBe("kept");
		expect(headers.get("accept")).toBe("text/event-stream, application/json");
		expect(headers.get("x-codex-beta-features")).toBe("remote_compaction_v2");
	});

	it("appends the documented compaction_trigger to canonical input", () => {
		const input = [{ role: "user", content: [{ type: "input_text", text: "hello" }] }];
		expect(buildCompactRequestBody(model, input)).toEqual({
			model: model.id,
			stream: true,
			instructions: "",
			input: [...input, { type: "compaction_trigger" }],
		});
	});

	it("removes output-only status from replayed messages and reasoning", () => {
		const input = [
			{ type: "reasoning", id: "rs_1", status: "completed", summary: [], encrypted_content: "opaque" },
			{
				type: "message",
				role: "assistant",
				id: "msg_1",
				status: "completed",
				content: [{ type: "output_text", text: "hello", annotations: [] }],
			},
			{
				type: "tool_search_output",
				call_id: "search_1",
				execution: "client",
				status: "completed",
				tools: [],
			},
		];

		expect(buildCompactRequestBody(model, input)).toEqual({
			model: model.id,
			stream: true,
			instructions: "",
			input: [
				{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" },
				{
					type: "message",
					role: "assistant",
					id: "msg_1",
					content: [{ type: "output_text", text: "hello", annotations: [] }],
				},
				{
					type: "tool_search_output",
					call_id: "search_1",
					execution: "client",
					status: "completed",
					tools: [],
				},
				{ type: "compaction_trigger" },
			],
		});
		expect(input[0]).toHaveProperty("status", "completed");
	});
});

describe.each(["compaction", "custom"] as const)("%s checkpoint context edits", (checkpointType) => {
	function sessionWithCheckpoint() {
		const session = SessionManager.inMemory();
		const beforeId = session.appendMessage({ role: "user", content: "pre-checkpoint history", timestamp: 0 });
		const replacementHistory = [
			{ role: "user", content: [{ type: "input_text", text: "retained canonical input" }] },
			{ type: "compaction", encrypted_content: "opaque" },
		];
		const details = {
			kind: NATIVE_COMPACTION_KIND,
			version: NATIVE_COMPACTION_VERSION,
			endpoint: "responses",
			modelKey: modelKey(model),
			replacementHistory,
		};
		if (checkpointType === "compaction") {
			// A full-branch projection would incorrectly restore this retained raw entry.
			session.appendCompaction("native marker", beforeId, 100, details);
		} else {
			session.appendCustomEntry(NATIVE_COMPACTION_KIND, details);
		}
		return { session, beforeId, replacementHistory };
	}

	it("preserves the checkpoint with no tail", () => {
		const { session, replacementHistory } = sessionWithCheckpoint();
		expect(effectiveInputForBranch({ branch: session.getBranch(), model, tools: [] })).toEqual(replacementHistory);
	});

	it("appends an unchanged tail despite its missing checkpoint parent in the projection", () => {
		const { session, replacementHistory } = sessionWithCheckpoint();
		session.appendMessage({ role: "user", content: "tail", timestamp: 1 });
		expect(effectiveInputForBranch({ branch: session.getBranch(), model, tools: [] })).toEqual([
			...replacementHistory,
			{ role: "user", content: [{ type: "input_text", text: "tail" }] },
		]);
	});

	it.each(["metadata", "context edit"])("preserves tail connectivity when an excluded error precedes %s", (following) => {
		const { session, replacementHistory } = sessionWithCheckpoint();
		const targetId = session.appendMessage({ role: "user", content: "important tail", timestamp: 1 });
		session.appendMessage(fauxAssistantMessage("failed response", { stopReason: "error" }));
		if (following === "metadata") session.appendCustomEntry("metadata", {});
		else session.appendContextEdit(targetId, { content: "edited tail" });
		const branch = session.getBranch();
		const original = structuredClone(branch);
		expect(effectiveInputForBranch({ branch, model, tools: [], excludeLastAssistantError: true })).toEqual([
			...replacementHistory,
			{ role: "user", content: [{ type: "input_text", text: following === "metadata" ? "important tail" : "edited tail" }] },
		]);
		expect(branch).toEqual(original);
	});

	it("omits an edited tail message without changing the checkpoint or raw history", () => {
		const { session, replacementHistory } = sessionWithCheckpoint();
		const targetId = session.appendMessage({ role: "user", content: "omit me", timestamp: 1 });
		session.appendContextEdit(targetId, null);
		const branch = session.getBranch();
		const original = structuredClone(branch);
		expect(effectiveInputForBranch({ branch, model, tools: [] })).toEqual(replacementHistory);
		expect(branch).toEqual(original);
	});

	it.each([false, true])("does not replay an omitted length-recovery tool call or result (exclude error: %s)", (excludeLastAssistantError) => {
		const { session, replacementHistory } = sessionWithCheckpoint();
		session.appendMessage({ role: "user", content: "retry this request", timestamp: 1 });
		const assistantId = session.appendMessage(fauxAssistantMessage({
			type: "toolCall", id: "truncated-call", name: "read", arguments: { path: "abandoned.txt" },
		}, { stopReason: "length" }));
		const resultId = session.appendMessage({
			role: "toolResult", toolCallId: "truncated-call", toolName: "read",
			content: [{ type: "text", text: "abandoned result" }], isError: true, timestamp: 2,
		});
		// Pi 1.4 recovery omits both sides of the abandoned attempt from model context.
		session.appendContextEdit(assistantId, null);
		session.appendContextEdit(resultId, null);
		const branch = session.getBranch();
		const original = structuredClone(branch);
		expect(effectiveInputForBranch({ branch, model, tools: [], excludeLastAssistantError })).toEqual([
			...replacementHistory,
			{ role: "user", content: [{ type: "input_text", text: "retry this request" }] },
		]);
		expect(branch).toEqual(original);
	});

	it("uses the latest tail replacement without resurrecting edited pre-checkpoint entries", () => {
		const { session, beforeId, replacementHistory } = sessionWithCheckpoint();
		const targetId = session.appendMessage({ role: "user", content: "original tail", timestamp: 1 });
		session.appendContextEdit(targetId, { content: "first replacement" });
		session.appendContextEdit(targetId, null);
		session.appendContextEdit(targetId, { content: "latest replacement" });
		session.appendContextEdit(beforeId, { content: "must not reappear" });
		expect(effectiveInputForBranch({ branch: session.getBranch(), model, tools: [] })).toEqual([
			...replacementHistory,
			{ role: "user", content: [{ type: "input_text", text: "latest replacement" }] },
		]);
	});
});

describe("Magpie eligibility and replay", () => {
	const foreignModel = {
		...model,
		provider: "other",
		api: "openai-responses",
		id: "gpt-6-luna",
	};

	it("requires Magpie provider, openai-responses API, and an exact allowlisted model", () => {
		expect(isEligibleModel(model, config)).toBe(true);
		expect(isEligibleModel(model, { ...config, enabled: false })).toBe(false);
		expect(isEligibleModel({ ...model, api: "openai-completions" }, config)).toBe(false);
		expect(isEligibleModel({ ...model, id: "group/fast" }, config)).toBe(false);
		expect(isEligibleModel(foreignModel, config)).toBe(false);
	});

	it("uses the inline JSON contract and replays its checkpoint only on the same model", async () => {
		const input = [{ role: "user", content: [{ type: "input_text", text: "remember this" }] }];
		const opaque = { type: "compaction", encrypted_content: "upstream-sealed-checkpoint" };
		const remote = await callRemoteCompaction({
			url: resolveCompactUrl(model.baseUrl),
			headers: buildCompactHeaders({ apiKey: "magpie-pi", sessionId: "test-session" }),
			body: buildCompactRequestBody(model, input),
			model,
			fetchImpl: (async (url, init) => {
				expect(url).toBe("http://127.0.0.1:3425/v1/responses");
				expect(init?.redirect).toBe("error");
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer magpie-pi");
				expect(JSON.parse(String(init?.body))).toEqual({
					model: model.id,
					stream: true,
					instructions: "",
					input: [...input, { type: "compaction_trigger" }],
				});
				return Response.json({ output: [opaque] });
			}) as typeof fetch,
		});
		expect(remote.replacementHistory).toEqual([...input, opaque]);
		const session = SessionManager.inMemory();
		const firstId = session.appendMessage({ role: "user", content: "remember this", timestamp: 0 });
		session.appendCompaction("native marker", firstId, 100, {
			kind: NATIVE_COMPACTION_KIND,
			version: NATIVE_COMPACTION_VERSION,
			endpoint: "responses",
			modelKey: modelKey(model),
			replacementHistory: remote.replacementHistory,
		});
		session.appendMessage({ role: "user", content: "continue", timestamp: 1 });
		const branch = session.getBranch();
		expect(effectiveInputForBranch({ branch, model, tools: [] })).toEqual([
			...input, opaque, { role: "user", content: [{ type: "input_text", text: "continue" }] },
		]);
		expect(() => effectiveInputForBranch({ branch, model: foreignModel, tools: [] })).toThrow();
	});
});

describe("canonical compacted output", () => {
	it.each(["compaction", "compaction_summary"])("accepts the %s opaque item spelling", (type) => {
		const value = {
			object: "response.compaction",
			output: [
				{ id: "msg_1", type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
				{ id: "cmp_1", type, encrypted_content: "opaque" },
			],
			usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
		};
		const parsed = parseCompactResponse(value);
		expect(parsed.output).toEqual(value.output);
		expect(parsed.output).not.toBe(value.output);
	});

	it("reconstructs the v2 window from retained user context plus the opaque item", () => {
		const input = [
			{ role: "user", content: [{ type: "input_text", text: "keep the original task" }] },
			{ type: "reasoning", encrypted_content: "old-reasoning" },
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "drop me" }] },
			{ type: "function_call", call_id: "call_1", name: "bash", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_1", output: "drop me too" },
			{ role: "user", content: [{ type: "input_text", text: "keep the latest instruction" }] },
		];
		const output = [{ type: "compaction", encrypted_content: "opaque" }];
		expect(buildRemoteCompactionV2ReplacementHistory(input, output)).toEqual([
			input[0],
			input[5],
			output[0],
		]);
	});

	it("truncates an oversized newest user message instead of keeping older context", () => {
		const oversized = "x".repeat(300_000);
		const output = [{ type: "compaction", encrypted_content: "opaque" }];
		const replacement = buildRemoteCompactionV2ReplacementHistory(
			[
				{ role: "user", content: [{ type: "input_text", text: "older task" }] },
				{ role: "user", content: [{ type: "input_text", text: oversized }] },
			],
			output,
		);
		expect(replacement).toHaveLength(2);
		expect(replacement[0]?.role).toBe("user");
		expect(((replacement[0]?.content as Array<{ text: string }> | undefined)?.[0]?.text ?? "").length).toBe(256_000);
		expect(replacement[1]).toEqual(output[0]);
	});

	it("charges retained images against the v2 budget", () => {
		const images = Array.from({ length: 65 }, (_, index) => ({
			type: "input_image",
			image_url: `data:image/png;base64,image-${index}`,
		}));
		const output = [{ type: "compaction", encrypted_content: "opaque" }];
		const replacement = buildRemoteCompactionV2ReplacementHistory(
			[{ role: "user", content: images }],
			output,
		);
		expect(replacement).toHaveLength(2);
		expect((replacement[0]?.content as unknown[] | undefined)?.length).toBe(62);
		expect(replacement[1]).toEqual(output[0]);
	});

	it("falls back to built-in compaction when native compact has not started", () => {
		expect(
			shouldFallbackToBuiltinCompaction({
				checkpoint: { status: "none" },
				fallbackToBuiltin: true,
			}),
		).toBe(true);
		expect(
			shouldFallbackToBuiltinCompaction({
				checkpoint: { status: "none" },
				fallbackToBuiltin: false,
			}),
		).toBe(false);
	});

	it("keeps legacy dedicated-endpoint checkpoints readable", () => {
		const checkpoint = findNativeCheckpoint([
			{
				type: "compaction",
				id: "cmp_1",
				parentId: null,
				timestamp: new Date().toISOString(),
				summary: "marker",
				firstKeptEntryId: "message_1",
				tokensBefore: 100,
				details: {
					kind: "cliproxyapi-openai-native-compaction",
					version: 1,
					modelKey: "cliproxyapi:cliproxyapi-codex-responses:gpt-6-luna",
					endpoint: "responses/compact",
					replacementHistory: [{ type: "compaction", encrypted_content: "opaque" }],
				},
			} as any,
		]);
		expect(checkpoint.status).toBe("valid");
		expect(
			shouldFallbackToBuiltinCompaction({
				checkpoint,
				fallbackToBuiltin: true,
			}),
		).toBe(false);
	});

	it("returns the reconstructed v2 replacement history", async () => {
		const fetchImpl: typeof fetch = async () =>
			new Response(
				JSON.stringify({
					output: [{ type: "compaction", encrypted_content: "opaque" }],
					usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		const input = [{ role: "user", content: [{ type: "input_text", text: "keep me" }] }];
		const result = await callRemoteCompaction({
			url: "https://gateway.example/v1/responses",
			headers: new Headers(),
			body: buildCompactRequestBody(model, input),
			model,
			fetchImpl,
		});
		expect(result.replacementHistory).toEqual([
			input[0],
			{ type: "compaction", encrypted_content: "opaque" },
		]);
	});

	it("does not retry an auth_unavailable compact response", async () => {
		let calls = 0;
		const fetchImpl: typeof fetch = async () => {
			calls += 1;
			return new Response(
				JSON.stringify({
					error: {
						message: "auth_unavailable: no auth available (providers=codex,openai-compatible-minimax router, model=gpt-6-luna)",
						type: "server_error",
						code: "internal_server_error",
					},
				}),
				{ status: 503, statusText: "Service Unavailable" },
			);
		};

		await expect(
			callRemoteCompaction({
				url: "https://gateway.example/v1/responses",
				headers: new Headers(),
				body: { model: model.id, input: [] },
				model,
				fetchImpl,
			}),
		).rejects.toThrow(/auth_unavailable/);
		expect(calls).toBe(1);
	});

	it.each([
		["429 without retry headers", 429, {}, [1000, 2000]],
		["503 with Retry-After: 2", 503, { "retry-after": "2" }, [2000, 2000]],
	] as const)("waits before retrying %s", async (_name, status, headers, waits) => {
		vi.useFakeTimers();
		const fetchImpl = vi.fn<typeof fetch>(async () => new Response("overloaded", { status, headers }));
		try {
			const assertion = expect(
				callRemoteCompaction({
					url: "https://gateway.example/v1/responses",
					headers: new Headers(),
					body: { model: model.id, input: [] },
					model,
					fetchImpl,
				}),
			).rejects.toThrow(`(${status})`);
			await vi.advanceTimersByTimeAsync(0);
			for (const [index, wait] of waits.entries()) {
				await vi.advanceTimersByTimeAsync(wait - 1);
				expect(fetchImpl).toHaveBeenCalledTimes(index + 1);
				await vi.advanceTimersByTimeAsync(1);
				expect(fetchImpl).toHaveBeenCalledTimes(index + 2);
			}
			await assertion;
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects output without exactly one encrypted opaque item", () => {
		expect(() => parseCompactResponse({ output: [{ type: "message", role: "user", content: "hello" }] })).toThrow(
			"expected exactly one",
		);
		expect(() =>
			parseCompactResponse({
				output: [
					{ type: "compaction_summary", encrypted_content: "one" },
					{ type: "compaction", encrypted_content: "two" },
				],
			}),
		).toThrow("expected exactly one");
	});
});

describe("streamed remote compaction", () => {
	const opaque = { type: "compaction", encrypted_content: "sealed-✓" };
	const completed = { type: "response.completed", response: {
		status: "completed", output: [opaque], usage: { input_tokens: 10, output_tokens: 5 },
	} };
	const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
	const request = {
		url: "http://magpie.example/v1/responses",
		headers: buildCompactHeaders({ apiKey: "gateway-key", sessionId: "session" }),
		body: buildCompactRequestBody({ ...model, id: "codex/gpt-6.1-sol" }, []),
		model,
	};
	function streamResponse(text: string, leaveOpen = false) {
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				// Split even CRLF and multibyte UTF-8 characters across reads.
				for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
				if (!leaveOpen) controller.close();
			},
			cancel,
		});
		return { response: new Response(body, { headers: { "content-type": "text/event-stream; charset=utf-8" } }), body, cancel };
	}

	it("passes Magpie's stream-only Codex native relay gate and consumes completed output", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
			if (JSON.parse(String(init?.body)).stream !== true) {
				return new Response("Codex doesn't serve gpt-6.1-sol on the Responses API, so Codex's native compaction can't be asked of it", { status: 400 });
			}
			expect(new Headers(init?.headers).get("accept")).toContain("text/event-stream");
			return streamResponse(frame({ type: "response.output_item.done", item: opaque }) + frame(completed)).response;
		});
		await expect(callRemoteCompaction({ ...request, body: { ...request.body, stream: false }, fetchImpl }))
			.rejects.toThrow("Native Responses compaction failed (400): bad_request");
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const result = await callRemoteCompaction({ ...request, fetchImpl });
		expect(result.replacementHistory).toEqual([opaque]);
		expect(result.usage).toMatchObject({ input: 10, output: 5, totalTokens: 15 });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it.each(["\n", "\r\n", "\r"])("decodes split multiline frames with %j and cancels after completion", async (newline) => {
		const text = [": heartbeat", "id: ignored", "event: response.completed",
			'data: {"type":"response.completed",', `data: "response":${JSON.stringify(completed.response)}}`, "", ""].join(newline);
		// An extra comment resolves the last CR without closing the stream.
		const { response, body, cancel } = streamResponse(text + ": still open\n", true);
		await expect(callRemoteCompaction({ ...request, fetchImpl: async () => response }))
			.resolves.toMatchObject({ replacementHistory: [opaque] });
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it.each([
		["partial output only", frame({ type: "response.output_item.done", item: opaque })],
		["DONE without completion", "data: [DONE]\n\n"],
		["malformed JSON", "data: {bad}\n\n"],
		["non-object", "data: null\n\n"],
		["unterminated frame", frame(completed).trimEnd()],
		["failed", frame({ type: "response.failed", response: completed.response })],
		["incomplete", frame({ type: "response.incomplete", response: completed.response })],
		["error", frame({ type: "error", message: "upstream error" })],
		["response error", frame({ type: "response.error", error: { message: "upstream error" } })],
		["failed completed status", frame({ ...completed, response: { ...completed.response, status: "failed" } })],
		["completed response error", frame({ ...completed, response: { ...completed.response, error: { message: "failed" } } })],
		["missing opaque item", frame({ ...completed, response: { output: [] } })],
		["conflicting event type", `event: response.failed\n${frame(completed)}`],
	])("fails closed for %s, preserving bounded retries and releasing readers", async (_name, text) => {
		vi.useFakeTimers();
		const bodies: ReadableStream[] = [];
		const fetchImpl = vi.fn<typeof fetch>(async () => {
			const { response, body } = streamResponse(text);
			bodies.push(body);
			return response;
		});
		try {
			const assertion = expect(callRemoteCompaction({ ...request, fetchImpl })).rejects.toThrow();
			await vi.runAllTimersAsync();
			await assertion;
			expect(fetchImpl).toHaveBeenCalledTimes(3);
			expect(bodies.every((body) => !body.locked)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels an open malformed stream on every failed attempt", async () => {
		vi.useFakeTimers();
		const streams: ReturnType<typeof streamResponse>[] = [];
		try {
			const assertion = expect(callRemoteCompaction({ ...request, fetchImpl: async () => {
				const stream = streamResponse("data: {bad}\n\n", true);
				streams.push(stream);
				return stream.response;
			} })).rejects.toThrow();
			await vi.runAllTimersAsync();
			await assertion;
			expect(streams).toHaveLength(3);
			for (const { body, cancel } of streams) {
				expect(cancel).toHaveBeenCalledOnce();
				expect(body.locked).toBe(false);
			}
		} finally {
			vi.useRealTimers();
		}
	});

	it("cleans up a stream when already aborted", async () => {
		const reason = new Error("already cancelled");
		const { response, body, cancel } = streamResponse("", true);
		const fetchImpl = vi.fn<typeof fetch>(async () => response);
		await expect(callRemoteCompaction({ ...request, signal: AbortSignal.abort(reason), fetchImpl })).rejects.toBe(reason);
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it("propagates abort during a pending read without retrying and cancels the stream", async () => {
		const controller = new AbortController();
		const reason = new Error("cancel compaction");
		const cancel = vi.fn();
		let attemptSignal: AbortSignal | null | undefined;
		const body = new ReadableStream<Uint8Array>({
			pull() { controller.abort(reason); },
			cancel,
		}, { highWaterMark: 0 });
		const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
			attemptSignal = init?.signal;
			expect(attemptSignal).toBeInstanceOf(AbortSignal);
			expect(attemptSignal?.aborted).toBe(false);
			return new Response(body, { headers: { "content-type": "text/event-stream" } });
		});
		await expect(callRemoteCompaction({ ...request, signal: controller.signal, fetchImpl })).rejects.toBe(reason);
		expect(attemptSignal?.aborted).toBe(true);
		expect(attemptSignal?.reason).toBe(reason);
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	});

	it.each([
		["pre-aborted signal with Retry-After: 60", { "retry-after": "60" }],
		["pre-aborted signal with Retry-After: 0", { "retry-after": "0" }],
	] as const)("rejects immediately in retry backoff on %s without scheduling a timer", async (_name, headers) => {
		vi.useFakeTimers();
		const reason = new Error("already aborted before backoff");
		const fetchImpl = vi.fn<typeof fetch>(async () => new Response("overloaded", { status: 503, headers }));
		try {
			await expect(
				callRemoteCompaction({ ...request, signal: AbortSignal.abort(reason), fetchImpl }),
			).rejects.toBe(reason);
			expect(fetchImpl).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects immediately in retry backoff when signal aborts before delay starts", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const fetchImpl = vi.fn<typeof fetch>(async () => {
			controller.abort("non-error reason");
			return new Response("overloaded", { status: 503, headers: { "retry-after": "30" } });
		});
		try {
			await expect(
				callRemoteCompaction({ ...request, signal: controller.signal, fetchImpl }),
			).rejects.toThrow("Compaction aborted");
			expect(fetchImpl).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		["extreme retry-after-ms", { "retry-after-ms": "999999999" }],
		["extreme numeric retry-after", { "retry-after": "86400" }],
		["far-future HTTP-date retry-after", { "retry-after": "Wed, 21 Oct 2099 07:28:00 GMT" }],
	] as const)("caps retry delay to MAX_RETRY_DELAY_MS for %s", async (_name, headers) => {
		vi.useFakeTimers();
		const fetchImpl = vi.fn<typeof fetch>(async () => new Response("rate limited", { status: 429, headers }));
		try {
			const assertion = expect(callRemoteCompaction({ ...request, fetchImpl })).rejects.toThrow("(429)");
			await vi.advanceTimersByTimeAsync(0);
			for (const attempt of [1, 2]) {
				await vi.advanceTimersByTimeAsync(MAX_RETRY_DELAY_MS - 1);
				expect(fetchImpl).toHaveBeenCalledTimes(attempt);
				await vi.advanceTimersByTimeAsync(1);
				expect(fetchImpl).toHaveBeenCalledTimes(attempt + 1);
			}
			await assertion;
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("enforces per-attempt timeout on a stalled fetch and retries until the retry limit", async () => {
		vi.useFakeTimers();
		const timeoutMs = 250;
		const signals: (AbortSignal | null | undefined)[] = [];
		const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
			signals.push(init?.signal);
			return new Promise<Response>(() => {});
		});
		try {
			expect(DEFAULT_REMOTE_COMPACTION_TIMEOUT_MS).toBeGreaterThan(0);
			const assertion = expect(
				callRemoteCompaction({ ...request, fetchImpl, timeoutMs }),
			).rejects.toThrow(`timed out after ${timeoutMs}ms`);
			await vi.advanceTimersByTimeAsync(0);
			expect(fetchImpl).toHaveBeenCalledTimes(1);
			// Attempt 0 timeout + 1000ms backoff
			await vi.advanceTimersByTimeAsync(timeoutMs - 1);
			expect(signals[0]?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(signals[0]?.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(999);
			expect(fetchImpl).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			// Attempt 1 timeout + 2000ms backoff + attempt 2 timeout
			await vi.advanceTimersByTimeAsync(timeoutMs + 2000 + timeoutMs);
			await assertion;
			expect(fetchImpl).toHaveBeenCalledTimes(3);
			expect(signals.every((signal) => signal?.aborted)).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("enforces per-attempt timeout on a stalled SSE stream, cleans up readers, and retries until limit", async () => {
		vi.useFakeTimers();
		const timeoutMs = 250;
		const streams: ReturnType<typeof streamResponse>[] = [];
		const fetchImpl = vi.fn<typeof fetch>(async () => {
			const stream = streamResponse(": heartbeat\n\n", true);
			streams.push(stream);
			return stream.response;
		});
		try {
			const assertion = expect(
				callRemoteCompaction({ ...request, fetchImpl, timeoutMs }),
			).rejects.toThrow(`timed out after ${timeoutMs}ms`);
			await vi.runAllTimersAsync();
			await assertion;
			expect(fetchImpl).toHaveBeenCalledTimes(3);
			expect(streams).toHaveLength(3);
			for (const { body, cancel } of streams) {
				expect(cancel).toHaveBeenCalledOnce();
				expect(body.locked).toBe(false);
			}
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("propagates caller abort during a stalled fetch and stops retries immediately", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const reason = new Error("caller aborted stalled fetch");
		let attemptSignal: AbortSignal | null | undefined;
		const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
			attemptSignal = init?.signal;
			return new Promise<Response>(() => {});
		});
		try {
			const assertion = expect(
				callRemoteCompaction({ ...request, signal: controller.signal, fetchImpl, timeoutMs: 5_000 }),
			).rejects.toBe(reason);
			await vi.advanceTimersByTimeAsync(100);
			expect(attemptSignal).toBeInstanceOf(AbortSignal);
			expect(attemptSignal?.aborted).toBe(false);
			controller.abort(reason);
			await assertion;
			expect(attemptSignal?.aborted).toBe(true);
			expect(attemptSignal?.reason).toBe(reason);
			expect(fetchImpl).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops retries immediately when caller aborts during post-timeout backoff", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		const reason = new Error("caller aborted during backoff");
		const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
		try {
			const assertion = expect(
				callRemoteCompaction({ ...request, signal: controller.signal, fetchImpl, timeoutMs: 250 }),
			).rejects.toBe(reason);
			await vi.advanceTimersByTimeAsync(250 + 500);
			expect(fetchImpl).toHaveBeenCalledOnce();
			controller.abort(reason);
			await assertion;
			expect(fetchImpl).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("bounded and sanitized upstream compaction responses", () => {
	const request = {
		url: "https://gateway.example/v1/responses",
		headers: buildCompactHeaders({ apiKey: "synthetic-gateway-key", sessionId: "session-bounds" }),
		body: buildCompactRequestBody(model, []),
		model,
	};

	it("sanitizes non-2xx HTTP error bodies and statusText without echoing sensitive tokens", async () => {
		const secretBodyToken = "synthetic-body-token-9f8e7d";
		const secretStatusToken = "synthetic-status-token-1a2b3c";
		const fetchImpl = vi.fn<typeof fetch>(async () =>
			new Response(
				JSON.stringify({ error: { message: `Bearer ${secretBodyToken} rejected by upstream` } }),
				{ status: 401, statusText: secretStatusToken },
			),
		);

		let caught: unknown;
		try {
			await callRemoteCompaction({ ...request, fetchImpl });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RemoteCompactionError);
		const message = (caught as Error).message;
		expect(message).toBe("Native Responses compaction failed (401): unauthorized");
		expect(message).not.toContain(secretBodyToken);
		expect(message).not.toContain(secretStatusToken);
		expect(fetchImpl).toHaveBeenCalledOnce();
	});

	it("sanitizes SSE error events and invalid JSON responses without echoing upstream tokens", async () => {
		const sseSecret = "synthetic-sse-token-4d5e6f";
		const invalidJsonSecret = "synthetic-json-token-7a8b9c";

		const authSseFetch = vi.fn<typeof fetch>(async () =>
			new Response(
				`data: ${JSON.stringify({ type: "error", error: { message: `auth_unavailable for ${sseSecret}` } })}\n\n`,
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			),
		);
		let authErr: unknown;
		try {
			await callRemoteCompaction({ ...request, fetchImpl: authSseFetch });
		} catch (error) {
			authErr = error;
		}
		expect(authErr).toBeInstanceOf(RemoteCompactionError);
		expect((authErr as Error).message).toBe("Native Responses compaction stream failed (error): auth_unavailable");
		expect((authErr as Error).message).not.toContain(sseSecret);
		expect(authSseFetch).toHaveBeenCalledOnce();

		vi.useFakeTimers();
		try {
			const invalidJsonFetch = vi.fn<typeof fetch>(async () =>
				new Response(`Bearer ${invalidJsonSecret}`, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
			const jsonPromise = callRemoteCompaction({ ...request, fetchImpl: invalidJsonFetch }).catch((error) => error);
			await vi.runAllTimersAsync();
			const jsonErr = await jsonPromise;
			expect(jsonErr).toBeInstanceOf(Error);
			expect((jsonErr as Error).message).toBe("Native Responses returned invalid JSON.");
			expect((jsonErr as Error).message).not.toContain(invalidJsonSecret);
		} finally {
			vi.useRealTimers();
		}
	});

	it("classifies auth_unavailable from a bounded error prefix and cancels oversized error streams at the cap", async () => {
		const secretToken = "synthetic-prefix-secret-001";
		const chunkSize = 4 * 1024;
		const prefixBytes = new TextEncoder().encode(`auth_unavailable: token=${secretToken} `);
		const fillerChunk = new Uint8Array(chunkSize).fill(0x78);
		let chunksPulled = 0;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksPulled += 1;
				if (chunksPulled === 1) {
					controller.enqueue(prefixBytes);
				} else {
					controller.enqueue(fillerChunk);
				}
			},
			cancel,
		});
		const fetchImpl = vi.fn<typeof fetch>(async () =>
			new Response(body, { status: 503, statusText: "Service Unavailable" }),
		);

		let caught: unknown;
		try {
			await callRemoteCompaction({ ...request, fetchImpl });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RemoteCompactionError);
		expect((caught as RemoteCompactionError).code).toBe("auth_unavailable");
		expect((caught as RemoteCompactionError).status).toBe(503);
		expect((caught as Error).message).toBe("Native Responses compaction failed (503): auth_unavailable");
		expect((caught as Error).message).not.toContain(secretToken);
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
		expect(chunksPulled * chunkSize).toBeLessThanOrEqual(MAX_ERROR_PREFIX_BYTES + chunkSize * 2);
	});

	it("stops reading oversized non-2xx error responses at MAX_ERROR_PREFIX_BYTES without reading past the cap", async () => {
		const chunkSize = 4 * 1024;
		const fillerChunk = new Uint8Array(chunkSize).fill(0x61);
		let chunksPulled = 0;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksPulled += 1;
				// Place auth_unavailable well past MAX_ERROR_PREFIX_BYTES to verify it is never read.
				if (chunksPulled * chunkSize > MAX_ERROR_PREFIX_BYTES + chunkSize * 2) {
					controller.enqueue(new TextEncoder().encode("auth_unavailable"));
				} else {
					controller.enqueue(fillerChunk);
				}
			},
			cancel,
		});
		const fetchImpl = vi.fn<typeof fetch>(async () => new Response(body, { status: 400 }));

		let caught: unknown;
		try {
			await callRemoteCompaction({ ...request, fetchImpl });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RemoteCompactionError);
		expect((caught as RemoteCompactionError).code).toBe("bad_request");
		expect((caught as Error).message).toBe("Native Responses compaction failed (400): bad_request");
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
		expect(chunksPulled * chunkSize).toBeLessThanOrEqual(MAX_ERROR_PREFIX_BYTES + chunkSize);
	});

	it("rejects oversized JSON responses via Content-Length and streaming cap and cancels the stream", async () => {
		const headerCancel = vi.fn();
		const headerBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(1024));
			},
			cancel: headerCancel,
		});
		const headerFetch = vi.fn<typeof fetch>(async () =>
			new Response(headerBody, {
				status: 200,
				headers: {
					"content-type": "application/json",
					"content-length": String(MAX_COMPACT_RESPONSE_BYTES + 1),
				},
			}),
		);
		await expect(callRemoteCompaction({ ...request, fetchImpl: headerFetch })).rejects.toThrow(
			"Native Responses compaction failed: response_too_large",
		);
		expect(headerFetch).toHaveBeenCalledOnce();
		expect(headerCancel).toHaveBeenCalledOnce();
		expect(headerBody.locked).toBe(false);

		const chunk = new Uint8Array(1024 * 1024).fill(0x20);
		let chunksPulled = 0;
		const streamCancel = vi.fn();
		const streamBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksPulled += 1;
				controller.enqueue(chunk);
			},
			cancel: streamCancel,
		});
		const streamFetch = vi.fn<typeof fetch>(async () =>
			new Response(streamBody, {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		await expect(callRemoteCompaction({ ...request, fetchImpl: streamFetch })).rejects.toThrow(
			"Native Responses compaction failed: response_too_large",
		);
		expect(streamFetch).toHaveBeenCalledOnce();
		expect(streamCancel).toHaveBeenCalledOnce();
		expect(streamBody.locked).toBe(false);
		expect(chunksPulled * chunk.byteLength).toBeLessThanOrEqual(MAX_COMPACT_RESPONSE_BYTES + chunk.byteLength * 2);
	});

	it("rejects oversized SSE streams at MAX_COMPACT_RESPONSE_BYTES and cancels the stream cleanly", async () => {
		const headerCancel = vi.fn();
		const headerBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
			},
			cancel: headerCancel,
		});
		const headerFetch = vi.fn<typeof fetch>(async () =>
			new Response(headerBody, {
				status: 200,
				headers: {
					"content-type": "text/event-stream",
					"content-length": String(MAX_COMPACT_RESPONSE_BYTES + 1),
				},
			}),
		);
		await expect(callRemoteCompaction({ ...request, fetchImpl: headerFetch })).rejects.toThrow(
			"Native Responses compaction failed: response_too_large",
		);
		expect(headerFetch).toHaveBeenCalledOnce();
		expect(headerCancel).toHaveBeenCalledOnce();
		expect(headerBody.locked).toBe(false);

		const sseChunk = new TextEncoder().encode(`: ${"x".repeat(1024 * 1024 - 4)}\n\n`);
		let chunksPulled = 0;
		const streamCancel = vi.fn();
		const streamBody = new ReadableStream<Uint8Array>({
			pull(controller) {
				chunksPulled += 1;
				controller.enqueue(sseChunk);
			},
			cancel: streamCancel,
		});
		const streamFetch = vi.fn<typeof fetch>(async () =>
			new Response(streamBody, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);
		await expect(callRemoteCompaction({ ...request, fetchImpl: streamFetch })).rejects.toThrow(
			"Native Responses compaction failed: response_too_large",
		);
		expect(streamFetch).toHaveBeenCalledOnce();
		expect(streamCancel).toHaveBeenCalledOnce();
		expect(streamBody.locked).toBe(false);
		expect(chunksPulled * sseChunk.byteLength).toBeLessThanOrEqual(
			MAX_COMPACT_RESPONSE_BYTES + sseChunk.byteLength * 2,
		);
	});
});
