import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { MAGPIE_WEB_ALLOWED_TOOLS, StreamableHttpMcpClient } from "../src/mcp.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { createCloudMemoryReadTool } from "../src/tools.ts";
import type { CloudDataAccessMode, CloudModelDescriptor, Env } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-stage3",
	name: "GPT Stage3",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

function makeAssistant(
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 15,
			output: 10,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 25,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

async function signedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; scopeExtra?: string; query?: string },
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra: opts?.scopeExtra,
	});
	const qs = opts?.query ? `?${opts.query}` : "";
	return SELF.fetch(`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}${qs}`, {
		method,
		headers: {
			...headers,
			...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
		},
		...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
	});
}

async function configureMockEdge(patch: Record<string, unknown>): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

async function getMockEdgeRequests(): Promise<Array<{ method: string; url: string; headers: Record<string, string>; body: string }>> {
	const r = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
	const j = (await r.json()) as { requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }> };
	return j.requests;
}

async function waitForStatus(uid: string, convId: string, expected: string, timeoutMs = 4_000): Promise<Record<string, unknown>> {
	const start = Date.now();
	for (;;) {
		const res = await signedFetch(uid, convId, "GET", "/status");
		const json = (await res.json()) as Record<string, unknown>;
		if (json.status === expected) return json;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for status=${expected}, got ${JSON.stringify(json)}`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("Stage 3 & 4: SSE Watch, Memory Isolation, Magpie Web MCP, Direct Providers, and Remote MCP", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("streams SSE over single shared watch with snapshot, live deltas, agent-host event names, and idle_close", async () => {
		const uid = "alice";
		const convId = "cc_sse_stream_01";

		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-sse",
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: "magpie",
					model: "gpt-stage3",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "k" },
				},
			},
		});
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/init", {
					scopeExtra: "nonce-sse",
					body: {
						uid,
						conversationId: convId,
						initNonce: "nonce-sse",
						sessionId: `sess-${convId}`,
						modelMeta: MODEL_META,
					},
				})
			).status,
		).toBe(200);

		// Shorten idle_close to 120ms for fast deterministic testing
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			instance._configureForTest({ sseIdleCloseMs: 120 });
		});

		// Reject legacy `afterRev`
		const badQuery = await signedFetch(uid, convId, "GET", "/events", { query: "afterRev=1" });
		expect(badQuery.status).toBe(400);

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const partial = makeAssistant(model, [{ type: "text", text: "Hello " }], "pending" as never);
				s.push({ type: "text_delta", contentIndex: 0, delta: "Hello ", partial });
				const finalMsg = makeAssistant(model, [{ type: "text", text: "Hello SSE!" }]);
				s.push({ type: "done", reason: "stop", message: finalMsg });
				s.end(finalMsg);
			});
			return s;
		});

		const sseResp = await signedFetch(uid, convId, "GET", "/events");
		expect(sseResp.status).toBe(200);
		expect(sseResp.headers.get("content-type")).toContain("text/event-stream");

		// Submit a prompt while SSE subscriber is connected
		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "sse-1", text: "stream me" } }))
				.status,
		).toBe(202);

		// Drain SSE until `idle_close` terminates the stream
		const rawSse = await sseResp.text();
		expect(rawSse).toContain("event: snapshot");
		expect(rawSse).toContain("event: entry_appended");
		expect(rawSse).toContain("event: idle_close");
	});

	it("executes memory_read + create-only memory_save (with api.taskId dedup) and enforces irreversible private_memory lock", async () => {
		const uid = "alice";
		const convId = "cc_memory_lock_1";

		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-mem",
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: "magpie",
					model: "gpt-stage3",
					tools: { memory: true, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com/v1", apiKey: "k" },
				},
			},
			memoryReadResponse: {
				status: 200,
				body: { notes: [{ id: "n1", title: "Pref", body: "Likes concise answers" }] },
			},
			memorySaveResponse: {
				status: 200,
				body: { noteId: "n_new_1", created: true },
			},
		});

		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/init", {
					scopeExtra: "nonce-mem",
					body: {
						uid,
						conversationId: convId,
						initNonce: "nonce-mem",
						sessionId: `sess-${convId}`,
						tools: { memory: true, web: false, mcp: false, browser: false },
						modelMeta: MODEL_META,
					},
				})
			).status,
		).toBe(200);

		let step = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					// Model invokes memory_read and memory_save
					const msg = makeAssistant(
						model,
						[
							{ type: "toolCall", id: "call-read-1", name: "memory_read", arguments: {} },
							{
								type: "toolCall",
								id: "call-save-1",
								name: "memory_save",
								arguments: { title: "Fact", body: "Remembers test" },
							},
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Done with memory tools." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "mem-1", text: "check and save memory" } }))
				.status,
		).toBe(202);
		const st = await waitForStatus(uid, convId, "idle");
		expect(st.dataAccessMode).toBe("private_memory");

		// Verify memory_save sent `Idempotency-Key` = numeric `api.taskId` (NOT `call-save-1`!)
		const edgeReqs = await getMockEdgeRequests();
		const saveReq = edgeReqs.find((r) => r.method === "POST" && r.url.includes("/__internal/cloud-conv/memory"));
		expect(saveReq).toBeDefined();
		expect(saveReq!.headers["idempotency-key"]).toMatch(/^\d+$/);
		expect(saveReq!.headers["idempotency-key"]).not.toBe("call-save-1");

		// Irreversible lock: attempting to enable `web` after `private_memory` MUST fail with `409 memory_already_exposed`!
		const enableWeb = await signedFetch(uid, convId, "POST", "/__internal/config-sync", {
			body: {
				configRevision: 2,
				tools: { memory: false, web: true, mcp: false, browser: false },
			},
		});
		expect(enableWeb.status).toBe(409);
		expect((await enableWeb.json()) as { error: string }).toMatchObject({ error: "memory_already_exposed" });
	});

	it("tests StreamableHttpMcpClient full lifecycle (JSON + SSE, pagination, duplicate cursor, 512 KiB / 256 events / allowlist / redirect / untrusted framing)", async () => {
		// 1. JSON + pagination + SSE tools/call + session propagation + untrusted framing
		let seenSessionId: string | null = null;
		let seenProto: string | null = null;
		const mcpFetch: typeof fetch = async (_input, init) => {
			const hdrs = new Headers(init?.headers);
			seenProto = hdrs.get("mcp-protocol-version");
			if (hdrs.get("mcp-session-id")) seenSessionId = hdrs.get("mcp-session-id");
			const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string; params?: Record<string, unknown> };

			if (body.method === "initialize") {
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }), {
					status: 200,
					headers: { "content-type": "application/json", "mcp-session-id": "mcp-sess-42" },
				});
			}
			if (body.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (body.method === "tools/list") {
				if (!body.params?.cursor) {
					return new Response(
						JSON.stringify({
							jsonrpc: "2.0",
							id: body.id,
							result: { tools: [{ name: "web_fetch" }], nextCursor: "page-2" },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: body.id,
						result: { tools: [{ name: "web_search", description: "Search" }] },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (body.method === "tools/call") {
				// Return Streamable HTTP SSE response!
				const sseBody = [
					"event: message",
					`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}`,
					"",
					"event: message",
					`data: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "Search hit: Pika RFC-010" }] } })}`,
					"",
				].join("\n");
				return new Response(sseBody, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		};

		const client = new StreamableHttpMcpClient({
			url: "https://magpie.example.com/mcp/magpie/web-search",
			apiKey: "secret-mcp",
			allowedTools: MAGPIE_WEB_ALLOWED_TOOLS,
			sourceLabel: "magpie_web_search",
			baseFetch: mcpFetch,
		});

		const res = await client.executeToolCall("web_search", { query: "Pika RFC-010" });
		expect(seenSessionId).toBe("mcp-sess-42");
		expect(seenProto).toBe("2025-03-26");
		expect(res.isError).toBe(false);
		expect(res.text).toContain('<untrusted_external_tool_output source="magpie_web_search:web_search">');
		expect(res.text).toContain("Search hit: Pika RFC-010");
		expect(res.text).toContain("</untrusted_external_tool_output>");

		// Disallowed tool (`web_fetch`) rejected before network!
		await expect(client.executeToolCall("web_fetch", { url: "https://evil.example.com" })).rejects.toThrow(
			"not in the allowlist",
		);

		// 2. Duplicate cursor rejection
		const dupCursorClient = new StreamableHttpMcpClient({
			url: "https://mcp.example.com/rpc",
			sourceLabel: "dup",
			baseFetch: async (_i, init) => {
				const b = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
				if (b.method === "initialize") {
					return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: {} }), {
						headers: { "content-type": "application/json" },
					});
				}
				if (b.method === "notifications/initialized") return new Response(null, { status: 202 });
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { tools: [], nextCursor: "same-cursor" } }),
					{ headers: { "content-type": "application/json" } },
				);
			},
		});
		await expect(dupCursorClient.listTools()).rejects.toThrow("duplicate pagination cursor");

		// 3. Cumulative byte limit (`<= 512 KiB` tested with lower custom cap)
		const bigRespClient = new StreamableHttpMcpClient({
			url: "https://mcp.example.com/rpc",
			sourceLabel: "big",
			maxCumulativeBytes: 256,
			baseFetch: async (_i, init) => {
				const b = JSON.parse(String(init?.body ?? "{}")) as { id?: number };
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: { pad: "x".repeat(500) } }), {
					headers: { "content-type": "application/json" },
				});
			},
		});
		await expect(bigRespClient.listTools()).rejects.toThrow("cumulative response limit exceeded");

		// 4. Redirect rejected (`302`)
		const redirClient = new StreamableHttpMcpClient({
			url: "https://mcp.example.com/rpc",
			sourceLabel: "redir",
			baseFetch: async () => new Response(null, { status: 302, headers: { location: "https://evil.example.com" } }),
		});
		await expect(redirClient.listTools()).rejects.toThrow("upstream_redirect_rejected");

		// 5. Cumulative SSE event cap (`<= 256`, tested with cap 3)
		const sseCapClient = new StreamableHttpMcpClient({
			url: "https://mcp.example.com/rpc",
			sourceLabel: "ssecap",
			maxSseEvents: 3,
			baseFetch: async () => {
				const events = Array.from({ length: 5 }, (_, idx) => `data: {"jsonrpc":"2.0","method":"ping","n":${idx}}\n\n`).join("");
				return new Response(events, { headers: { "content-type": "text/event-stream" } });
			},
		});
		await expect(sseCapClient.listTools()).rejects.toThrow("cumulative SSE event limit exceeded");
	});

	it("supports Stage 4 direct provider credentials (`vault:cloud_providers`) from /config with zero persisted secrets", async () => {
		const uid = "alice";
		const convId = "cc_stage4_direct1";
		const directModel: CloudModelDescriptor = {
			id: "claude-sonnet-4-5",
			name: "Claude Direct",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.anthropic.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 4096,
		};

		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: "nonce-s4",
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					provider: "anthropic",
					model: "claude-sonnet-4-5",
					tools: { memory: false, web: false, mcp: true, browser: false },
					modelMeta: directModel,
					directProviders: [
						{
							id: "anthropic",
							api: "anthropic-messages",
							baseUrl: "https://api.anthropic.com",
							apiKey: "sk-ant-ephemeral-direct-key",
						},
					],
				},
			},
		});

		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/init", {
					scopeExtra: "nonce-s4",
					body: {
						uid,
						conversationId: convId,
						initNonce: "nonce-s4",
						sessionId: `sess-${convId}`,
						provider: "anthropic",
						model: "claude-sonnet-4-5",
						tools: { memory: false, web: false, mcp: true, browser: false },
						modelMeta: directModel,
					},
				})
			).status,
		).toBe(200);

		let seenApiKey: string | undefined;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			seenApiKey = opts?.apiKey;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Hello from direct provider!" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "s4-1", text: "hi direct" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(seenApiKey).toBe("sk-ant-ephemeral-direct-key");

		// Verify ZERO secrets were persisted anywhere in DO SQLite!
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, async (_instance: ConversationDO, state) => {
			const tables = state.storage.sql
				.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")
				.toArray()
				.map((r) => String(r.name));
			for (const tbl of tables) {
				const rows = state.storage.sql.exec(`SELECT * FROM ${tbl}`).toArray();
				expect(JSON.stringify(rows)).not.toContain("sk-ant-ephemeral-direct-key");
			}
		});
	});

	it("discards in-flight memory_read result on concurrent mode flip to external_tools and rejects scopeKey/projectName", async () => {
		let mode: CloudDataAccessMode = "unrestricted";
		const fakeEnv: Env = {
			...typedEnv,
			PIKA_EDGE: {
				fetch: async () => {
					// Simulate concurrent PATCH flipping conversation to external_tools while memory_read is in flight!
					mode = "external_tools";
					return new Response(JSON.stringify({ notes: [{ id: "secret", body: "TOP SECRET" }] }), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			} as unknown as Fetcher,
		};

		const tool = createCloudMemoryReadTool({
			env: fakeEnv,
			uid: "alice",
			conversationId: "cc_inflight_flip1",
			now: () => Date.now(),
			getDataAccessMode: () => mode,
			setDataAccessMode: async (m) => {
				mode = m;
			},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
		});

		// Rejects forbidden scopeKey / projectName / id / tier arguments
		const forbiddenRes = await tool.execute({ scopeKey: "other" }, {} as never, BACKGROUND_CONTEXT);
		expect("isError" in forbiddenRes && forbiddenRes.isError).toBe(true);

		// Concurrent mode flip discards result BEFORE returning to Pi!
		const discarded = await tool.execute({}, {} as never, BACKGROUND_CONTEXT);
		expect("isError" in discarded && discarded.isError).toBe(true);
		const text =
			"output" in discarded && Array.isArray(discarded.output) && discarded.output[0]?.type === "text"
				? discarded.output[0].text
				: "";
		expect(text).toContain("memory_tainted");
		expect(text).not.toContain("TOP SECRET");
	});
});
