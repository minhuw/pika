import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { JsonObject } from "@earendil-works/pi-durable";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getToolReplaySafety } from "../src/approvals.ts";
import { deriveDoName, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { resolveApprovalDestination } from "../src/destination.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import {
	type CloudToolHost,
	computeDeterministicAttentionItemId,
	computeEnabledCloudToolNames,
	createBotAskTool,
	createBotItemTool,
	createBotProposeMemoryTool,
	MAX_PROPOSED_MEMORY_BODY_BYTES,
	MAX_PROPOSED_MEMORY_HOOK_CHARS,
	MAX_PROPOSED_MEMORY_TITLE_CHARS,
} from "../src/tools.ts";
import {
	APPROVAL_DEFAULT_TTL_MS,
	type CloudConversationTools,
	type CloudDataAccessMode,
	type CloudModelDescriptor,
	type CloudOwnerKind,
	type CloudRemoteMcpConfig,
	type Env,
	type PolicyEffect,
	type TrustClass,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-attention",
	name: "GPT Attention",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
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
			input: 12,
			output: 8,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 20,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function toolCall(id: string, name: string, args: JsonObject) {
	return { type: "toolCall" as const, id, name, arguments: args };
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
	return SELF.fetch(
		`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}${qs}`,
		{
			method,
			headers: {
				...headers,
				...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
		},
	);
}

async function configureMockEdge(patch: Record<string, unknown>): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(patch),
	});
}

async function resetMockEdge(): Promise<void> {
	await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
}

interface MockProjectionPayload {
	itemId?: string;
	approvalId?: string;
	kind?: string;
	convId?: string;
	conversationId?: string;
	botId?: string | null;
	source?: string;
	state: string;
	toolName?: string;
	title?: string;
	body?: string;
	targetSummary?: string;
	frozenPolicyTarget?: unknown;
	metadata?: Record<string, unknown>;
	projRev: number;
}

async function getProjectionRequests(): Promise<MockProjectionPayload[]> {
	const r = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
	const j = (await r.json()) as {
		requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }>;
	};
	return j.requests
		.filter((req) => req.url.includes("/__internal/cloud-conv/approval-projection"))
		.map((req) => JSON.parse(req.body) as MockProjectionPayload);
}

async function waitForStatus(
	uid: string,
	convId: string,
	expected: string,
	timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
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

async function waitUntil(predicate: () => Promise<boolean>, label: string, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	for (;;) {
		if (await predicate()) return;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for ${label}`);
		}
		await new Promise((r) => setTimeout(r, 20));
	}
}

async function initConv(
	uid: string,
	convId: string,
	opts?: {
		ownerKind?: CloudOwnerKind;
		botId?: string | null;
		trustClass?: TrustClass;
		botEpoch?: number;
		toolEffects?: Record<string, PolicyEffect> | null;
		dataAccessMode?: CloudDataAccessMode;
		tools?: Partial<CloudConversationTools>;
		remoteMcpServers?: CloudRemoteMcpConfig[];
		magpieCloud?: { baseUrl: string; apiKey: string } | null;
	},
): Promise<DurableObjectStub> {
	const nonce = `nonce-${convId}`;
	const ownerKind = opts?.ownerKind ?? "bot_persistent";
	const botId = opts?.botId !== undefined ? opts.botId : ownerKind === "human" ? null : "bot_att_1";
	const trustClass = opts?.trustClass ?? "owner_trusted";
	const botEpoch = opts?.botEpoch ?? 1;
	const tools = {
		memory: true,
		web: ownerKind !== "human",
		mcp: ownerKind !== "human",
		browser: false,
		...(opts?.tools ?? {}),
	};
	const dataAccessMode = opts?.dataAccessMode ?? (tools.web || tools.mcp ? "external_tools" : "unrestricted");
	const magpieCloud =
		opts?.magpieCloud !== undefined
			? opts.magpieCloud
			: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" };

	await configureMockEdge({
		configResponse: {
			status: 200,
			body: {
				conversationId: convId,
				lifecycleState: "active",
				initNonce: nonce,
				configRevision: 1,
				archiveEpoch: 1,
				sessionId: `sess-${convId}`,
				dataAccessMode,
				paused: false,
				ownerKind,
				botId,
				botEpoch,
				trustClass,
				toolEffects: opts?.toolEffects ?? null,
				provider: MODEL_META.provider,
				model: MODEL_META.id,
				thinking: "off",
				serviceTier: "standard",
				tools,
				modelMeta: MODEL_META,
				magpieCloud,
				remoteMcpServers: opts?.remoteMcpServers ?? [],
			},
		},
	});

	const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
	const resp = await signedFetch(uid, convId, "POST", "/__internal/init", {
		scopeExtra: nonce,
		body: {
			uid,
			conversationId: convId,
			initNonce: nonce,
			sessionId: `sess-${convId}`,
			ownerKind,
			botId,
			trustClass,
			botEpoch,
			toolEffects: opts?.toolEffects ?? undefined,
			tools,
			dataAccessMode,
			modelMeta: MODEL_META,
		},
	});
	expect(resp.status).toBe(200);
	return stub;
}

async function seedOpenApproval(
	stub: DurableObjectStub,
	opts: {
		approvalId: string;
		toolName: string;
		targetSummary: string;
		botEpoch?: number;
		nowMs: number;
		expiresAt?: number;
		projDirty?: 0 | 1;
		frozenPolicyTarget?: Record<string, unknown>;
		normalizedArgs?: Record<string, unknown>;
		destinationJson?: string | null;
	},
): Promise<void> {
	await runInDurableObject(stub, (_instance, state) => {
		state.storage.sql.exec(
			`INSERT INTO host_approvals (
				approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
				target_summary, replay_safety, bot_epoch, state, expires_at,
				external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending,
				destination_json, last_result_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, 'safe', ?, 'open', ?, 0, 0, 1, ?, 0, ?, NULL, ?, ?)`,
			opts.approvalId,
			`intent_${opts.approvalId}`,
			opts.toolName,
			JSON.stringify(opts.normalizedArgs ?? {}),
			JSON.stringify(opts.frozenPolicyTarget ?? { toolName: opts.toolName, nodeId: "node_1" }),
			opts.targetSummary,
			opts.botEpoch ?? 1,
			opts.expiresAt ?? opts.nowMs + APPROVAL_DEFAULT_TTL_MS,
			opts.projDirty ?? 1,
			opts.destinationJson ?? null,
			opts.nowMs,
			opts.nowMs,
		);
	});
}

describe("Commit 2: Unified AttentionItem projections & Bot need/memory proposal tools", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("emits monotone host_approval projections with source='conv' and title across approve, deny, abort, eager pause-cutoff, seal, and 24h expiry", async () => {
		const uid = "alice";
		const baseNow = 1_750_000_000_000;

		expect(getToolReplaySafety("bot_ask")).toBe("safe");
		expect(getToolReplaySafety("bot_propose_memory")).toBe("safe");

		// 1. Approve & Deny paths
		{
			const convId = "cc_att_apr_deny_1";
			const stub = await initConv(uid, convId, {
				ownerKind: "bot_persistent",
				botId: "bot_att_1",
				botEpoch: 1,
				toolEffects: { agent_spawn: "ask" },
			});
			setTestProviderStreamFactory((model) => {
				const s = createAssistantMessageEventStream();
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "acknowledged" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
				return s;
			});
			await runInDurableObject(stub, (instance: ConversationDO) => {
				instance._configureForTest({
					now: () => baseNow,
					onExecuteApprovedToolForTest: async () => ({ externalReceipt: true, result: { spawned: true } }),
				});
			});

			await seedOpenApproval(stub, {
				approvalId: "apr_approve_1",
				toolName: "agent_spawn",
				targetSummary: "Spawn worker on node_1",
				nowMs: baseNow,
				projDirty: 0,
			});
			await seedOpenApproval(stub, {
				approvalId: "apr_deny_1",
				toolName: "worktree_create",
				targetSummary: "Create worktree feat/x",
				nowMs: baseNow,
				projDirty: 0,
			});

			const approveResp = await signedFetch(uid, convId, "POST", "/commands", {
				body: {
					type: "approval_approve",
					approvalId: "apr_approve_1",
					snapshot: {
						approvalId: "apr_approve_1",
						frozenPolicyTarget: { toolName: "agent_spawn", nodeId: "node_1" },
						snapPaused: false,
						snapEpoch: 1,
						snapPolicyEffect: "ask",
					},
				},
			});
			expect(approveResp.status).toBe(200);

			const denyResp = await signedFetch(uid, convId, "POST", "/commands", {
				body: { type: "approval_deny", approvalId: "apr_deny_1", reason: "not_now" },
			});
			expect(denyResp.status).toBe(200);

			const projs = await getProjectionRequests();
			expect(projs).toContainEqual(
				expect.objectContaining({
					approvalId: "apr_approve_1",
					kind: "host_approval",
					source: "conv",
					title: "Start an agent",
					body: "Runs agent_spawn: Spawn worker on node_1.",
					toolName: "agent_spawn",
					targetSummary: "Spawn worker on node_1",
					frozenPolicyTarget: { toolName: "agent_spawn", nodeId: "node_1" },
					expiresAt: baseNow + APPROVAL_DEFAULT_TTL_MS,
					metadata: { toolName: "agent_spawn", targetSummary: "Spawn worker on node_1" },
					state: "completed",
					projRev: 2,
				}),
			);
			expect(projs).toContainEqual(
				expect.objectContaining({
					approvalId: "apr_deny_1",
					kind: "host_approval",
					source: "conv",
					title: "Create a worktree",
					state: "denied",
					projRev: 2,
				}),
			);
			await waitForStatus(uid, convId, "idle");
		}

		// 2. Owner abort eagerly clears Needs-you with source='conv' & title
		{
			await resetMockEdge();
			const convId = "cc_att_abort_1";
			const stub = await initConv(uid, convId, {
				ownerKind: "bot_persistent",
				botId: "bot_att_1",
				botEpoch: 1,
			});
			await seedOpenApproval(stub, {
				approvalId: "apr_abort_1",
				toolName: "agent_send",
				targetSummary: "Send steer to worker",
				nowMs: baseNow,
				projDirty: 0,
			});

			const abortResp = await signedFetch(uid, convId, "POST", "/commands", {
				body: { type: "abort" },
			});
			expect(abortResp.status).toBe(200);

			const projs = await getProjectionRequests();
			expect(projs).toContainEqual(
				expect.objectContaining({
					approvalId: "apr_abort_1",
					kind: "host_approval",
					source: "conv",
					title: "Send a message to an agent",
					state: "cancelled",
					projRev: 2,
				}),
			);
		}

		// 3. Pause cutoff eagerly clears Needs-you WITHOUT waiting for alarm!
		{
			await resetMockEdge();
			const convId = "cc_att_pause_cutoff_1";
			const stub = await initConv(uid, convId, {
				ownerKind: "bot_persistent",
				botId: "bot_att_1",
				botEpoch: 1,
			});
			await seedOpenApproval(stub, {
				approvalId: "apr_pause_1",
				toolName: "document_edit",
				targetSummary: "Edit doc_1 directly",
				botEpoch: 1,
				nowMs: baseNow,
				projDirty: 0,
			});

			const cutoffResp = await signedFetch(uid, convId, "POST", "/__internal/pause-cutoff", {
				body: { botId: "bot_att_1", abortEpoch: 2 },
			});
			expect(cutoffResp.status).toBe(200);
			const cutoffBody = (await cutoffResp.json()) as { acked: boolean };
			expect(cutoffBody.acked).toBe(true);

			// Must have ALREADY projected cancelled immediately (ZERO alarm calls!)
			const projs = await getProjectionRequests();
			expect(projs).toContainEqual(
				expect.objectContaining({
					approvalId: "apr_pause_1",
					kind: "host_approval",
					source: "conv",
					title: "Edit a document",
					state: "cancelled",
					projRev: 2,
				}),
			);

			// And proj_dirty must already be 0 in local SQLite
			const dirtyCount = await runInDurableObject(stub, (_i, state) => {
				const rows = [...state.storage.sql.exec(`SELECT proj_dirty FROM host_approvals WHERE approval_id = 'apr_pause_1'`)];
				return Number(rows[0]?.proj_dirty ?? -1);
			});
			expect(dirtyCount).toBe(0);
		}

		// 4. Seal eagerly clears Needs-you with source='conv' & title
		{
			await resetMockEdge();
			const convId = "cc_att_seal_1";
			const stub = await initConv(uid, convId, {
				ownerKind: "bot_persistent",
				botId: "bot_att_1",
				botEpoch: 1,
			});
			await seedOpenApproval(stub, {
				approvalId: "apr_seal_1",
				toolName: "cloud_mcp_call",
				targetSummary: "Call remote MCP",
				nowMs: baseNow,
				projDirty: 0,
			});

			const sealResp = await signedFetch(uid, convId, "POST", "/__internal/seal", { body: {} });
			expect(sealResp.status).toBe(200);

			const projs = await getProjectionRequests();
			expect(projs).toContainEqual(
				expect.objectContaining({
					approvalId: "apr_seal_1",
					kind: "host_approval",
					source: "conv",
					title: "Call a remote tool",
					state: "cancelled",
					projRev: 2,
				}),
			);
		}

		// 5. 24h Expiry via alarm clears Needs-you with source='conv' & title
		{
			await resetMockEdge();
			const convId = "cc_att_expire_1";
			const stub = await initConv(uid, convId, {
				ownerKind: "bot_persistent",
				botId: "bot_att_1",
				botEpoch: 1,
			});
			let clockNow = baseNow;
			await runInDurableObject(stub, (instance: ConversationDO) => {
				instance._configureForTest({ now: () => clockNow });
			});
			await seedOpenApproval(stub, {
				approvalId: "apr_expire_1",
				toolName: "memory_save",
				targetSummary: "Save user memory",
				nowMs: baseNow,
				expiresAt: baseNow + APPROVAL_DEFAULT_TTL_MS,
				projDirty: 0,
			});

			// Advance past 24h TTL and run alarm
			clockNow = baseNow + APPROVAL_DEFAULT_TTL_MS + 1_000;
			await runInDurableObject(stub, (_i, state) => {
				void state.storage.setAlarm(Date.now() + 1_000);
			});
			await runDurableObjectAlarm(stub);

			const projs = await getProjectionRequests();
			expect(projs).toContainEqual(
				expect.objectContaining({
					approvalId: "apr_expire_1",
					kind: "host_approval",
					source: "conv",
					title: "Save a memory note",
					state: "expired",
					projRev: 2,
				}),
			);
		}
	});

	it.each([
		["mcp__magpie_web_search__web_search", "Search the web"],
		["recall_search", "Search past sessions"],
	])("keeps the query of %s out of the stored approval and its projection", async (toolName, title) => {
		const secret = "tiger-lily";
		const query = `why does postgresql://admin:${secret}@db.internal:5432/prod refuse`;
		const uid = "alice";
		const convId = `cc_att_query_${title.length}`;
		const stub = await initConv(uid, convId, {
			toolEffects: { [toolName]: "ask" },
		});
		await configureMockEdge({ policyDecisionResponse: { status: 200, body: { effect: "ask" } } });
		let turn = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				const msg =
					turn === 1
						? makeAssistant(model, [toolCall("q1", toolName, { query })], "toolUse")
						: makeAssistant(model, [{ type: "text", text: "Waiting." }]);
				s.push({ type: "done", reason: turn === 1 ? "toolUse" : "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const admitted = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: `occ-${convId}`,
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Look into the database",
			},
		});
		expect(admitted.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		await waitUntil(async () => (await getProjectionRequests()).length > 0, "approval projection");

		const [row] = await runInDurableObject(stub, (_i, state) => [
			...state.storage.sql.exec(
				`SELECT target_summary, frozen_policy_target_json, normalized_args_json, destination_json FROM host_approvals`,
			),
		]);
		expect(row?.target_summary).toBe(title);
		expect(row?.frozen_policy_target_json).not.toContain(secret);
		// Approve must still run the exact call.
		expect(JSON.parse(String(row?.normalized_args_json))).toMatchObject({ query });

		const projs = await getProjectionRequests();
		expect(projs[0]).toMatchObject({ kind: "host_approval", state: "open", toolName, title, targetSummary: title });
		const expectedBody =
			toolName === "mcp__magpie_web_search__web_search"
				? `Runs ${toolName}: ${title} at https://magpie.example.com/mcp/magpie/web-search. The search query is not shown.`
				: `Runs ${toolName}: ${title}. The search query is not shown.`;
		expect(projs[0]?.body).toBe(expectedBody);
		expect(JSON.stringify(projs)).not.toMatch(/tiger-lily|db\.internal/);
		if (toolName === "mcp__magpie_web_search__web_search") {
			expect(row?.destination_json).toContain("https://magpie.example.com/mcp/magpie/web-search");
			expect(projs[0]?.metadata).toMatchObject({
				destination: "https://magpie.example.com/mcp/magpie/web-search",
			});
		} else {
			expect(row?.destination_json).toBeNull();
		}
	});

	it("still approves a web search that an older version stored with its query, and never shows the query", async () => {
		const uid = "alice";
		const convId = "cc_att_old_search";
		const toolName = "mcp__magpie_web_search__web_search";
		const query = "tiger-lily layoffs";
		const stub = await initConv(uid, convId, { toolEffects: { [toolName]: "ask" } });
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const now = Date.now();
		const executed: unknown[] = [];
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => now,
				onExecuteApprovedToolForTest: async (row) => {
					executed.push(JSON.parse(row.normalized_args_json));
					return { externalReceipt: true, result: { ok: true } };
				},
			});
		});
		const oldTarget = { toolName, triggerKind: "owner_schedule", query };
		for (const approvalId of ["apr_old_ok", "apr_old_mismatch"]) {
			await seedOpenApproval(stub, {
				approvalId,
				toolName,
				targetSummary: `Web search: ${query}`,
				normalizedArgs: { query },
				frozenPolicyTarget: oldTarget,
				nowMs: now,
				projDirty: 1,
			});
		}
		const approve = (approvalId: string, frozenPolicyTarget: unknown) =>
			signedFetch(uid, convId, "POST", "/commands", {
				body: {
					type: "approval_approve",
					approvalId,
					snapshot: { approvalId, frozenPolicyTarget, snapPaused: false, snapEpoch: 1, snapPolicyEffect: "ask" },
				},
			});

		// While it is open, only the target that PikaDO needs for Approve is exact.
		await runInDurableObject(stub, (_i, state) => state.storage.setAlarm(Date.now() + 1_000));
		await runDurableObjectAlarm(stub);
		const open = (await getProjectionRequests()).filter((p) => p.state === "open");
		expect(open.map((p) => p.approvalId).sort()).toEqual(["apr_old_mismatch", "apr_old_ok"]);
		for (const { frozenPolicyTarget, ...shown } of open) {
			expect(frozenPolicyTarget).toEqual(oldTarget);
			expect(shown).toMatchObject({ title: "Search the web", targetSummary: "Search the web" });
			expect(JSON.stringify(shown)).not.toContain("tiger-lily");
		}

		await resetMockEdge();
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: `nonce-${convId}`,
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "unrestricted",
					paused: false,
					ownerKind: "bot_persistent",
					botId: "bot_att_1",
					botEpoch: 1,
					trustClass: "owner_trusted",
					toolEffects: { [toolName]: "ask" },
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					thinking: "off",
					serviceTier: "standard",
					tools: { memory: true, web: true, mcp: true, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
					remoteMcpServers: [],
				},
			},
		});
		// Older rows have no destination record, so Approve cancels them before running.
		const oldOk = await approve("apr_old_ok", oldTarget);
		expect(oldOk.status).toBe(409);
		expect(await oldOk.json()).toMatchObject({ error: "destination_not_recorded", state: "cancelled" });
		expect(executed).toEqual([]);
		// The target comparison stays exact: a target without the query is another target.
		const mismatch = await approve("apr_old_mismatch", { toolName, triggerKind: "owner_schedule" });
		expect(mismatch.status).toBe(409);
		expect(await mismatch.json()).toMatchObject({ error: "frozen_policy_target_mismatch" });
		expect(executed).toHaveLength(0);

		const settled = await getProjectionRequests();
		expect(settled).toContainEqual(expect.objectContaining({ approvalId: "apr_old_ok", state: "cancelled" }));
		expect(settled).toContainEqual(expect.objectContaining({ approvalId: "apr_old_mismatch", state: "cancelled" }));
		expect(settled[0]?.frozenPolicyTarget).toEqual({ toolName, triggerKind: "owner_schedule" });
		expect(JSON.stringify(settled)).not.toContain("tiger-lily");
	});

	it("removes a credential from the summary of an approval that an older version stored", async () => {
		const uid = "alice";
		const convId = "cc_att_old_row";
		const stub = await initConv(uid, convId);
		await seedOpenApproval(stub, {
			approvalId: "apr_old_1",
			toolName: "memory_save",
			targetSummary: 'Save memory note "postgresql://admin:tiger-lily@db.internal:5432/prod" (user)',
			nowMs: Date.now(),
			projDirty: 0,
		});
		const denied = await signedFetch(uid, convId, "POST", "/commands", { body: { type: "approval_deny", approvalId: "apr_old_1" } });
		expect(denied.status).toBe(200);
		const proj = (await getProjectionRequests()).find((p) => p.approvalId === "apr_old_1");
		expect(proj?.targetSummary).toBe('Save memory note "postgresql://[redacted]@db.internal:5432/prod" (user)');
		expect(JSON.stringify(proj)).not.toContain("tiger-lily");
	});

	it("registers bot_ask and bot_propose_memory for Bots (including untrusted_external), excludes Human, and sends only named fields", async () => {
		// 1. Human conversations exclude both tools in computeEnabledCloudToolNames and refuse direct execution
		const humanEnabled = computeEnabledCloudToolNames(
			{ memory: true, web: true, mcp: true, browser: true, nodes: true, waits: true },
			"unrestricted",
			true,
			{ ownerKind: "human" },
		);
		expect(humanEnabled).not.toContain("bot_ask");
		expect(humanEnabled).not.toContain("bot_propose_memory");

		const botEnabled = computeEnabledCloudToolNames(
			{ memory: true, web: false, mcp: false, browser: false },
			"unrestricted",
			false,
			{
				ownerKind: "bot_automated",
				toolEffects: { bot_ask: "allow", bot_propose_memory: "allow" },
			},
		);
		expect(botEnabled).toContain("bot_ask");
		expect(botEnabled).toContain("bot_propose_memory");

		// Deterministic replay id derivation still backs bot_propose_memory.
		const idA = await computeDeterministicAttentionItemId("need", "cc_1", "task:7", "bot_propose_memory");
		const idB = await computeDeterministicAttentionItemId("need", "cc_1", "task:7", "bot_propose_memory");
		expect(idA).toBe(idB);
		expect(idA).toMatch(/^need_[0-9a-f]{64}$/);

		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const makeUnitHost = (ownerKind: CloudOwnerKind, effect: PolicyEffect = "allow"): CloudToolHost => ({
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async (input: unknown, init?: { body?: unknown }) => {
						calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
						return new Response(JSON.stringify({ ok: true, itemId: "ask_unit_1", state: "open" }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				},
			} as unknown as Env,
			uid: "alice",
			conversationId: "cc_unit_att_1",
			now: () => 1_750_000_000_000,
			getDataAccessMode: () => "unrestricted",
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
			getOwnerKind: () => ownerKind,
			getBotId: () => (ownerKind === "human" ? null : "bot_unit_1"),
			getToolEffect: () => effect,
		});

		const humanAsk = createBotAskTool(makeUnitHost("human"));
		const humanAskRes = await humanAsk.execute(
			{ questions: [{ question: "Proceed?", options: [{ label: "yes" }, { label: "no" }] }] },
			{ taskId: 1 } as never,
			{} as never,
		);
		expect(humanAskRes).toMatchObject({ isError: true });
		expect((humanAskRes as { output: Array<{ text: string }> }).output[0]?.text).toContain("policy_denied");
		expect(calls).toHaveLength(0);

		const humanMem = createBotProposeMemoryTool(makeUnitHost("human"));
		const humanMemRes = await humanMem.execute(
			{ title: "Preference", body: "User prefers concise replies" },
			{ taskId: 2 } as never,
			{} as never,
		);
		expect(humanMemRes).toMatchObject({ isError: true });
		expect((humanMemRes as { output: Array<{ text: string }> }).output[0]?.text).toContain("policy_denied");

		// bot_ask sends only its named fields, ignoring a trigger or other extra keys in the arguments.
		const botAsk = createBotAskTool(makeUnitHost("bot_persistent", "allow"));
		const asked = (await botAsk.execute(
			{
				questions: [
					{
						question: "Which branch?",
						options: [
							{ label: "main", detail: "only main", badge: "ignored" },
							{ label: "feature", extra: true },
						],
						header: "ignored",
					},
				],
				item: 3,
				triggerKind: "look_around",
				kind: "question",
				title: "ignored",
				metadata: { needKind: "proposal" },
			} as never,
			{ taskId: 7 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(asked.isError).not.toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toContain("/__internal/cloud-conv/tools");
		expect(calls[0]!.body.tool).toBe("bot_ask");
		expect(calls[0]!.body.taskId).toBe("7");
		expect(calls[0]!.body.args).toEqual({
			questions: [
				{
					question: "Which branch?",
					options: [{ label: "main", detail: "only main" }, { label: "feature" }],
				},
			],
			item: 3,
		});
		expect(asked.output[0]?.text).toContain("ask_unit_1");

		// 2. End-to-end untrusted_external Bot turn calling bot_ask and bot_propose_memory
		await resetMockEdge();
		await configureMockEdge({
			cloudConvToolResponse: { status: 200, body: { ok: true, itemId: "ask_ext_1", state: "open" } },
		});
		const uid = "alice";
		const convId = "cc_att_untrusted_bot_1";
		await initConv(uid, convId, {
			ownerKind: "bot_automated",
			botId: "bot_ext_1",
			trustClass: "untrusted_external",
			botEpoch: 1,
			toolEffects: {
				bot_ask: "allow",
				bot_propose_memory: "allow",
			},
		});

		let turn = 0;
		const seenToolResults: Array<{ toolName: string; text: string; isError?: boolean }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			turn++;
			if (turn === 2) {
				for (const msg of ctx.messages as Array<{ role?: string; toolName?: string; isError?: boolean; content?: Array<{ text?: string }> }>) {
					if (msg.role === "toolResult" && msg.toolName) {
						seenToolResults.push({
							toolName: msg.toolName,
							isError: msg.isError,
							text: msg.content?.[0]?.text ?? "",
						});
					}
				}
			}
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				if (turn === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("tc_q1", "bot_ask", {
								questions: [
									{
										question: "Which target branch?",
										options: [{ label: "main" }, { label: "release-v2" }],
									},
								],
							}),
							toolCall("tc_m1", "bot_propose_memory", {
								title: "Release branch convention",
								body: "Always target release-v2 for backport PRs.",
								hook: "backport branch target",
								category: "workflow",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Asked the owner and proposed memory." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const admitResp = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "webhook",
				occurrenceId: "wh_att_1",
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "untrusted_external",
				botEpoch: 1,
				message: "External webhook payload arrived",
				toolEffects: {
					bot_ask: "allow",
					bot_propose_memory: "allow",
				},
			},
		});
		expect(admitResp.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		await waitUntil(async () => (await getProjectionRequests()).length >= 1, "bot memory projection");
		const projs = await getProjectionRequests();
		expect(projs.some((p) => p.kind === "bot_question")).toBe(false);
		const memProj = projs.find((p) => p.kind === "bot_memory_proposal");
		expect(memProj).toEqual(
			expect.objectContaining({
				kind: "bot_memory_proposal",
				convId,
				botId: "bot_ext_1",
				source: "conv",
				state: "open",
				toolName: "bot_propose_memory",
				title: "Release branch convention",
				body: "Always target release-v2 for backport PRs.",
				projRev: 1,
				metadata: expect.objectContaining({
					title: "Release branch convention",
					hook: "backport branch target",
					category: "workflow",
					scopeKey: "bot:bot_ext_1",
				}),
			}),
		);
		expect(memProj?.metadata).not.toHaveProperty("body");

		expect(seenToolResults.length).toBe(2);
		const askResult = seenToolResults.find((tr) => tr.toolName === "bot_ask");
		expect(askResult?.isError).not.toBe(true);
		expect(JSON.parse(askResult?.text ?? "{}")).toMatchObject({ ok: true, itemId: "ask_ext_1", state: "open" });
		const memResult = seenToolResults.find((tr) => tr.toolName === "bot_propose_memory");
		expect(memResult?.isError).not.toBe(true);

		// The untrusted Bot's bot_ask reached PikaDO with only its named fields.
		const requestsResp = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
		const recorded = (await requestsResp.json()) as {
			requests: Array<{ method: string; url: string; body: string }>;
		};
		const toolReq = recorded.requests.find((req) => req.url.includes("/__internal/cloud-conv/tools"));
		expect(toolReq).toBeDefined();
		const toolBody = JSON.parse(toolReq!.body) as { tool: string; args: Record<string, unknown> };
		expect(toolBody.tool).toBe("bot_ask");
		expect(toolBody.args).toEqual({
			questions: [{ question: "Which target branch?", options: [{ label: "main" }, { label: "release-v2" }] }],
		});
	});

	it("bot_ask sends only its named fields", async () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const host: CloudToolHost = {
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async (input: unknown, init?: { body?: unknown }) => {
						calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
						return new Response(JSON.stringify({ ok: true, itemId: "ask_named_fields", state: "open" }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				} as unknown as Env,
			} as unknown as Env,
			uid: "alice",
			conversationId: "cc_unit_att_named_fields",
			now: () => 1_750_000_000_000,
			getDataAccessMode: () => "unrestricted",
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
			getOwnerKind: () => "bot_persistent",
			getBotId: () => "bot_unit_1",
			getToolEffect: () => "allow",
		};
		const botAsk = createBotAskTool(host);
		const asked = (await botAsk.execute(
			{
				questions: [
					{
						question: "Which branch?",
						options: [
							{ label: "main", detail: "only main", badge: "ignored" },
							{ label: "feature", extra: true },
						],
						header: "ignored",
					},
				],
				triggerKind: "look_around",
				kind: "question",
				title: "ignored",
				metadata: { needKind: "proposal" },
			} as never,
			{ taskId: 7 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(asked.isError).not.toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toContain("/__internal/cloud-conv/tools");
		expect(calls[0]!.body.tool).toBe("bot_ask");
		expect(calls[0]!.body.taskId).toBe("7");
		expect(calls[0]!.body.args).toEqual({
			questions: [
				{
					question: "Which branch?",
					options: [{ label: "main", detail: "only main" }, { label: "feature" }],
				},
			],
		});
		expect(asked.output[0]?.text).toContain("ask_named_fields");

		// A safe integer item is passed through, including 0: the server refuses invalid numbers.
		await botAsk.execute(
			{
				questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }],
				item: 0,
			} as never,
			{ taskId: 8 } as never,
			{} as never,
		);
		expect(calls).toHaveLength(2);
		expect(calls[1]!.body.args).toEqual({
			questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }],
			item: 0,
		});
	});

	it("bot_ask names its limits in the schema and in an invalid-args error", async () => {
		let edgeCalls = 0;
		const host: CloudToolHost = {
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async () => {
						edgeCalls++;
						return new Response(JSON.stringify({ ok: true, itemId: "ask_limit", state: "open" }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				} as unknown as Env,
			} as unknown as Env,
			uid: "alice",
			conversationId: "cc_unit_att_limits",
			now: () => 1_750_000_000_000,
			getDataAccessMode: () => "unrestricted",
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
			getOwnerKind: () => "bot_persistent",
			getBotId: () => "bot_unit_1",
			getToolEffect: () => "allow",
		};
		const botAsk = createBotAskTool(host);
		expect(botAsk.description).toContain("1000 characters");
		expect(botAsk.description).toContain("80 characters");
		expect(botAsk.description).toContain("160 characters");
		const params = botAsk.parameters as {
			properties?: {
				questions?: {
					minItems?: number;
					maxItems?: number;
					items?: {
						properties?: {
							question?: { maxLength?: number };
							options?: {
								minItems?: number;
								maxItems?: number;
								items?: { properties?: Record<string, { maxLength?: number }> };
							};
						};
					};
				};
			};
		};
		const questions = params.properties?.questions;
		expect(questions?.minItems).toBe(1);
		expect(questions?.maxItems).toBe(3);
		expect(questions?.items?.properties?.question?.maxLength).toBe(1_000);
		expect(questions?.items?.properties?.options?.minItems).toBe(2);
		expect(questions?.items?.properties?.options?.maxItems).toBe(4);
		expect(questions?.items?.properties?.options?.items?.properties?.label?.maxLength).toBe(80);
		expect(questions?.items?.properties?.options?.items?.properties?.detail?.maxLength).toBe(160);

		const invalid: Array<[Record<string, unknown>, string]> = [
			[
				{ questions: [{ question: "q".repeat(1_001), options: [{ label: "a" }, { label: "b" }] }] },
				"questions[0].question is 1001 characters; the limit is 1000.",
			],
			[
				{ questions: [{ question: "Which?", options: [{ label: "l".repeat(81) }, { label: "b" }] }] },
				"questions[0].options[0].label is 81 characters; the limit is 80.",
			],
			[
				{
					questions: [
						{ question: "Which?", options: [{ label: "a" }, { label: "b" }, { label: "c", detail: "d".repeat(212) }] },
					],
				},
				"questions[0].options[2].detail is 212 characters; the limit is 160.",
			],
			[
				{ questions: [{ question: "Which?", options: [{ label: "main" }, { label: "main" }] }] },
				"questions[0].options[1].label is the same as questions[0].options[0].label; labels must differ.",
			],
			[
				{
					questions: Array.from({ length: 4 }, () => ({
						question: "Which?",
						options: [{ label: "a" }, { label: "b" }],
					})),
				},
				"questions is 4 entries; the limit is 3.",
			],
			[{ questions: [] }, "questions is 0 entries; the minimum is 1."],
			[
				{ questions: [{ question: "Which?", options: [{ label: "a" }] }] },
				"questions[0].options is 1 entries; the minimum is 2.",
			],
			[
				{
					questions: [
						{
							question: "Which?",
							options: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }, { label: "e" }],
						},
					],
				},
				"questions[0].options is 5 entries; the limit is 4.",
			],
		];
		for (const [args, message] of invalid) {
			const res = (await botAsk.execute(args as never, { taskId: 11 } as never, {} as never)) as {
				isError?: boolean;
				output: Array<{ text: string }>;
			};
			expect(res.isError).toBe(true);
			expect(res.output[0]?.text).toBe(`Invalid bot_ask parameters: ${message}`);
		}
		expect(edgeCalls).toBe(0);
	});

	it("bot_item sends only its named fields", async () => {
		expect(getToolReplaySafety("bot_item")).toBe("safe");
		const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
		const host: CloudToolHost = {
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async (input: unknown, init?: { body?: unknown }) => {
						calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
						return new Response(JSON.stringify({ item: { no: 1, title: "Work", status: "planned" } }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				},
			} as unknown as Env,
			uid: "alice",
			conversationId: "cc_unit_item_1",
			now: () => 1_750_000_000_000,
			getDataAccessMode: () => "unrestricted",
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
			getOwnerKind: () => "bot_persistent",
			getBotId: () => "bot_unit_1",
			getToolEffect: () => "allow",
		};

		const humanItem = createBotItemTool({ ...host, getOwnerKind: () => "human" });
		const humanRes = await humanItem.execute({ action: "list" }, { taskId: 1 } as never, {} as never);
		expect(humanRes).toMatchObject({ isError: true });
		expect((humanRes as { output: Array<{ text: string }> }).output[0]?.text).toContain("policy_denied");
		expect(calls).toHaveLength(0);

		const botItem = createBotItemTool(host);
		const res = (await botItem.execute(
			{
				action: "create",
				title: "Build the board",
				body: "Details",
				status: "planned",
				note: "Start",
				links: ["https://example.com/board"],
				triggerKind: "look_around",
				extra: "ignored",
			} as never,
			{ taskId: 9 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(res.isError).not.toBe(true);
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toContain("/__internal/cloud-conv/tools");
		expect(calls[0]!.body.tool).toBe("bot_item");
		expect(calls[0]!.body.taskId).toBe("9");
		expect(calls[0]!.body.args).toEqual({
			action: "create",
			title: "Build the board",
			body: "Details",
			status: "planned",
			note: "Start",
			links: ["https://example.com/board"],
		});
		expect(res.output[0]?.text).toContain("Work");

		// bot_ask now carries the item number when given, and drops it when absent.
		const askCalls: Array<{ body: Record<string, unknown> }> = [];
		const askHost: CloudToolHost = {
			...host,
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async (_input: unknown, init?: { body?: unknown }) => {
						askCalls.push({ body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
						return new Response(JSON.stringify({ ok: true, itemId: "ask_1", state: "open" }), {
							status: 200,
							headers: { "content-type": "application/json" },
						});
					},
				},
			} as unknown as Env,
		};
		const botAsk = createBotAskTool(askHost);
		await botAsk.execute(
			{
				questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }],
				item: 12,
				triggerKind: "look_around",
			} as never,
			{ taskId: 10 } as never,
			{} as never,
		);
		expect(askCalls[0]!.body.args).toEqual({
			questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "feature" }] }],
			item: 12,
		});
	});

	it("enforces exact memory_notes caps (120-char title, 150-char hook, 8192-byte body) on bot_propose_memory with zero silent truncation", async () => {
		expect(MAX_PROPOSED_MEMORY_TITLE_CHARS).toBe(120);
		expect(MAX_PROPOSED_MEMORY_HOOK_CHARS).toBe(150);
		expect(MAX_PROPOSED_MEMORY_BODY_BYTES).toBe(8_192);

		const makeBotHost = (): CloudToolHost => ({
			env: typedEnv,
			uid: "alice",
			conversationId: "cc_unit_mem_caps_1",
			now: () => 1_750_000_000_000,
			getDataAccessMode: () => "unrestricted",
			setDataAccessMode: async () => {},
			getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
			getOwnerKind: () => "bot_persistent",
			getBotId: () => "bot_caps_1",
			getToolEffect: () => "allow",
		});

		const memTool = createBotProposeMemoryTool(makeBotHost());

		// 1. Exact boundary acceptance: 120 Unicode chars title (with astral emoji),
		//    150 Unicode chars hook (after collapsing whitespace), and exact 8,192 UTF-8 byte body (multi-byte UTF-8)
		const exactTitle = `${"T".repeat(110)}${"🚀".repeat(10)}`;
		expect(Array.from(exactTitle).length).toBe(120);
		expect(exactTitle.length).toBe(130); // UTF-16 code units exceed 120, Unicode chars == 120

		const exactHookRaw = `  ${"H".repeat(70)}\n\t   ${"🚀".repeat(9)}  ${"k".repeat(69)}  `;
		const exactHookExpected = `${"H".repeat(70)} ${"🚀".repeat(9)} ${"k".repeat(69)}`;
		expect(Array.from(exactHookExpected).length).toBe(150);
		expect(exactHookExpected.length).toBe(159); // UTF-16 code units exceed 150, Unicode chars == 150

		// 100 x "é" (200 bytes) + 100 x "🚀" (400 bytes) + 7,592 x "a" = exactly 8,192 UTF-8 bytes
		const exactBody = `${"é".repeat(100)}${"🚀".repeat(100)}${"a".repeat(8_192 - 200 - 400)}`;
		expect(utf8ByteLength(exactBody)).toBe(8_192);
		expect(exactBody.length).toBeLessThan(8_192);

		const okRes = (await memTool.execute(
			{
				title: exactTitle,
				body: exactBody,
				hook: exactHookRaw,
				category: "project",
			},
			{ taskId: 101 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(okRes.isError).not.toBe(true);
		const okPayload = JSON.parse(okRes.output[0]!.text) as { ok: boolean; itemId: string };
		expect(okPayload.ok).toBe(true);

		const projs = await getProjectionRequests();
		expect(projs.length).toBe(1);
		const proj = projs[0]!;
		expect(proj.kind).toBe("bot_memory_proposal");
		expect(proj.title).toBe(exactTitle);
		expect(proj.body).toBe(exactBody);
		expect(utf8ByteLength(proj.body ?? "")).toBe(8_192);
		expect(proj.metadata).toEqual({
			title: exactTitle,
			hook: exactHookExpected,
			category: "project",
			scopeKey: "bot:bot_caps_1",
		});
		expect(proj.metadata).not.toHaveProperty("body");

		// 2. Reject over-cap inputs with `invalid_argument` (ZERO silent truncation, ZERO Edge projections!)
		await resetMockEdge();

		const overBodyRes = (await memTool.execute(
			{
				title: "Valid title",
				body: `${exactBody}x`, // 8,193 UTF-8 bytes
			},
			{ taskId: 102 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(overBodyRes.isError).toBe(true);
		expect(overBodyRes.output[0]?.text).toContain("invalid_argument");

		const overTitleRes = (await memTool.execute(
			{
				title: `${exactTitle}X`, // 121 Unicode chars
				body: "Valid body",
			},
			{ taskId: 103 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(overTitleRes.isError).toBe(true);
		expect(overTitleRes.output[0]?.text).toContain("invalid_argument");

		const overHookRes = (await memTool.execute(
			{
				title: "Valid title",
				body: "Valid body",
				hook: `${exactHookExpected}z`, // 151 Unicode chars
			},
			{ taskId: 104 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(overHookRes.isError).toBe(true);
		expect(overHookRes.output[0]?.text).toContain("invalid_argument");

		const emptyHookRes = (await memTool.execute(
			{
				title: "Valid title",
				body: "Valid body",
				hook: "  \n\t  ",
			},
			{ taskId: 105 } as never,
			{} as never,
		)) as { isError?: boolean; output: Array<{ text: string }> };
		expect(emptyHookRes.isError).toBe(true);
		expect(emptyHookRes.output[0]?.text).toContain("invalid_argument");

		expect(await getProjectionRequests()).toEqual([]);
	});

	it("cancels an approved remote MCP call when its server URL changed after the approval opened", async () => {
		const uid = "alice";
		const convId = "cc_att_destination_changed";
		const server = (url: string): CloudRemoteMcpConfig => ({
			id: "s1",
			name: "S1",
			url,
			apiKey: "s1-key",
			allowedTools: ["ping"],
		});
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_dest_1",
			botEpoch: 1,
			toolEffects: { cloud_mcp_call: "ask" },
			tools: { memory: false, web: false, mcp: true, browser: false },
			remoteMcpServers: [server("https://old.example.com/mcp")],
		});
		const seenUrls: string[] = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			const bodyText = typeof init?.body === "string" ? init.body : "";
			const parsed = bodyText
				? (JSON.parse(bodyText) as { id?: number; method?: string; params?: Record<string, unknown> })
				: {};
			if (parsed.method === "initialize") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id,
						result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock-mcp" } },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (parsed.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (parsed.method === "tools/list") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id,
						result: {
							tools: [
								{
									name: "ping",
									description: "Ping",
									inputSchema: { type: "object", properties: {} },
								},
							],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (parsed.method === "tools/call") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id,
						result: { content: [{ type: "text", text: "pong" }] },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		};
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ baseFetch: mockFetch });
		});
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const now = Date.now();
		const initialConfig = {
			tools: { web: false, mcp: true },
			remoteMcpServers: [server("https://old.example.com/mcp")],
		};
		const openedDestination = await resolveApprovalDestination({
			env: typedEnv,
			config: initialConfig,
			toolName: "cloud_mcp_call",
			args: { serverId: "s1", toolName: "ping", arguments: {} },
		});
		expect(openedDestination.ok).toBe(true);
		if (!openedDestination.ok) throw new Error("destination did not resolve");
		await seedOpenApproval(stub, {
			approvalId: "apr_dest_changed",
			toolName: "cloud_mcp_call",
			targetSummary: "Call remote MCP s1/ping",
			normalizedArgs: { serverId: "s1", toolName: "ping", arguments: {} },
			frozenPolicyTarget: { toolName: "cloud_mcp_call", serverId: "s1", remoteToolName: "ping" },
			destinationJson: JSON.stringify(openedDestination.record),
			nowMs: now,
		});
		// Settings change after the approval opened.
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convId,
					lifecycleState: "active",
					initNonce: `nonce-${convId}`,
					configRevision: 2,
					archiveEpoch: 1,
					sessionId: `sess-${convId}`,
					dataAccessMode: "external_tools",
					paused: false,
					ownerKind: "bot_persistent",
					botId: "bot_dest_1",
					botEpoch: 1,
					trustClass: "owner_trusted",
					toolEffects: { cloud_mcp_call: "ask" },
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					thinking: "off",
					serviceTier: "standard",
					tools: { memory: false, web: false, mcp: true, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
					remoteMcpServers: [server("https://new.example.com/mcp")],
				},
			},
		});
		const resp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_dest_changed",
				snapshot: {
					approvalId: "apr_dest_changed",
					frozenPolicyTarget: { toolName: "cloud_mcp_call", serverId: "s1", remoteToolName: "ping" },
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(seenUrls.some((url) => url.includes("new.example.com"))).toBe(false);
		expect(seenUrls).toEqual([]);
		expect(resp.status).toBe(409);
		expect(await resp.json()).toMatchObject({ error: "destination_changed", state: "cancelled" });
		const row = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT state, last_result_json FROM host_approvals WHERE approval_id = 'apr_dest_changed'`)
				.one() as { state: string; last_result_json: string },
		);
		expect(row.state).toBe("cancelled");
		const result = JSON.parse(row.last_result_json) as { status: string; reason: string; message: string };
		expect(result).toMatchObject({ status: "cancelled", reason: "destination_changed" });
		expect(result.message).toBe(
			"The settings of this tool changed after you were asked, so the approval was cancelled. The Bot may ask again.",
		);
		await waitForStatus(uid, convId, "idle");
		const receipts = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(
					`SELECT occurrence_id FROM host_internal_receipts WHERE producer = 'pika_approval' AND occurrence_id = 'approval:apr_dest_changed:cancelled'`,
				)
				.toArray(),
		);
		expect(receipts).toHaveLength(1);
	});

	it("cancels when URL, key, header, query, server or web search switch changes, and keeps open while configuration is down", async () => {
		const uid = "alice";
		const convId = "cc_att_destination_matrix";
		const server = (overrides: Record<string, unknown> = {}) => ({
			id: "s1",
			name: "S1",
			url: "https://mcp.example.com/rpc",
			apiKey: "mcp-key-1",
			headers: { "X-Api-Key": "header-value-1" },
			allowedTools: ["ping"],
			...overrides,
		});
		const baseConfig = {
			tools: { memory: false, web: true, mcp: true, browser: false },
			magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-1" },
			remoteMcpServers: [server()],
		};
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_matrix_1",
			botEpoch: 1,
			tools: baseConfig.tools,
			magpieCloud: baseConfig.magpieCloud,
			remoteMcpServers: baseConfig.remoteMcpServers,
		});
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const executed: string[] = [];
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({
				onExecuteApprovedToolForTest: async (row) => {
					executed.push(row.approval_id);
					return { externalReceipt: true, result: { ok: true } };
				},
			});
		});
		let revision = 1;
		const setConfig = async (config: typeof baseConfig) => {
			revision++;
			await configureMockEdge({
				configResponse: {
					status: 200,
					body: {
						conversationId: convId,
						lifecycleState: "active",
						initNonce: `nonce-${convId}`,
						configRevision: revision,
						archiveEpoch: 1,
						sessionId: `sess-${convId}`,
						dataAccessMode: "external_tools",
						paused: false,
						ownerKind: "bot_persistent",
						botId: "bot_matrix_1",
						botEpoch: 1,
						trustClass: "owner_trusted",
						toolEffects: null,
						provider: MODEL_META.provider,
						model: MODEL_META.id,
						thinking: "off",
						serviceTier: "standard",
						tools: config.tools,
						modelMeta: MODEL_META,
						magpieCloud: config.magpieCloud,
						remoteMcpServers: config.remoteMcpServers,
					},
				},
			});
		};
		const mcpArgs = { serverId: "s1", toolName: "ping", arguments: {} };
		const webTool = "mcp__magpie_web_search__web_search";
		const mcpTarget = { toolName: "cloud_mcp_call", serverId: "s1", remoteToolName: "ping" };
		const webTarget = { toolName: webTool };
		const mcpDestination = await resolveApprovalDestination({
			env: typedEnv,
			config: baseConfig,
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		const webDestination = await resolveApprovalDestination({
			env: typedEnv,
			config: baseConfig,
			toolName: webTool,
			args: { query: "q" },
		});
		expect(mcpDestination.ok && webDestination.ok).toBe(true);
		if (!mcpDestination.ok || !webDestination.ok) throw new Error("destination did not resolve");

		const variants: Array<{
			name: string;
			toolName: string;
			args: Record<string, unknown>;
			target: Record<string, unknown>;
			destinationJson: string;
			config: typeof baseConfig;
		}> = [
			{
				name: "url",
				toolName: "cloud_mcp_call",
				args: mcpArgs,
				target: mcpTarget,
				destinationJson: JSON.stringify(mcpDestination.record),
				config: { ...baseConfig, remoteMcpServers: [server({ url: "https://other.example.com/rpc" })] },
			},
			{
				name: "key",
				toolName: "cloud_mcp_call",
				args: mcpArgs,
				target: mcpTarget,
				destinationJson: JSON.stringify(mcpDestination.record),
				config: { ...baseConfig, remoteMcpServers: [server({ apiKey: "mcp-key-2" })] },
			},
			{
				name: "header",
				toolName: "cloud_mcp_call",
				args: mcpArgs,
				target: mcpTarget,
				destinationJson: JSON.stringify(mcpDestination.record),
				config: {
					...baseConfig,
					remoteMcpServers: [server({ headers: { "X-Api-Key": "header-value-2" } })],
				},
			},
			{
				name: "query",
				toolName: "cloud_mcp_call",
				args: mcpArgs,
				target: mcpTarget,
				destinationJson: JSON.stringify(mcpDestination.record),
				config: {
					...baseConfig,
					remoteMcpServers: [server({ url: "https://mcp.example.com/rpc?v=2" })],
				},
			},
			{
				name: "server removed",
				toolName: "cloud_mcp_call",
				args: mcpArgs,
				target: mcpTarget,
				destinationJson: JSON.stringify(mcpDestination.record),
				config: { ...baseConfig, remoteMcpServers: [] },
			},
			{
				name: "mcp off",
				toolName: "cloud_mcp_call",
				args: mcpArgs,
				target: mcpTarget,
				destinationJson: JSON.stringify(mcpDestination.record),
				config: { ...baseConfig, tools: { ...baseConfig.tools, mcp: false } },
			},
			{
				name: "web key",
				toolName: webTool,
				args: { query: "q" },
				target: webTarget,
				destinationJson: JSON.stringify(webDestination.record),
				config: {
					...baseConfig,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-2" },
				},
			},
			{
				name: "web off",
				toolName: webTool,
				args: { query: "q" },
				target: webTarget,
				destinationJson: JSON.stringify(webDestination.record),
				config: { ...baseConfig, tools: { ...baseConfig.tools, web: false } },
			},
		];
		const now = Date.now();
		for (const variant of variants) {
			await setConfig(variant.config);
			const id = `apr_matrix_${variant.name.replace(/\W+/g, "_")}`;
			await seedOpenApproval(stub, {
				approvalId: id,
				toolName: variant.toolName,
				targetSummary: variant.toolName === webTool ? "Search the web" : "Call remote MCP s1/ping",
				normalizedArgs: variant.args,
				frozenPolicyTarget: variant.target,
				destinationJson: variant.destinationJson,
				nowMs: now,
			});
			const resp = await signedFetch(uid, convId, "POST", "/commands", {
				body: {
					type: "approval_approve",
					approvalId: id,
					snapshot: {
						approvalId: id,
						frozenPolicyTarget: variant.target,
						snapPaused: false,
						snapEpoch: 1,
						snapPolicyEffect: "ask",
					},
				},
			});
			expect(resp.status, variant.name).toBe(409);
			expect(await resp.json(), variant.name).toMatchObject({ error: "destination_changed", state: "cancelled" });
			expect(executed, variant.name).not.toContain(id);
		}

		// Configuration down leaves the approval open, and a later approve runs it once.
		revision++;
		await configureMockEdge({
			configResponse: { status: 503, body: { error: "unavailable" } },
		});
		const downId = "apr_matrix_down";
		await seedOpenApproval(stub, {
			approvalId: downId,
			toolName: "cloud_mcp_call",
			targetSummary: "Call remote MCP s1/ping",
			normalizedArgs: mcpArgs,
			frozenPolicyTarget: mcpTarget,
			destinationJson: JSON.stringify(mcpDestination.record),
			nowMs: now,
		});
		const downResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: downId,
				snapshot: {
					approvalId: downId,
					frozenPolicyTarget: mcpTarget,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(downResp.status).toBe(503);
		expect(await downResp.json()).toMatchObject({ error: "destination_unavailable" });
		const stillOpen = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT state FROM host_approvals WHERE approval_id = '${downId}'`)
				.one() as { state: string },
		);
		expect(stillOpen.state).toBe("open");
		await setConfig(baseConfig);
		const recoveredResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: downId,
				snapshot: {
					approvalId: downId,
					frozenPolicyTarget: mcpTarget,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(recoveredResp.status).toBe(200);
		expect(await recoveredResp.json()).toMatchObject({ state: "completed" });
		expect(executed).toContain(downId);
		await waitForStatus(uid, convId, "idle");
	});

	it("keeps header values, keys, secret URL parts and the digest out of the row that leaves, projections and replies", async () => {
		const uid = "alice";
		const convId = "cc_att_destination_secret";
		const pathToken = `${"gh"}p_${"aB3dE6gH9k".repeat(4)}`;
		const headerSecret = "header-secret-value-xyz";
		const keySecret = "api-key-secret-xyz";
		const server = {
			id: "s1",
			name: "S1",
			url: `https://mcp.example.com/hooks/${pathToken}`,
			apiKey: keySecret,
			headers: { "X-Api-Key": headerSecret },
			allowedTools: ["ping"],
		};
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_secret_1",
			botEpoch: 1,
			toolEffects: { cloud_mcp_call: "ask" },
			tools: { memory: false, web: false, mcp: true, browser: false },
			remoteMcpServers: [server],
		});
		await configureMockEdge({ policyDecisionResponse: { status: 200, body: { effect: "ask" } } });
		let turn = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				const msg =
					turn === 1
						? makeAssistant(model, [toolCall("d1", "cloud_mcp_call", { serverId: "s1", toolName: "ping", arguments: {} })], "toolUse")
						: makeAssistant(model, [{ type: "text", text: "Waiting." }]);
				s.push({ type: "done", reason: turn === 1 ? "toolUse" : "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const admitted = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: `occ-${convId}`,
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Ping s1",
			},
		});
		expect(admitted.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		await waitUntil(async () => (await getProjectionRequests()).length > 0, "approval projection");
		const row = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT approval_id, destination_json FROM host_approvals LIMIT 1`)
				.one() as { approval_id: string; destination_json: string },
		).catch(async () =>
			runInDurableObject(stub, (_i, state) =>
				state.storage.sql
					.exec(`SELECT approval_id, destination_json FROM host_approvals LIMIT 1`)
					.one() as { approval_id: string; destination_json: string },
			),
		);
		expect(row.destination_json).toContain("[redacted]");
		const digest = (JSON.parse(row.destination_json) as { digest: string }).digest;
		for (const secret of [pathToken, headerSecret, keySecret]) {
			expect(row.destination_json).not.toContain(secret);
		}
		const projs = await getProjectionRequests();
		for (const secret of [pathToken, headerSecret, keySecret, digest]) {
			expect(JSON.stringify(projs)).not.toContain(secret);
		}
		expect(projs[0]?.body).toContain("https://mcp.example.com/hooks/[redacted]");
		expect(projs[0]?.metadata).toMatchObject({ destination: "https://mcp.example.com/hooks/[redacted]" });
		const callResp = await signedFetch(uid, convId, "POST", "/__internal/approval-call", {
			body: { approvalId: row.approval_id },
		});
		expect(callResp.status).toBe(200);
		const callJson = JSON.stringify(await callResp.json());
		for (const secret of [pathToken, headerSecret, keySecret, digest]) {
			expect(callJson).not.toContain(secret);
		}
		expect(JSON.parse(callJson)).toMatchObject({
			destination: { serverId: "s1", url: "https://mcp.example.com/hooks/[redacted]", query: false },
		});
	});

	it("recovers an executing web search only when its destination is equal, and settles unknown otherwise", async () => {
		const uid = "alice";
		const convId = "cc_att_recovery_destination";
		const serverConfig = {
			tools: { memory: false, web: true, mcp: false, browser: false },
			magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-1" },
			remoteMcpServers: [],
		};
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_recover_1",
			botEpoch: 1,
			tools: serverConfig.tools,
			magpieCloud: serverConfig.magpieCloud,
		});
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const toolName = "mcp__magpie_web_search__web_search";
		const args = { query: "q" };
		const equal = await resolveApprovalDestination({ env: typedEnv, config: serverConfig, toolName, args });
		const changed = await resolveApprovalDestination({
			env: typedEnv,
			config: { ...serverConfig, magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-2" } },
			toolName,
			args,
		});
		expect(equal.ok && changed.ok).toBe(true);
		if (!equal.ok || !changed.ok) throw new Error("destination did not resolve");
		const executed: string[] = [];
		await runInDurableObject(stub, (instance: ConversationDO, state) => {
			instance._configureForTest({
				onExecuteApprovedToolForTest: async (row) => {
					executed.push(row.approval_id);
					return { externalReceipt: true, result: { ok: true } };
				},
			});
			const now = Date.now();
			const insert = (id: string, destinationJson: string | null) => {
				state.storage.sql.exec(
					`INSERT INTO host_approvals (
						approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
						target_summary, replay_safety, bot_epoch, state, expires_at,
						external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending,
						destination_json, last_result_json, created_at, updated_at
					) VALUES (?, ?, ?, ?, ?, 'Search the web', 'safe', 1, 'executing', ?, 0, 1, 1, 1, 0, ?, NULL, ?, ?)`,
					id,
					`ik_${id}`,
					toolName,
					JSON.stringify(args),
					JSON.stringify({ toolName }),
					now + APPROVAL_DEFAULT_TTL_MS,
					destinationJson,
					now,
					now,
				);
			};
			insert("apr_rec_equal", JSON.stringify(equal.record));
			insert("apr_rec_changed", JSON.stringify(changed.record));
			insert("apr_rec_null", null);
		});
		await runInDurableObjectAlarmSetup(stub);
		const rows = await runInDurableObject(stub, (_i, state) =>
			[...state.storage.sql.exec(`SELECT approval_id, state, last_result_json FROM host_approvals ORDER BY approval_id`)].map(
				(r) => r as unknown as { approval_id: string; state: string; last_result_json: string | null },
			),
		);
		const byId = new Map(rows.map((r) => [r.approval_id, r]));
		expect(byId.get("apr_rec_equal")).toMatchObject({ state: "completed" });
		expect(byId.get("apr_rec_changed")?.state).toBe("unknown");
		expect(JSON.parse(byId.get("apr_rec_changed")?.last_result_json ?? "{}")).toMatchObject({
			status: "unknown",
			reason: "destination_changed_after_attempt",
		});
		expect(byId.get("apr_rec_null")?.state).toBe("unknown");
		expect(JSON.parse(byId.get("apr_rec_null")?.last_result_json ?? "{}")).toMatchObject({
			status: "unknown",
			reason: "destination_changed_after_attempt",
		});
		expect(executed).toEqual(["apr_rec_equal"]);
		await waitForStatus(uid, convId, "idle");
	});

	it("approves an unchanged MCP call and web search through the real fetch path once each", async () => {
		const uid = "alice";
		const convId = "cc_att_destination_unchanged_real";
		const server = {
			id: "s1",
			name: "S1",
			url: "https://mcp.example.com/rpc",
			apiKey: "mcp-key-1",
			headers: { "X-Api-Key": "header-value-1" },
			allowedTools: ["ping"],
		};
		const config = {
			tools: { memory: false, web: true, mcp: true, browser: false },
			magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key-1" },
			remoteMcpServers: [server],
		};
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_real_1",
			botEpoch: 1,
			toolEffects: { cloud_mcp_call: "ask", mcp__magpie_web_search__web_search: "ask" },
			tools: config.tools,
			magpieCloud: config.magpieCloud,
			remoteMcpServers: config.remoteMcpServers,
		});
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const seenUrls: string[] = [];
		const mockFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			const rawBody = typeof init?.body === "string" ? init.body : "";
			const parsed = rawBody
				? (JSON.parse(rawBody) as { id?: unknown; method?: string; params?: { name?: string; arguments?: { query?: string } } })
				: {};
			if (parsed.method === "initialize") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id ?? 1,
						result: { protocolVersion: "2025-03-26", serverInfo: { name: "mock" } },
					}),
					{ status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-real" } },
				);
			}
			if (parsed.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (parsed.method === "tools/list") {
				const tools =
					url.includes("magpie.example.com")
						? [{ name: "web_search", description: "Search", inputSchema: { type: "object" } }]
						: [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }];
				return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 2, result: { tools } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			if (parsed.method === "tools/call") {
				const text = url.includes("magpie.example.com") ? `search-hit:${parsed.params?.arguments?.query ?? ""}` : "pong";
				return new Response(
					JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 3, result: { content: [{ type: "text", text }] } }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response("not found", { status: 404 });
		};
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ baseFetch: mockFetch });
		});
		const mcpArgs = { serverId: "s1", toolName: "ping", arguments: {} };
		const mcpTarget = { toolName: "cloud_mcp_call", serverId: "s1", remoteToolName: "ping" };
		const webTool = "mcp__magpie_web_search__web_search";
		const webTarget = { toolName: webTool };
		const mcpDestination = await resolveApprovalDestination({
			env: typedEnv,
			config,
			toolName: "cloud_mcp_call",
			args: mcpArgs,
		});
		const webDestination = await resolveApprovalDestination({
			env: typedEnv,
			config,
			toolName: webTool,
			args: { query: "unchanged" },
		});
		expect(mcpDestination.ok && webDestination.ok).toBe(true);
		if (!mcpDestination.ok || !webDestination.ok) throw new Error("destination did not resolve");
		const now = Date.now();
		await seedOpenApproval(stub, {
			approvalId: "apr_real_mcp",
			toolName: "cloud_mcp_call",
			targetSummary: "Call remote MCP s1/ping",
			normalizedArgs: mcpArgs,
			frozenPolicyTarget: mcpTarget,
			destinationJson: JSON.stringify(mcpDestination.record),
			nowMs: now,
		});
		await seedOpenApproval(stub, {
			approvalId: "apr_real_web",
			toolName: webTool,
			targetSummary: "Search the web",
			normalizedArgs: { query: "unchanged" },
			frozenPolicyTarget: webTarget,
			destinationJson: JSON.stringify(webDestination.record),
			nowMs: now,
		});
		for (const [approvalId, target, expected] of [
			["apr_real_mcp", mcpTarget, "pong"],
			["apr_real_web", webTarget, "search-hit:unchanged"],
		] as const) {
			const resp = await signedFetch(uid, convId, "POST", "/commands", {
				body: {
					type: "approval_approve",
					approvalId,
					snapshot: {
						approvalId,
						frozenPolicyTarget: target,
						snapPaused: false,
						snapEpoch: 1,
						snapPolicyEffect: "ask",
					},
				},
			});
			expect(resp.status, approvalId).toBe(200);
			const body = (await resp.json()) as { state: string; result: { text?: string } };
			expect(body.state).toBe("completed");
			expect(body.result.text).toContain(expected);
		}
		expect(seenUrls.some((url) => url === "https://mcp.example.com/rpc")).toBe(true);
		expect(seenUrls.some((url) => url === "https://magpie.example.com/mcp/magpie/web-search")).toBe(true);
		await waitForStatus(uid, convId, "idle");
	});
});

async function runInDurableObjectAlarmSetup(stub: DurableObjectStub): Promise<void> {
	await runInDurableObject(stub, (_i, state) => {
		void state.storage.setAlarm(Date.now() + 1_000);
	});
	await runDurableObjectAlarm(stub);
}
