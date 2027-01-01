import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { JsonObject } from "@earendil-works/pi-durable";
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	admitInternalAtomically,
	checkBotFirstTurnPromptBudget,
	normalizeInternalAdmitBody,
	PikaAdmissionDoc,
	PikaInternalReceiptDoc,
} from "../src/admission.ts";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import {
	canonicalJsonEqual,
	computeApprovalIntentKey,
	getToolReplaySafety,
} from "../src/approvals.ts";
import { deriveDoName, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import { createCloudAgentTools, formatNodeListBounded } from "../src/cloud-agents.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { measureToolResultJsonBytes } from "../src/mcp.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { type CloudToolHost, parseBotMemoryScopeKey } from "../src/tools.ts";
import {
	APPROVAL_DEFAULT_TTL_MS,
	BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
	BOT_PROMPT_BUDGET_TOKENS,
	type CloudDataAccessMode,
	type CloudModelDescriptor,
	type CloudOwnerKind,
	type Env,
	MAX_QUEUED_ITEM_BYTES,
	NODE_LIST_MAX_OUTPUT_BYTES,
	type PolicyEffect,
	SOUL_MD_MAX_BYTES,
	type TrustClass,
	WAIT_MAX_TTL_MS,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;
const DOCS_SECRET = "test-docs-secret-phase-a";

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-v011",
	name: "GPT v0.11",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text", "image"],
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

async function getMockEdgeRequests(): Promise<
	Array<{ method: string; url: string; headers: Record<string, string>; body: string }>
> {
	const r = await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests");
	const j = (await r.json()) as {
		requests: Array<{ method: string; url: string; headers: Record<string, string>; body: string }>;
	};
	return j.requests;
}

async function waitUntilFlag(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error("Timed out waiting for test stream flag");
		}
		await new Promise((r) => setTimeout(r, 10));
	}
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

async function initConv(
	uid: string,
	convId: string,
	opts?: {
		nonce?: string;
		ownerKind?: CloudOwnerKind;
		botId?: string | null;
		trustClass?: TrustClass;
		projectId?: string | null;
		botEpoch?: number;
		soulMd?: string | null;
		toolEffects?: Record<string, PolicyEffect> | null;
		allowedMemoryScopes?: string[] | null;
		tools?: { memory?: boolean; web?: boolean; mcp?: boolean; browser?: boolean; nodes?: boolean; waits?: boolean };
		dataAccessMode?: CloudDataAccessMode;
		paused?: boolean;
		snapshotRev?: number;
		docsService?: Fetcher;
		modelMeta?: CloudModelDescriptor;
	},
): Promise<DurableObjectStub> {
	const nonce = opts?.nonce ?? `nonce-${convId}`;
	const ownerKind = opts?.ownerKind ?? "human";
	const botId = opts?.botId ?? (ownerKind === "human" ? null : "bot_alpha");
	const trustClass = opts?.trustClass ?? "owner_trusted";
	const projectId = opts?.projectId ?? null;
	const botEpoch = opts?.botEpoch ?? 1;
	const modelMeta = opts?.modelMeta ?? MODEL_META;
	const tools = {
		memory: true,
		web: false,
		mcp: false,
		browser: false,
		...(opts?.tools ?? {}),
	};
	const dataAccessMode = opts?.dataAccessMode ?? (tools.web || tools.mcp ? "external_tools" : "unrestricted");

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
				paused: opts?.paused ?? false,
				ownerKind,
				botId,
				botEpoch,
				trustClass,
				projectId,
				soulMd: opts?.soulMd ?? null,
				toolEffects: opts?.toolEffects ?? null,
				provider: modelMeta.provider,
				model: modelMeta.id,
				snapshotRev: opts?.snapshotRev ?? 7,
				thinking: "off",
				serviceTier: "standard",
				tools,
				modelMeta,
				magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
			},
		},
	});

	const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
	if (opts?.docsService) {
		await runInDurableObject(stub, (instance: ConversationDO) => {
			const target = instance as unknown as { env: Env };
			target.env = { ...target.env, PIKA_DOCS: opts.docsService, PIKA_DOCS_SECRET: DOCS_SECRET };
		});
	}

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
			projectId,
			botEpoch,
			soulMd: opts?.soulMd ?? undefined,
			toolEffects: opts?.toolEffects ?? undefined,
			allowedMemoryScopes: opts?.allowedMemoryScopes ?? undefined,
			tools,
			dataAccessMode,
			modelMeta,
		},
	});
	expect(resp.status).toBe(200);
	return stub;
}

describe("RFC-016 Phase A & RFC-015 §5: ApprovalToolPark, InternalAdmissionInbox, BotPauseFence, Release, Latch, Cloud Agents", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	// =========================================================================
	// 1. ApprovalToolPark.tla Invariants
	// =========================================================================

	it("ApprovalToolPark: canonical 8-field intentKey, non-parked 'ask' turn completion, single-use approve, receipt-gated completed, duplicate rejection, and monotone projection", async () => {
		// Verify canonical 8-field intentKey determinism & key-order invariance
		const baseKey = await computeApprovalIntentKey({
			uid: "alice",
			botId: "bot_1",
			conversationId: "cc_apr_key_1",
			runEpoch: 10,
			taskId: 42,
			actualToolName: "agent_spawn",
			normalizedArgs: { b: 2, a: 1 },
			frozenPolicyTarget: { nodeId: "node_1", toolName: "agent_spawn" },
		});
		const reorderedKey = await computeApprovalIntentKey({
			uid: "alice",
			botId: "bot_1",
			conversationId: "cc_apr_key_1",
			runEpoch: 10,
			taskId: 42,
			actualToolName: "agent_spawn",
			normalizedArgs: { a: 1, b: 2 },
			frozenPolicyTarget: { toolName: "agent_spawn", nodeId: "node_1" },
		});
		expect(baseKey.intentKey).toBe(reorderedKey.intentKey);
		expect(canonicalJsonEqual({ a: 1, b: { y: 2, x: 3 } }, { b: { x: 3, y: 2 }, a: 1 })).toBe(true);
		// Sensitivity to each field
		const diffTask = await computeApprovalIntentKey({
			uid: "alice",
			botId: "bot_1",
			conversationId: "cc_apr_key_1",
			runEpoch: 10,
			taskId: 43,
			actualToolName: "agent_spawn",
			normalizedArgs: { a: 1, b: 2 },
			frozenPolicyTarget: { toolName: "agent_spawn", nodeId: "node_1" },
		});
		expect(diffTask.intentKey).not.toBe(baseKey.intentKey);
		expect(getToolReplaySafety("cloud_mcp_call")).toBe("unsafe");
		expect(getToolReplaySafety("agent_spawn")).toBe("safe");
		expect(getToolReplaySafety("unknown_custom_tool")).toBe("unsafe");

		// E2E non-parked "ask" flow -> turn finishes cleanly without parking!
		const uid = "alice";
		const convId = "cc_apr_nonpark_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_1",
			botEpoch: 1,
			toolEffects: { agent_spawn: "ask" },
			snapshotRev: 9,
		});

		const nowMs = Date.now();
		let execCalls = 0;
		let modelCalls = 0;
		setTestProviderStreamFactory((model) => {
			modelCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted rejected approval" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => nowMs,
				onExecuteApprovedToolForTest: async () => {
					execCalls++;
					return { externalReceipt: true, result: { spawnedAgentId: "ag_99" } };
				},
			});
		});

		let llmTurn = 0;
		let seenToolOutput = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				llmTurn++;
				if (llmTurn === 1) {
					const msg = makeAssistant(
						model,
						[toolCall("c1", "agent_spawn", { nodeId: "node_1", prompt: "run tests" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (llmTurn === 2) {
					const tr = ctx.messages.find((m) => m.role === "toolResult");
					if (tr?.role === "toolResult" && tr.content[0]?.type === "text") {
						seenToolOutput = tr.content[0].text;
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Waiting for owner approval." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Approval result received." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const admitRes = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-apr-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Spawn an agent on node_1",
			},
		});
		expect(admitRes.status).toBe(200);

		// Turn MUST finish cleanly to "idle" (NOT parked!)
		const st = await waitForStatus(uid, convId, "idle");
		expect(st.pendingApprovalsCount).toBe(1);
		expect(execCalls).toBe(0);

		const parsedToolOut = JSON.parse(seenToolOutput) as { status: string; approvalId: string; expiresAt: number };
		expect(parsedToolOut.status).toBe("waiting_for_owner");
		expect(parsedToolOut.approvalId).toMatch(/^apr_/);
		expect(parsedToolOut.expiresAt).toBe(nowMs + APPROVAL_DEFAULT_TTL_MS);

		// Inspect SQLite row directly & verify frozen policy target
		const aprRow = await runInDurableObject(stub, (_i, state) => {
			return state.storage.sql
				.exec(`SELECT * FROM host_approvals WHERE approval_id = ?`, parsedToolOut.approvalId)
				.one() as Record<string, unknown>;
		});
		expect(aprRow.state).toBe("open");
		expect(aprRow.replay_safety).toBe("safe");
		expect(aprRow.bot_epoch).toBe(1);
		expect(aprRow.proj_rev).toBe(1);
		const frozenTarget = JSON.parse(String(aprRow.frozen_policy_target_json)) as Record<string, unknown>;

		// Owner Approve with exact immutable (approvalId, frozenPolicyTarget) snapshot -> executes ONCE!
		const approveResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: parsedToolOut.approvalId,
				snapshot: {
					approvalId: parsedToolOut.approvalId,
					frozenPolicyTarget: frozenTarget,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(approveResp.status).toBe(200);
		expect(await approveResp.json()).toMatchObject({
			ok: true,
			approvalId: parsedToolOut.approvalId,
			state: "completed",
			externalReceipt: true,
			projRev: 2,
		});
		expect(execCalls).toBe(1);

		// Duplicate Approve MUST NOT re-execute (`AtMostOneExecution`)!
		const dupApprove = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: parsedToolOut.approvalId,
				snapshot: {
					approvalId: parsedToolOut.approvalId,
					frozenPolicyTarget: frozenTarget,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(dupApprove.status).toBe(409);
		expect(await dupApprove.json()).toMatchObject({ error: "approval_not_open", state: "completed" });
		expect(execCalls).toBe(1);

		// Wait for approval_result admission turn to complete
		await waitForStatus(uid, convId, "idle");
		expect(llmTurn).toBe(3);

		// Verify monotone projection syncs (projRev 1 -> open, projRev 2 -> completed)
		const reqs = await getMockEdgeRequests();
		const projReqs = reqs
			.filter((r) => r.url.includes("/__internal/cloud-conv/approval-projection"))
			.map((r) => JSON.parse(r.body) as { state: string; projRev: number });
		expect(projReqs.some((p) => p.state === "open" && p.projRev === 1)).toBe(true);
		expect(projReqs.some((p) => p.state === "completed" && p.projRev === 2)).toBe(true);
	});

	it("ApprovalToolPark: rejects mismatched target, paused, policy=deny, expired, stale epoch (M1 & F2), and owner deny with ZERO executions", async () => {
		const uid = "alice";
		const convId = "cc_apr_guards_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_1",
			botEpoch: 1,
			toolEffects: { agent_spawn: "ask" },
		});

		const nowMs = Date.now();
		let execCalls = 0;
		let modelCalls = 0;
		setTestProviderStreamFactory((model) => {
			modelCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted rejected approval" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => nowMs,
				onExecuteApprovedToolForTest: async () => {
					execCalls++;
					return { externalReceipt: true, result: { ok: true } };
				},
			});
		});

		const seedOpenApproval = async (id: string, botEpoch = 1, expiresAt = nowMs + APPROVAL_DEFAULT_TTL_MS) => {
			const target = { toolName: "agent_spawn", nodeId: "node_1" };
			await runInDurableObject(stub, (_i, state) => {
				state.storage.sql.exec(
					`INSERT INTO host_approvals (
						approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
						target_summary, replay_safety, bot_epoch, state, expires_at,
						external_receipt, exec_recovery, proj_rev, proj_dirty, last_result_json, created_at, updated_at
					) VALUES (?, ?, 'agent_spawn', '{}', ?, 'Spawn', 'safe', ?, 'open', ?, 0, 0, 1, 0, NULL, ?, ?)`,
					id,
					`intent_${id}`,
					JSON.stringify(target),
					botEpoch,
					expiresAt,
					nowMs,
					nowMs,
				);
			});
			return target;
		};

		// 1. Mismatched frozenPolicyTarget -> cancelled
		await seedOpenApproval("apr_bad_target");
		const rTarget = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_bad_target",
				snapshot: {
					approvalId: "apr_bad_target",
					frozenPolicyTarget: { toolName: "agent_spawn", nodeId: "node_EVIL" },
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(rTarget.status).toBe(409);
		expect(await rTarget.json()).toMatchObject({ error: "frozen_policy_target_mismatch", state: "cancelled" });

		// 2. snapPaused = true -> cancelled
		const tPaused = await seedOpenApproval("apr_paused");
		const rPaused = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_paused",
				snapshot: {
					approvalId: "apr_paused",
					frozenPolicyTarget: tPaused,
					snapPaused: true,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(rPaused.status).toBe(409);
		expect(await rPaused.json()).toMatchObject({ error: "bot_paused", state: "cancelled" });

		// 3. snapPolicyEffect = deny -> denied
		const tDeny = await seedOpenApproval("apr_pol_deny");
		const rPolDeny = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_pol_deny",
				snapshot: {
					approvalId: "apr_pol_deny",
					frozenPolicyTarget: tDeny,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "deny",
				},
			},
		});
		expect(rPolDeny.status).toBe(409);
		expect(await rPolDeny.json()).toMatchObject({ error: "policy_denied", state: "denied" });

		// 4. Expired -> expired
		const tExp = await seedOpenApproval("apr_expired", 1, nowMs - 1);
		const rExp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_expired",
				snapshot: {
					approvalId: "apr_expired",
					frozenPolicyTarget: tExp,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(rExp.status).toBe(409);
		expect(await rExp.json()).toMatchObject({ error: "approval_expired", state: "expired" });

		// 5. M1: Fresh epoch-2 snapshot against epoch-1 intent -> cancelled (NoStaleEpochApproveAfterResume!)
		const tM1 = await seedOpenApproval("apr_stale_m1", 1);
		const rM1 = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_stale_m1",
				snapshot: {
					approvalId: "apr_stale_m1",
					frozenPolicyTarget: tM1,
					snapPaused: false,
					snapEpoch: 2,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(rM1.status).toBe(409);
		expect(await rM1.json()).toMatchObject({ error: "bot_epoch_mismatch", state: "cancelled" });

		// 6. Owner explicit approval_deny -> denied, subsequent approve rejected!
		const tOwnerDeny = await seedOpenApproval("apr_owner_deny", 1);
		const denyResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: { type: "approval_deny", approvalId: "apr_owner_deny", reason: "Owner declined" },
		});
		expect(denyResp.status).toBe(200);
		expect(await denyResp.json()).toMatchObject({ ok: true, state: "denied", projRev: 2 });
		const approveAfterDeny = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_owner_deny",
				snapshot: {
					approvalId: "apr_owner_deny",
					frozenPolicyTarget: tOwnerDeny,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(approveAfterDeny.status).toBe(409);
		expect(await approveAfterDeny.json()).toMatchObject({ error: "approval_not_open", state: "denied" });

		// 7. F2: Delayed epoch-1 snapshot after conv_min_epoch advanced to 2 -> cancelled!
		const tF2 = await seedOpenApproval("apr_stale_f2", 1);
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`UPDATE host_meta SET conv_min_epoch = 2 WHERE singleton = 1`);
		});
		const rF2 = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_stale_f2",
				snapshot: {
					approvalId: "apr_stale_f2",
					frozenPolicyTarget: tF2,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(rF2.status).toBe(409);
		expect(await rF2.json()).toMatchObject({ error: "stale_bot_epoch_cutoff", state: "cancelled" });

		expect(execCalls).toBe(0);
		await waitForStatus(uid, convId, "idle");

		// 8. Owner /abort cancels open approvals projection-only (NO pending delivery / NO post-abort model turn!)
		//    and /__internal/seal cancels open approvals & syncs projection!
		const modelCallsBeforeAbort = modelCalls;
		const approvalReceiptsBeforeAbort = await runInDurableObject(stub, (_i, state) =>
			Number(
				(
					state.storage.sql
						.exec(`SELECT COUNT(*) AS c FROM host_internal_receipts WHERE producer = 'pika_approval'`)
						.one() as { c: number }
				).c,
			),
		);
		await seedOpenApproval("apr_abort_cancel", 2);
		expect((await signedFetch(uid, convId, "POST", "/commands", { body: { type: "abort" } })).status).toBe(200);
		const abortedRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(
					`SELECT state, proj_rev, proj_dirty, result_delivery_pending FROM host_approvals WHERE approval_id = 'apr_abort_cancel'`,
				)
				.one() as { state: string; proj_rev: number; proj_dirty: number; result_delivery_pending: number },
		);
		expect(abortedRow).toEqual({ state: "cancelled", proj_rev: 2, proj_dirty: 0, result_delivery_pending: 0 });

		// Fire the DO alarm after /abort -> MUST NOT enqueue any approval admission or wake the model!
		await runDurableObjectAlarm(stub);
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			await instance.alarm();
		});
		await waitForStatus(uid, convId, "idle");

		const approvalReceiptsAfterAbort = await runInDurableObject(stub, (_i, state) =>
			Number(
				(
					state.storage.sql
						.exec(`SELECT COUNT(*) AS c FROM host_internal_receipts WHERE producer = 'pika_approval'`)
						.one() as { c: number }
				).c,
			),
		);
		const abortCancelReceipt = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(
					`SELECT occurrence_id FROM host_internal_receipts WHERE producer = 'pika_approval' AND occurrence_id = 'approval:apr_abort_cancel:cancelled'`,
				)
				.toArray(),
		);
		expect(abortCancelReceipt).toHaveLength(0);
		expect(approvalReceiptsAfterAbort).toBe(approvalReceiptsBeforeAbort);
		expect(modelCalls).toBe(modelCallsBeforeAbort);

		await seedOpenApproval("apr_seal_cancel", 2);
		expect((await signedFetch(uid, convId, "POST", "/__internal/seal")).status).toBe(200);
		const sealedRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT state, proj_rev, proj_dirty FROM host_approvals WHERE approval_id = 'apr_seal_cancel'`)
				.one() as { state: string; proj_rev: number; proj_dirty: number },
		);
		expect(sealedRow).toEqual({ state: "cancelled", proj_rev: 2, proj_dirty: 0 });
	});

	it("ApprovalToolPark: eviction recovery settles unsafe->unknown, safe-with-receipt->completed, safe-expired/paused->unknown (NEVER re-runs!), and live safe->reconciles once", async () => {
		const uid = "alice";
		const convId = "cc_apr_evict_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_evict",
			botEpoch: 1,
			toolEffects: { cloud_mcp_call: "ask", agent_spawn: "ask" },
		});

		let nowMs = Date.now();
		const executedIds: string[] = [];
		const target = { toolName: "test", id: 1 };

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "noted approval outcome" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const setupEvicted = async (opts: {
			id: string;
			replaySafety: "safe" | "unsafe";
			botEpoch?: number;
			evictBeforeReceipt?: boolean;
			evictAfterReceipt?: boolean;
		}) => {
			const epoch = opts.botEpoch ?? 1;
			await runInDurableObject(stub, (instance: ConversationDO, state) => {
				instance._configureForTest({
					now: () => nowMs,
					onExecuteApprovedToolForTest: async (row) => {
						executedIds.push(row.approval_id);
						return { externalReceipt: true, result: { reconciled: row.approval_id } };
					},
					simulateEvictBeforeReceiptForTest: (id) => Boolean(opts.evictBeforeReceipt && id === opts.id),
					simulateEvictAfterReceiptForTest: (id) => Boolean(opts.evictAfterReceipt && id === opts.id),
				});
				state.storage.sql.exec(
					`INSERT INTO host_approvals (
						approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
						target_summary, replay_safety, bot_epoch, state, expires_at,
						external_receipt, exec_recovery, proj_rev, proj_dirty, last_result_json, created_at, updated_at
					) VALUES (?, ?, ?, '{}', ?, 'Test', ?, ?, 'open', ?, 0, 0, 1, 0, NULL, ?, ?)`,
					opts.id,
					`ik_${opts.id}`,
					opts.replaySafety === "unsafe" ? "cloud_mcp_call" : "agent_spawn",
					JSON.stringify(target),
					opts.replaySafety,
					epoch,
					nowMs + APPROVAL_DEFAULT_TTL_MS,
					nowMs,
					nowMs,
				);
			});

			const r = await signedFetch(uid, convId, "POST", "/commands", {
				body: {
					type: "approval_approve",
					approvalId: opts.id,
					snapshot: {
						approvalId: opts.id,
						frozenPolicyTarget: target,
						snapPaused: false,
						snapEpoch: epoch,
						snapPolicyEffect: "ask",
					},
				},
			});
			expect(r.status).toBe(503);
		};

		const readState = async (id: string) =>
			runInDurableObject(stub, (_i, state) =>
				state.storage.sql
					.exec(`SELECT state, external_receipt, exec_recovery FROM host_approvals WHERE approval_id = ?`, id)
					.one() as { state: string; external_receipt: number; exec_recovery: number },
			);

		// Case A: replay_safety = "unsafe" evicted before receipt -> strictly "unknown" with 0 re-executions!
		await setupEvicted({ id: "apr_unsafe_evict", replaySafety: "unsafe", evictBeforeReceipt: true });
		await runInDurableObject(stub, (i: ConversationDO) =>
			i._configureForTest({ resetOpenHandlesForTest: true, simulateEvictBeforeReceiptForTest: null }),
		);
		await runDurableObjectAlarm(stub);
		expect(await readState("apr_unsafe_evict")).toEqual({ state: "unknown", external_receipt: 0, exec_recovery: 0 });
		expect(executedIds.filter((id) => id === "apr_unsafe_evict")).toHaveLength(0);

		// Case B: replay_safety = "safe" evicted AFTER durable external_receipt = 1 -> completes WITHOUT re-running!
		await setupEvicted({ id: "apr_safe_receipt", replaySafety: "safe", evictAfterReceipt: true });
		expect(executedIds.filter((id) => id === "apr_safe_receipt")).toHaveLength(1);
		await runInDurableObject(stub, (i: ConversationDO) =>
			i._configureForTest({ resetOpenHandlesForTest: true, simulateEvictAfterReceiptForTest: null }),
		);
		await runDurableObjectAlarm(stub);
		expect(await readState("apr_safe_receipt")).toEqual({ state: "completed", external_receipt: 1, exec_recovery: 0 });
		expect(executedIds.filter((id) => id === "apr_safe_receipt")).toHaveLength(1); // Still 1!

		// Case C: replay_safety = "safe" evicted BEFORE receipt + clock past expires_at -> strictly "unknown", ZERO re-execution!
		await setupEvicted({ id: "apr_safe_expired", replaySafety: "safe", evictBeforeReceipt: true });
		nowMs += APPROVAL_DEFAULT_TTL_MS + 5_000;
		await runInDurableObject(stub, (i: ConversationDO) =>
			i._configureForTest({ resetOpenHandlesForTest: true, simulateEvictBeforeReceiptForTest: null, now: () => nowMs }),
		);
		await runDurableObjectAlarm(stub);
		expect(await readState("apr_safe_expired")).toEqual({ state: "unknown", external_receipt: 0, exec_recovery: 0 });
		expect(executedIds.filter((id) => id === "apr_safe_expired")).toHaveLength(0);

		// Case D: replay_safety = "safe" evicted BEFORE receipt + Bot is Paused -> strictly "unknown", ZERO re-execution!
		await setupEvicted({ id: "apr_safe_paused", replaySafety: "safe", evictBeforeReceipt: true });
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
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					modelMeta: MODEL_META,
					tools: { memory: false, web: false, mcp: false, browser: false },
					toolEffects: { cloud_mcp_call: "ask", agent_spawn: "ask" },
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
					paused: true,
					ownerKind: "bot_persistent",
					botId: "bot_evict",
					botEpoch: 2,
				},
			},
		});
		await runInDurableObject(stub, (i: ConversationDO) =>
			i._configureForTest({ resetOpenHandlesForTest: true, simulateEvictBeforeReceiptForTest: null }),
		);
		await runDurableObjectAlarm(stub);
		expect(await readState("apr_safe_paused")).toEqual({ state: "unknown", external_receipt: 0, exec_recovery: 0 });
		expect(executedIds.filter((id) => id === "apr_safe_paused")).toHaveLength(0);

		// Case E: replay_safety = "safe" evicted BEFORE receipt + still live, unpaused, unexpired -> reconciles ONCE & completes!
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
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					modelMeta: MODEL_META,
					tools: { memory: false, web: false, mcp: false, browser: false },
					toolEffects: { cloud_mcp_call: "ask", agent_spawn: "ask" },
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
					paused: false,
					ownerKind: "bot_persistent",
					botId: "bot_evict",
					botEpoch: 2,
				},
			},
		});
		await setupEvicted({ id: "apr_safe_live", replaySafety: "safe", botEpoch: 2, evictBeforeReceipt: true });
		await runInDurableObject(stub, (i: ConversationDO) =>
			i._configureForTest({ resetOpenHandlesForTest: true, simulateEvictBeforeReceiptForTest: null }),
		);
		await runDurableObjectAlarm(stub);
		expect(await readState("apr_safe_live")).toEqual({ state: "completed", external_receipt: 1, exec_recovery: 0 });
		expect(executedIds.filter((id) => id === "apr_safe_live")).toHaveLength(1);
		await waitForStatus(uid, convId, "idle");
	});

	it("ApprovalToolPark: holds Pause cutoff ACK while an approval is executing (NoCutoffAckWhileExecuting) and emits pause-cutoff-ack upon settlement", async () => {
		const uid = "alice";
		const convId = "cc_apr_hold_ack";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_hold",
			botEpoch: 1,
			toolEffects: { agent_spawn: "ask" },
		});

		const target = { toolName: "agent_spawn", nodeId: "node_1" };
		const nowMs = Date.now();
		let llmCalls = 0;
		setTestProviderStreamFactory((model) => {
			llmCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "should not run for stale epoch" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		await runInDurableObject(stub, (instance: ConversationDO, state) => {
			instance._configureForTest({
				onExecuteApprovedToolForTest: async () => {
					// Keep timer strictly inside ConversationDO's own I/O context!
					await new Promise((r) => setTimeout(r, 150));
					return { externalReceipt: true, result: { done: true } };
				},
			});
			state.storage.sql.exec(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, last_result_json, created_at, updated_at
				) VALUES ('apr_hold_1', 'ik_hold_1', 'agent_spawn', '{}', ?, 'Hold', 'safe', 1, 'open', ?, 0, 0, 1, 0, NULL, ?, ?)`,
				JSON.stringify(target),
				nowMs + APPROVAL_DEFAULT_TTL_MS,
				nowMs,
				nowMs,
			);
		});

		// Begin executing approval (stays in 'executing' for 150ms)
		const approvePromise = signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_hold_1",
				snapshot: {
					approvalId: "apr_hold_1",
					frozenPolicyTarget: target,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		await new Promise((r) => setTimeout(r, 30));

		// Pause cutoff arrives while approval is executing -> MUST advance convMinEpoch AND hold cutoff ACK!
		const cutoffResp = await signedFetch(uid, convId, "POST", "/__internal/pause-cutoff", {
			body: { botId: "bot_hold", abortEpoch: 2 },
		});
		expect(cutoffResp.status).toBe(200);
		expect(await cutoffResp.json()).toMatchObject({
			ok: true,
			acked: false,
			holdingForExecutingApproval: true,
			convMinEpoch: 2,
			abortEpoch: 2,
		});

		// Confirm NO pause-cutoff-ack emitted yet while executing!
		const reqsBefore = await getMockEdgeRequests();
		expect(reqsBefore.some((r) => r.url.includes("/__internal/cloud-conv/pause-cutoff-ack"))).toBe(false);

		// Wait for executing approval to settle -> emits pause-cutoff-ack and discards epoch-1 approval_result!
		const approveResp = await approvePromise;
		expect(approveResp.status).toBe(200);
		expect(await approveResp.json()).toMatchObject({ ok: true, state: "completed", externalReceipt: true });

		const reqsAfter = await getMockEdgeRequests();
		const ackReq = reqsAfter.find((r) => r.url.includes("/__internal/cloud-conv/pause-cutoff-ack"));
		expect(ackReq).toBeDefined();
		expect(JSON.parse(ackReq!.body)).toMatchObject({ conversationId: convId, botId: "bot_hold", abortEpoch: 2 });

		// Verify pending_cutoff_ack_epoch is cleared AND epoch-1 approval_result did NOT fire a turn!
		const st = await (await signedFetch(uid, convId, "GET", "/status")).json();
		expect(st).toMatchObject({ convMinEpoch: 2, pendingCutoffAckEpoch: null });
		expect(llmCalls).toBe(0);
	});

	// =========================================================================
	// 2. InternalAdmissionInbox.tla Invariants
	// =========================================================================

	it("InternalAdmissionInbox: receipt-before-seal (M5), digest mismatch 409, immutable context rejection, zero userTakeoverEpoch bump, and survival past 64-entry public FIFO", async () => {
		const uid = "alice";
		const convId = "cc_admit_m5_001";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_m5",
			trustClass: "owner_trusted",
			projectId: "proj_alpha",
			botEpoch: 1,
		});

		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// Immutable trustClass / projectId mismatch -> 409 immutable_context_mismatch
		const wrongTrust = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "bad-trust",
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "untrusted_external",
				projectId: "proj_alpha",
				botEpoch: 1,
				text: "untrusted attempt",
			},
		});
		expect(wrongTrust.status).toBe(409);
		expect(await wrongTrust.json()).toMatchObject({ error: "immutable_context_mismatch" });

		const wrongProj = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "bad-proj",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_beta",
				botEpoch: 1,
				text: "wrong project",
			},
		});
		expect(wrongProj.status).toBe(409);
		expect(await wrongProj.json()).toMatchObject({ error: "immutable_context_mismatch" });

		// Valid internal admission
		const admit1 = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "slot-001",
				contentDigest: "digest_aaa",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_alpha",
				botEpoch: 1,
				text: "Run scheduled job 1",
			},
		});
		expect(admit1.status).toBe(200);
		const admit1Json = (await admit1.json()) as { ok: boolean; admitted: boolean; deduplicated: boolean; submissionId: string };
		expect(admit1Json).toMatchObject({ ok: true, admitted: true, deduplicated: false });
		await waitForStatus(uid, convId, "idle");

		// Verify userTakeoverEpoch remained 0!
		const takeoverEpoch = await runInDurableObject(stub, (_i, state) => {
			const doc = state.storage.sql
				.exec(
					`SELECT r.content FROM pi_document_revisions r
					 JOIN pi_documents d ON d.id = r.document_id
					 WHERE d.kind = 'pika.admission' ORDER BY r.seq DESC LIMIT 1`,
				)
				.one() as { content: string };
			return (JSON.parse(doc.content) as { userTakeoverEpoch: number }).userTakeoverEpoch;
		});
		expect(takeoverEpoch).toBe(0);

		// Digest mismatch -> 409 digest_mismatch
		const mismatch = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "slot-001",
				contentDigest: "digest_DIFFERENT",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_alpha",
				botEpoch: 1,
				text: "Tampered body",
			},
		});
		expect(mismatch.status).toBe(409);
		expect(await mismatch.json()).toMatchObject({ error: "digest_mismatch" });

		// Rotate public 64-entry FIFO via 65 public messages -> internal receipt STILL deduplicates!
		for (let i = 0; i < 65; i++) {
			const r = await signedFetch(uid, convId, "POST", "/messages", {
				body: { requestId: `pub-rot-${i}`, text: `p${i}` },
			});
			expect(r.status).toBe(202);
			await waitForStatus(uid, convId, "idle");
		}
		const replayAfterFifo = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "slot-001",
				contentDigest: "digest_aaa",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_alpha",
				botEpoch: 1,
				text: "Run scheduled job 1",
			},
		});
		expect(replayAfterFifo.status).toBe(200);
		expect(await replayAfterFifo.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: true,
			submissionId: admit1Json.submissionId,
		});

		// Seal the conversation -> M5 receipt-before-seal!
		expect((await signedFetch(uid, convId, "POST", "/__internal/seal")).status).toBe(200);

		// Already-admitted receipt replay AFTER seal -> 200 idempotent!
		const replayAfterSeal = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "slot-001",
				contentDigest: "digest_aaa",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_alpha",
				botEpoch: 1,
				text: "Run scheduled job 1",
			},
		});
		expect(replayAfterSeal.status).toBe(200);
		expect(await replayAfterSeal.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: true,
			submissionId: admit1Json.submissionId,
		});

		// Unseen occurrence AFTER seal -> 409 conversation_sealed!
		const unseenAfterSeal = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "slot-002",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_alpha",
				botEpoch: 1,
				text: "New after seal",
			},
		});
		expect(unseenAfterSeal.status).toBe(409);
		expect(await unseenAfterSeal.json()).toMatchObject({ error: "conversation_sealed" });
	});

	it("InternalAdmissionInbox: enforces exact serialized 512 KiB cap (413) vs 429 inbox_full rollback leaving ZERO orphan receipt, plus 4,096-token Bot prompt budget", async () => {
		// Unit boundary check for separated Bot first-turn budgets (4,096 persona/memory +
		// 12,288 tool schema ceiling) & pinned memory truncation including wrapper delimiters.
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 288,
				toolSchemasBytes: 4_000,
				soulMdBytes: 12_000, // persona = 12,288 B => exact 4,096 tokens
			}),
		).toMatchObject({ ok: true, fixedTokens: BOT_PROMPT_BUDGET_TOKENS, remainingBytes: 0 });
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 289,
				toolSchemasBytes: 4_000,
				soulMdBytes: 12_000, // persona = 12,289 B => 4,097 tokens -> exceed!
			}),
		).toMatchObject({
			ok: false,
			reason: "persona_budget_exceeded",
			fixedTokens: 4_097,
			limitTokens: BOT_PROMPT_BUDGET_TOKENS,
		});
		// Tool schemas have their own 12,288-token ceiling independent of the persona budget.
		expect(
			checkBotFirstTurnPromptBudget({
				baseSystemBytes: 288,
				toolSchemasBytes: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS * 3 + 1,
				soulMdBytes: 8_000,
			}),
		).toMatchObject({
			ok: false,
			reason: "schema_budget_exceeded",
			schemaTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS + 1,
			schemaLimitTokens: BOT_FIRST_TURN_SCHEMA_BUDGET_TOKENS,
		});
		const trunc = checkBotFirstTurnPromptBudget({
			baseSystemBytes: 1_000,
			toolSchemasBytes: 1_000,
			soulMdBytes: 10_000, // persona = 11,000 B => 1,288 B remaining incl. <pinned_memory> wrapper (35 B)
			pinnedMemory: "P".repeat(2_000),
		});
		expect(trunc.ok).toBe(true);
		if (trunc.ok) {
			expect(trunc.wasTruncated).toBe(true);
			expect(trunc.remainingBytes).toBe(1_288);
			expect(utf8ByteLength(trunc.pinnedMemory!)).toBeLessThanOrEqual(1_288 - 35);
		}

		// Oversized SOUL.md > 8,192 bytes rejected at init
		const uid = "alice";
		const badSoulResp = await signedFetch(uid, "cc_soul_oversize", "POST", "/__internal/init", {
			scopeExtra: "ns",
			body: {
				uid,
				conversationId: "cc_soul_oversize",
				initNonce: "ns",
				sessionId: "sess-bad-soul",
				ownerKind: "bot_persistent",
				botId: "bot_soul",
				soulMd: "S".repeat(SOUL_MD_MAX_BYTES + 1),
			},
		});
		expect(badSoulResp.status).toBe(400);
		expect(await badSoulResp.json()).toMatchObject({ error: "soul_too_large" });

		// Separated budgets: 8 KiB SOUL + 13 tools fits persona (<= 4,096 tokens) and schema
		// (<= 12,288 tokens), while a stored SOUL.md > 4,096 estimated tokens on its own still
		// fails cleanly with 400 prompt_budget_exceeded (bypassing the save-time 8 KiB cap).
		const budgetConvId = "cc_prompt_budg1";
		const budgetStub = await initConv(uid, budgetConvId, {
			ownerKind: "bot_persistent",
			botId: "bot_big_prompt",
			botEpoch: 1,
			soulMd: "A".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: {
				memory_read: "allow",
				memory_save: "allow",
				mcp__magpie_web_search__web_search: "allow",
				cloud_mcp_list_tools: "allow",
				cloud_mcp_call: "allow",
				node_list: "allow",
				wait_create: "allow",
				wait_cancel: "allow",
				worktree_create: "allow",
				agent_spawn: "allow",
				agent_send: "allow",
				agent_status: "allow",
				agent_stop: "allow",
			},
		});
		await runInDurableObject(budgetStub, (_i, state) => {
			state.storage.sql.exec(
				`UPDATE host_meta SET soul_md = ? WHERE singleton = 1`,
				"S".repeat(12_289),
			);
		});
		const overBudget = await signedFetch(uid, budgetConvId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "budg-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "hello",
			},
		});
		expect(overBudget.status).toBe(400);
		expect(await overBudget.json()).toMatchObject({
			error: "prompt_budget_exceeded",
			reason: "persona_budget_exceeded",
		});

		// Exact 512 KiB serialized queued item cap (N = 524,288 passes; N+1 = 524,289 & JSON quote escaping -> 413!)
		// + 429 inbox_full rollback leaving ZERO orphan receipt!
		const convId = "cc_admit_bounds1";
		let firstStarted = false;
		let releaseFirst = false;
		let turnNum = 0;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			turnNum++;
			if (turnNum === 1) {
				firstStarted = true;
				let aborted = false;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						const msg = makeAssistant(model, [], "aborted");
						s.push({ type: "error", reason: "aborted", error: msg });
						s.end(msg);
					},
					{ once: true },
				);
				const poll = () => {
					if (aborted) return;
					if (releaseFirst) {
						const msg = makeAssistant(model, [{ type: "text", text: "first done" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "drained" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_bounds",
			botEpoch: 1,
		});

		// Start active run
		const admit0Resp = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_control",
				occurrenceId: "active-0",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "start",
			},
		});
		expect(admit0Resp.status).toBe(200);
		const admit0Json = (await admit0Resp.json()) as { submissionId: string };
		await waitUntilFlag(() => firstStarted);

		// 262,144 raw `"` chars = 256 KiB raw, but JSON escaping doubles to 512 KiB + wrapper > 524,288 B -> 413!
		const escapedOversize = '"'.repeat(MAX_QUEUED_ITEM_BYTES / 2);
		const r413 = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "oversize-1",
				kind: "webhook",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: escapedOversize,
			},
		});
		expect(r413.status).toBe(413);
		expect(await r413.json()).toMatchObject({ error: "queued_message_too_large" });

		// Exact N+1 (524,289 B serialized) -> 413; exact N (524,288 B serialized) -> 200!
		const nextIdDigits = String(Number(admit0Json.submissionId) + 5).length;
		const emptyWrapperBytes = utf8ByteLength(
			JSON.stringify({ id: Number("1".repeat(nextIdDigits)), mode: "followUp", content: "", onAbort: "keep" }),
		);
		const exactNPlus1 = "a".repeat(MAX_QUEUED_ITEM_BYTES - emptyWrapperBytes + 1);
		const r413Exact = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "oversize-n-plus-1",
				kind: "webhook",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: exactNPlus1,
			},
		});
		expect(r413Exact.status).toBe(413);
		expect(await r413Exact.json()).toMatchObject({ error: "queued_message_too_large" });

		// Queue 8 items cleanly (item 1 is exact N = 524,288 B!)
		const exactN = "a".repeat(MAX_QUEUED_ITEM_BYTES - emptyWrapperBytes);
		for (let i = 1; i <= 8; i++) {
			const r = await signedFetch(uid, convId, "POST", "/__internal/admit", {
				body: {
					producer: "pika_room",
					occurrenceId: `q-${i}`,
					kind: "room_mention",
					triggerKind: "room_mention_owner",
					trustClass: "owner_trusted",
					botEpoch: 1,
					text: i === 1 ? exactN : `queued item ${i}`,
				},
			});
			expect(r.status).toBe(200);
		}

		// 9th queued item -> 429 inbox_full AND zero orphan receipt!
		const r429 = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_room",
				occurrenceId: "q-9-retryable",
				kind: "room_mention",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "must rollback cleanly",
			},
		});
		expect(r429.status).toBe(429);
		expect(await r429.json()).toMatchObject({ error: "inbox_full" });

		const orphanCount = await runInDurableObject(stub, (_i, state) => {
			return (
				state.storage.sql
					.exec(
						`SELECT COUNT(*) AS c FROM host_internal_receipts WHERE occurrence_id IN ('oversize-1', 'oversize-n-plus-1', 'q-9-retryable')`,
					)
					.one() as { c: number }
			).c;
		});
		expect(orphanCount).toBe(0);

		// Drain inbox -> retrying `q-9-retryable` MUST succeed as a fresh admission (deduplicated: false)!
		releaseFirst = true;
		await waitForStatus(uid, convId, "idle");

		const retrySuccess = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_room",
				occurrenceId: "q-9-retryable",
				kind: "room_mention",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "must rollback cleanly",
			},
		});
		expect(retrySuccess.status).toBe(200);
		expect(await retrySuccess.json()).toMatchObject({ ok: true, admitted: true, deduplicated: false });
		await waitForStatus(uid, convId, "idle");

		// Verify 896 KiB user inbox byte cap across multi-item internal admissions (2 x 460 KiB -> 2nd rolls back with 429!)
		const bytesConvId = "cc_admit_896k_1";
		let bytesStarted = false;
		let releaseBytesRun = false;
		let bytesTurn = 0;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			bytesTurn++;
			if (bytesTurn === 1) {
				bytesStarted = true;
				let aborted = false;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						const msg = makeAssistant(model, [], "aborted");
						s.push({ type: "error", reason: "aborted", error: msg });
						s.end(msg);
					},
					{ once: true },
				);
				const poll = () => {
					if (aborted) return;
					if (releaseBytesRun) {
						const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "drained" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});
		await initConv(uid, bytesConvId, {
			ownerKind: "bot_persistent",
			botId: "bot_896k",
			botEpoch: 1,
			// Large context window so the 2 x 460 KiB queued-input inbox byte cap (429) is
			// exercised rather than the Bot model-aware context-window token limit (413).
			modelMeta: { ...MODEL_META, id: "gpt-896k", contextWindow: 1_000_000 },
		});
		expect(
			(
				await signedFetch(uid, bytesConvId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_control",
						occurrenceId: "b-active",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "start",
					},
				})
			).status,
		).toBe(200);
		await waitUntilFlag(() => bytesStarted);

		const chunk460k = "x".repeat(460 * 1024);
		expect(
			(
				await signedFetch(uid, bytesConvId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_webhook",
						occurrenceId: "b-460k-1",
						kind: "webhook",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: chunk460k,
					},
				})
			).status,
		).toBe(200);
		const over896k = await signedFetch(uid, bytesConvId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "b-460k-2",
				kind: "webhook",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: chunk460k,
			},
		});
		expect(over896k.status).toBe(429);
		expect(await over896k.json()).toMatchObject({ error: "inbox_full" });

		releaseBytesRun = true;
		await waitForStatus(uid, bytesConvId, "idle");

		// Verify 7+1 compaction slot reservation: with 1 non-blocking compaction active, 7 items fit and 8th throws 429 inbox_full
		const mockInbox = { items: [] as Array<Record<string, unknown>> };
		const mockLive = {
			run: { taskId: 1, inputs: [1] },
			compactions: [{ taskId: 2, blocking: false, trigger: "auto" }],
		};
		const mockAdm = { sealed: false, entries: [], userTakeoverEpoch: 0, submissionEpochs: {} as Record<string, number> };
		const mockReceipts = new Map<string, Record<string, unknown>>();
		let nextSubId = 10;
		const fakeConv = {
			commit: async <T>(fn: (tx: unknown) => Promise<T>) => {
				const inboxSnap = structuredClone(mockInbox);
				const admSnap = structuredClone(mockAdm);
				const receiptsSnap = structuredClone(mockReceipts);
				const tx = {
					doc: async (token: unknown, _cid: unknown, key?: string) => {
						if (token === InboxDoc) return mockInbox;
						if (token === LiveDoc) return mockLive;
						if (token === PikaAdmissionDoc) return mockAdm;
						if (token === PikaInternalReceiptDoc) {
							const k = key ?? "";
							let rec = mockReceipts.get(k);
							if (!rec) {
								rec = { recorded: false, contentDigest: "", submissionId: null, outcome: "admitted", admittedAt: 0 };
								mockReceipts.set(k, rec);
							}
							return rec;
						}
						throw new Error("unexpected doc token");
					},
				};
				try {
					return await fn(tx);
				} catch (err) {
					mockInbox.items = inboxSnap.items;
					Object.assign(mockAdm, admSnap);
					mockReceipts.clear();
					for (const [k, v] of receiptsSnap) mockReceipts.set(k, v);
					throw err;
				}
			},
			admit: async (_tx: unknown, sub: { content: unknown; whenBusy?: string; onAbort?: string }) => {
				const id = nextSubId++;
				mockInbox.items.push({ id, mode: sub.whenBusy ?? "followUp", content: sub.content, onAbort: sub.onAbort });
				return id;
			},
		};
		for (let i = 1; i <= 7; i++) {
			const norm = await normalizeInternalAdmitBody(
				{
					producer: "pika_room",
					occurrenceId: `c7-${i}`,
					kind: "room_mention",
					triggerKind: "room_mention_owner",
					trustClass: "owner_trusted",
					botEpoch: 1,
					text: `slot ${i}`,
				},
				"cc_slot_7plus1",
			);
			const res = await admitInternalAtomically(
				fakeConv as never,
				norm,
				{ modelMeta: MODEL_META, hostSealed: false, hostReleased: false, nowMs: 1_750_000_000_000 },
				BACKGROUND_CONTEXT,
			);
			expect(res.admitted).toBe(true);
		}
		const eighthNorm = await normalizeInternalAdmitBody(
			{
				producer: "pika_room",
				occurrenceId: "c7-8",
				kind: "room_mention",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "slot 8 must trip 7+1 compaction reservation",
			},
			"cc_slot_7plus1",
		);
		await expect(
			admitInternalAtomically(
				fakeConv as never,
				eighthNorm,
				{ modelMeta: MODEL_META, hostSealed: false, hostReleased: false, nowMs: 1_750_000_000_000 },
				BACKGROUND_CONTEXT,
			),
		).rejects.toMatchObject({ status: 429, code: "inbox_full", extra: { reservedCompactionSlots: 1 } });
		expect(mockInbox.items).toHaveLength(7);
		expect(mockAdm.userTakeoverEpoch).toBe(0);
	});

	// =========================================================================
	// 3. BotPauseFence.tla Invariants
	// =========================================================================

	it("BotPauseFence: idle active conv cutoff discards delayed epoch-1 admits (NoStaleDelayedAdmitRuns) & epoch-fenced abort kills epoch-1 turn/queue while NEVER killing epoch-2 turn (NoAbortKillsCurrentEpochTurn)", async () => {
		const uid = "alice";
		const convId = "cc_pause_fence1";
		const _stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_fence",
			botEpoch: 1,
		});
		void _stub;

		let llmCalls = 0;
		let ep2Started = false;
		let releaseEp2 = false;
		let ep2Done = false;
		let ep2Aborted = false;

		setTestProviderStreamFactory((model, _ctx, opts) => {
			llmCalls++;
			const call = llmCalls;
			const s = createAssistantMessageEventStream();
			if (call === 1) {
				// Epoch-2 post-Resume turn held open inside DO's own I/O context while delayed duplicate pause-cutoff(2) arrives!
				ep2Started = true;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						if (!ep2Done) {
							ep2Aborted = true;
							const msg = makeAssistant(model, [], "aborted");
							s.push({ type: "error", reason: "aborted", error: msg });
							s.end(msg);
						}
					},
					{ once: true },
				);
				const poll = () => {
					if (ep2Aborted) return;
					if (releaseEp2) {
						ep2Done = true;
						const msg = makeAssistant(model, [{ type: "text", text: "epoch-2 finished cleanly" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			}
			return s;
		});

		// 1. Idle active Bot conv receives Pause cutoff(abortEpoch = 2)
		const cutoff1 = await signedFetch(uid, convId, "POST", "/__internal/pause-cutoff", {
			body: { botId: "bot_fence", abortEpoch: 2 },
		});
		expect(cutoff1.status).toBe(200);
		expect(await cutoff1.json()).toMatchObject({ ok: true, acked: true, convMinEpoch: 2, abortedTurn: false });

		// 2. Delayed pre-Pause epoch-1 admission -> terminally discarded without firing turn!
		const delayedEp1 = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "stale-ep1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "delayed pre-pause schedule",
			},
		});
		expect(delayedEp1.status).toBe(200);
		expect(await delayedEp1.json()).toMatchObject({
			ok: true,
			admitted: false,
			discardedStaleEpoch: true,
			convMinEpoch: 2,
		});
		expect(llmCalls).toBe(0);

		// 3. Post-Resume epoch-2 admission starts running!
		const ep2Admit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "fresh-ep2",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 2,
				text: "fresh post-resume work",
			},
		});
		expect(ep2Admit.status).toBe(200);
		await waitUntilFlag(() => ep2Started);

		// 4. Delayed duplicate pause-cutoff(abortEpoch = 2) MUST NOT abort running epoch-2 turn!
		const dupCutoff = await signedFetch(uid, convId, "POST", "/__internal/pause-cutoff", {
			body: { botId: "bot_fence", abortEpoch: 2 },
		});
		expect(dupCutoff.status).toBe(200);
		expect(await dupCutoff.json()).toMatchObject({ ok: true, acked: true, convMinEpoch: 2, abortedTurn: false });
		expect(ep2Aborted).toBe(false);

		releaseEp2 = true;
		await waitForStatus(uid, convId, "idle");
		expect(ep2Aborted).toBe(false);
		expect(llmCalls).toBe(1);

		// 5. Verify a running epoch-1 turn + queued epoch-1 item ARE aborted and purged by pause-cutoff(2)!
		const conv2 = "cc_pause_fence2";
		let ep1Started = false;
		let ep1Aborted = false;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			ep1Started = true;
			opts?.signal?.addEventListener(
				"abort",
				() => {
					ep1Aborted = true;
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				},
				{ once: true },
			);
			return s;
		});
		await initConv(uid, conv2, {
			ownerKind: "bot_persistent",
			botId: "bot_fence",
			botEpoch: 1,
		});
		expect(
			(
				await signedFetch(uid, conv2, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "ep1-run",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "epoch-1 active run",
					},
				})
			).status,
		).toBe(200);
		await waitUntilFlag(() => ep1Started);
		expect(
			(
				await signedFetch(uid, conv2, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "ep1-queued",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "epoch-1 queued item",
					},
				})
			).status,
		).toBe(200);

		const killEp1 = await signedFetch(uid, conv2, "POST", "/__internal/pause-cutoff", {
			body: { botId: "bot_fence", abortEpoch: 2 },
		});
		expect(killEp1.status).toBe(200);
		expect(await killEp1.json()).toMatchObject({
			ok: true,
			acked: true,
			convMinEpoch: 2,
			abortedTurn: true,
			purgedQueuedCount: 1,
		});
		expect(ep1Aborted).toBe(true);
	});

	// =========================================================================
	// 4. Freeze/Drain Release (`Astra F4`)
	// =========================================================================

	it("Freeze/drain release refuses on active task / open approval / dirty projection / non-empty outbox, succeeds when cleanly idle, and blocks unseen admits with 410 while keeping M5 receipt replay", async () => {
		const uid = "alice";
		const convId = "cc_release_0001";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_automated",
			botId: "bot_rel",
			botEpoch: 1,
		});

		let runStarted = false;
		let releaseRun = false;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			const s = createAssistantMessageEventStream();
			runStarted = true;
			let aborted = false;
			opts?.signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				},
				{ once: true },
			);
			const poll = () => {
				if (aborted) return;
				if (releaseRun) {
					const msg = makeAssistant(model, [{ type: "text", text: "isolated run done" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
					return;
				}
				setTimeout(poll, 10);
			};
			setTimeout(poll, 10);
			return s;
		});

		// Start run via internal admission
		const admitOk = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "hook-rel-1",
				contentDigest: "dig_rel_1",
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "webhook trigger",
			},
		});
		expect(admitOk.status).toBe(200);
		const admitJson = (await admitOk.json()) as { submissionId: string };
		await waitUntilFlag(() => runStarted);

		// Precondition 1: Refused while live task is active (even though inbox is empty!)
		const relWhileActive = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(relWhileActive.status).toBe(409);
		const relActiveBody = (await relWhileActive.json()) as { error: string; reasons: string[] };
		expect(relActiveBody.error).toBe("release_not_idle");
		expect(relActiveBody.reasons).toContain("live_tasks_active");

		// Finish run & drain archive outbox
		releaseRun = true;
		await waitForStatus(uid, convId, "idle");
		await runDurableObjectAlarm(stub);

		// Precondition 3: Open approval + dirty projection blocks release
		const now = Date.now();
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, last_result_json, created_at, updated_at
				) VALUES ('apr_rel_block', 'ik_rel', 'agent_spawn', '{}', '{}', 'x', 'safe', 1, 'open', ?, 0, 0, 1, 1, NULL, ?, ?)`,
				now + APPROVAL_DEFAULT_TTL_MS,
				now,
				now,
			);
		});
		const relWhileApr = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(relWhileApr.status).toBe(409);
		const relAprBody = (await relWhileApr.json()) as { error: string; reasons: string[] };
		expect(relAprBody.reasons).toContain("approvals_active");
		expect(relAprBody.reasons).toContain("approvals_projection_dirty");

		// Precondition 4: Non-empty archive outbox blocks release
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`UPDATE host_approvals SET state = 'cancelled', proj_dirty = 0 WHERE approval_id = 'apr_rel_block'`);
			state.storage.sql.exec(`UPDATE host_archive_watermarks SET outbox_bytes = 64 WHERE singleton = 1`);
		});
		const relWhileOutbox = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(relWhileOutbox.status).toBe(409);
		expect((await relWhileOutbox.json()) as { reasons: string[] }).toMatchObject({
			reasons: expect.arrayContaining(["archive_outbox_not_empty"]),
		});

		// Cleanly idle -> release SUCCEEDS!
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`UPDATE host_archive_watermarks SET outbox_bytes = 0 WHERE singleton = 1`);
		});
		const relOk = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(relOk.status).toBe(200);
		expect(await relOk.json()).toMatchObject({
			ok: true,
			frozenForRelease: true,
			sessionId: `sess-${convId}`,
		});

		// Subsequent unseen internal admission -> 410 conversation_released!
		const unseenAfterRel = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "hook-rel-2",
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "too late",
			},
		});
		expect(unseenAfterRel.status).toBe(410);
		expect(await unseenAfterRel.json()).toMatchObject({ error: "conversation_released" });

		// M5 Receipt replay AFTER release -> STILL idempotent 200!
		const replayAfterRel = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "hook-rel-1",
				contentDigest: "dig_rel_1",
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "webhook trigger",
			},
		});
		expect(replayAfterRel.status).toBe(200);
		expect(await replayAfterRel.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: true,
			submissionId: admitJson.submissionId,
		});
	});

	// =========================================================================
	// 5. Shipped Document `private_memory` Latch (`Astra M6`) & Bot Doc Policy
	// =========================================================================

	it("Shipped Document private_memory latch (with tools.memory = false) serializes with PikaDO and blocks subsequent node_list / external_tools", async () => {
		const uid = "alice";
		const convId = "cc_doc_latch_01";
		const docCalls: string[] = [];
		const fakeDocs = {
			fetch: async (input: string) => {
				docCalls.push(input);
				return Response.json({
					summary: { id: "doc_1", type: "text", title: "Spec", createdAt: 0, updatedAt: 0, openThreads: 0 },
					content: "Private spec body",
					help: "ok",
				});
			},
		} as unknown as Fetcher;

		await initConv(uid, convId, {
			ownerKind: "human",
			tools: { memory: false, web: false, mcp: false, nodes: true },
			dataAccessMode: "unrestricted",
			docsService: fakeDocs,
		});

		let step = 0;
		const toolResults: Array<{ isError: boolean; text: string }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("d1", "document_read", { documentId: "doc_1" }),
							toolCall("n1", "node_list", {}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					for (const m of ctx.messages) {
						if (m.role === "toolResult" && m.content[0]?.type === "text") {
							toolResults.push({ isError: m.isError, text: m.content[0].text });
						}
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Finished" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(await signedFetch(uid, convId, "POST", "/messages", { body: { requestId: "dl-1", text: "read doc then list nodes" } }))
				.status,
		).toBe(202);
		const st = await waitForStatus(uid, convId, "idle");
		expect(st.dataAccessMode).toBe("private_memory");
		expect(docCalls).toHaveLength(1);
		expect(toolResults[0]?.isError).toBe(false);
		expect(toolResults[1]?.isError).toBe(true);
		expect(toolResults[1]?.text).toContain("memory_already_exposed");

		// Verify PikaDO `/latch` was called with reason: "documents" AND `/cloud-agent` was NEVER called!
		const reqs = await getMockEdgeRequests();
		const latchReq = reqs.find((r) => r.url.includes("/__internal/cloud-conv/latch"));
		expect(latchReq).toBeDefined();
		expect(JSON.parse(latchReq!.body)).toMatchObject({
			conversationId: convId,
			targetMode: "private_memory",
			reason: "documents",
		});
		expect(reqs.some((r) => r.url.includes("/__internal/cloud-agent"))).toBe(false);

		// Verify fail-closed when PikaDO `/latch` returns 409 data_access_tainted!
		const convId2 = "cc_doc_tainted1";
		const docCalls2: string[] = [];
		const fakeDocs2 = {
			fetch: async (input: string) => {
				docCalls2.push(input);
				return Response.json({ content: "should never be read" });
			},
		} as unknown as Fetcher;
		await initConv(uid, convId2, {
			ownerKind: "human",
			tools: { memory: false, web: false, mcp: false, nodes: true },
			dataAccessMode: "unrestricted",
			docsService: fakeDocs2,
		});
		await configureMockEdge({
			latchResponse: { status: 409, body: { error: "data_access_tainted", dataAccessMode: "external_tools" } },
		});
		let step2 = 0;
		let taintedResult = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step2++;
				if (step2 === 1) {
					const msg = makeAssistant(model, [toolCall("d2", "document_read", { documentId: "doc_1" })], "toolUse");
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const tr = ctx.messages.find((m) => m.role === "toolResult");
					if (tr?.role === "toolResult" && tr.content[0]?.type === "text") taintedResult = tr.content[0].text;
					const msg = makeAssistant(model, [{ type: "text", text: "Blocked" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});
		expect(
			(await signedFetch(uid, convId2, "POST", "/messages", { body: { requestId: "dl-2", text: "read doc" } })).status,
		).toBe(202);
		const st2 = await waitForStatus(uid, convId2, "idle");
		expect(st2.dataAccessMode).toBe("external_tools");
		expect(docCalls2).toHaveLength(0);
		expect(taintedResult).toContain("already used outside tools");
	});

	it("Bot argument-dependent document mutations consult PikaDO /policy-decision and open non-parked host_approvals on 'ask'", async () => {
		const uid = "alice";
		const convId = "cc_bot_doc_pol1";
		const docCalls: string[] = [];
		const fakeDocs = {
			fetch: async (input: string) => {
				docCalls.push(input);
				return Response.json({ change: { summary: "ok" }, output: "" });
			},
		} as unknown as Fetcher;

		await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_docs",
			botEpoch: 1,
			toolEffects: { document_edit: "allow" },
			docsService: fakeDocs,
		});
		await configureMockEdge({
			policyDecisionResponse: {
				status: 200,
				body: {
					effect: "ask",
					frozenPolicyTarget: { toolName: "document_edit", targetDocId: "doc_other", mode: "direct" },
					targetSummary: "Direct edit on doc_other",
				},
			},
		});

		let step = 0;
		let toolOut = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("e1", "document_edit", {
								documentId: "doc_other",
								ops: [{ op: "replace", address: "a1", expected: "A", content: "B" }],
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const tr = ctx.messages.find((m) => m.role === "toolResult");
					if (tr?.role === "toolResult" && tr.content[0]?.type === "text") toolOut = tr.content[0].text;
					const msg = makeAssistant(model, [{ type: "text", text: "Waiting for approval." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_doc",
						occurrenceId: "doc-batch-1",
						kind: "doc_batch",
						triggerKind: "owner_doc_batch",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "edit doc_other",
					},
				})
			).status,
		).toBe(200);
		const st = await waitForStatus(uid, convId, "idle");
		expect(st.pendingApprovalsCount).toBe(1);
		expect(docCalls).toHaveLength(0);
		expect(JSON.parse(toolOut)).toMatchObject({ status: "waiting_for_owner" });
	});

	// =========================================================================
	// 6. RFC-015 §5 Cloud Tool Surface (`cloud-agents.ts`)
	// =========================================================================

	it("cloud-agents.ts: enforces node_list 256 KiB cap + truncated, wait_create strict timer|node_online + sync already_online, agent_spawn frozen model/snapshotRev, and policy/latch enforcement", async () => {
		// 1. node_list 256 KiB hard cap + truncated: true
		const hugeNodes = Array.from({ length: 400 }, (_, idx) => ({
			nodeId: `node_${idx}`,
			mode: "propose-only",
			checkouts: [{ checkoutId: `c_${idx}`, path: `/work/${"p".repeat(1200)}/${idx}` }],
		}));
		const bounded = formatNodeListBounded({ nodes: hugeNodes, truncated: false });
		expect(bounded.truncated).toBe(true);
		expect(utf8ByteLength(bounded.text)).toBeLessThanOrEqual(NODE_LIST_MAX_OUTPUT_BYTES);
		expect(measureToolResultJsonBytes(bounded.text)).toBeLessThanOrEqual(NODE_LIST_MAX_OUTPUT_BYTES);
		const parsedBounded = JSON.parse(bounded.text) as { nodes: unknown[]; truncated: boolean };
		expect(parsedBounded.truncated).toBe(true);
		expect(parsedBounded.nodes.length).toBeLessThan(hugeNodes.length);

		// 2. Unit-level tool tests covering all 8 RFC-015 §5 tools (Human latch + Bot policy + wait validation)
		let mode: CloudDataAccessMode = "unrestricted";
		let ownerKind: CloudOwnerKind = "human";
		let toolEffects: Record<string, PolicyEffect> = {};
		const edgePayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
		let edgeAnswer: (url: string, body: Record<string, unknown>) => Response = () => Response.json({ ok: true });

		const fakeEnv: Env = {
			...typedEnv,
			PIKA_EDGE: {
				fetch: async (input: string, init?: RequestInit) => {
					const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
					edgePayloads.push({ url: input, body: parsed });
					return edgeAnswer(input, parsed);
				},
			} as unknown as Fetcher,
		};

		const approvalsOpened: Array<{ toolName: string; frozenPolicyTarget: unknown }> = [];
		const host: CloudToolHost = {
			env: fakeEnv,
			uid: "alice",
			conversationId: "cc_tools_unit_1",
			now: () => 1_750_000_000_000,
			getDataAccessMode: () => mode,
			setDataAccessMode: async (next) => {
				if (mode === "unrestricted") mode = next;
			},
			getToolsConfig: () => ({ memory: false, web: false, mcp: false, browser: false, nodes: true, waits: true }),
			getPinnedLanguage: () => null,
			getServiceBindingBudget: () => new ServiceBindingBudget(),
			getProjectedContextBytes: async () => 0,
			resolveMagpieCloud: async () => null,
			resolveRemoteMcpServers: async () => [],
			getOwnerKind: () => ownerKind,
			getBotId: () => (ownerKind === "human" ? null : "bot_tools"),
			getBotEpoch: () => 3,
			getToolEffect: (name) => toolEffects[name] ?? "deny",
			getModelConfig: () => ({ provider: "magpie", model: "gpt-v011", snapshotRev: 12 }),
			requestToolApproval: async (req) => {
				approvalsOpened.push({ toolName: req.toolName, frozenPolicyTarget: req.frozenPolicyTarget });
				return { approvalId: `apr_${approvalsOpened.length}`, expiresAt: 1_750_086_400_000 };
			},
		};
		const tools = createCloudAgentTools(host, async () => ({
			kind: "sleep",
			until: 1_750_000_001_000,
			signals: [],
			checkpoint: { budgetYields: 1 },
		}));
		const runTool = (name: string, args: JsonObject) =>
			tools
				.find((t) => t.name === name)!
				.execute(
					args,
					{ taskId: 77, conversationId: 1, snapshot: async () => ({ run: { first: 11 } }) } as never,
					BACKGROUND_CONTEXT,
				) as Promise<{ isError?: boolean; output: Array<{ type: string; text: string }> }>;

		// wait_create MUST reject non-timer|node_online kinds (e.g. agent_done, room_mention, webhook)!
		for (const badKind of ["agent_done", "room_mention", "webhook", "approval"]) {
			const bad = await runTool("wait_create", { kind: badKind });
			expect(bad.isError).toBe(true);
			expect(bad.output[0]!.text).toContain("invalid_wait_kind");
		}
		// wait_create rejects TTL > 24 h
		const badTtl = await runTool("wait_create", { kind: "timer", ttlMs: WAIT_MAX_TTL_MS + 1 });
		expect(badTtl.isError).toBe(true);
		expect(badTtl.output[0]!.text).toContain("invalid_wait_ttl");

		// wait_create(node_online) handles synchronous `already_online` fast path AND latches Human `external_tools`!
		edgeAnswer = () => Response.json({ ok: true, waitId: "w_sync", status: "already_online" });
		const syncOnline = await runTool("wait_create", { kind: "node_online", nodeId: "node_1" });
		expect(syncOnline.isError).toBeUndefined();
		expect(JSON.parse(syncOnline.output[0]!.text)).toMatchObject({ status: "already_online" });
		expect(mode).toBe("external_tools");

		// wait_create(node_online) blocked when Human is already latched to `private_memory`!
		mode = "private_memory";
		const blockedOnline = await runTool("wait_create", { kind: "node_online", nodeId: "node_1" });
		expect(blockedOnline.isError).toBe(true);
		expect(blockedOnline.output[0]!.text).toContain("memory_already_exposed");

		// Explicit node_unavailable / node_ambiguous surfaced cleanly by node_list
		mode = "unrestricted";
		edgeAnswer = () => Response.json({ error: "node_ambiguous", message: "2 nodes match repoKey" }, { status: 409 });
		const ambig = await runTool("node_list", { repoKey: "repo:github.com/acme/app" });
		expect(ambig.isError).toBe(true);
		expect(ambig.output[0]!.text).toContain("node_ambiguous");

		// agent_spawn freezes exact (provider, model, snapshotRev) and agent_send stamps dataOnly: true!
		edgeAnswer = () => Response.json({ ok: true, agentId: "ag_1", controllerGeneration: 1 });
		edgePayloads.length = 0;
		const spawned = await runTool("agent_spawn", { nodeId: "node_1", prompt: "fix bug" });
		expect(spawned.isError).toBeUndefined();
		expect(edgePayloads.at(-1)?.body).toMatchObject({
			op: "agent.spawn",
			params: { nodeId: "node_1", prompt: "fix bug", provider: "magpie", model: "gpt-v011", snapshotRev: 12 },
		});

		const sent = await runTool("agent_send", {
			nodeId: "node_1",
			agentId: "ag_1",
			controllerGeneration: 1,
			prompt: "run unit tests",
		});
		expect(sent.isError).toBeUndefined();
		expect(edgePayloads.at(-1)?.body).toMatchObject({
			op: "agent.send",
			params: { nodeId: "node_1", agentId: "ag_1", controllerGeneration: 1, dataOnly: true },
		});

		const statusRes = await runTool("agent_status", { nodeId: "node_1", agentId: "ag_1" });
		expect(statusRes.isError).toBeUndefined();
		expect(edgePayloads.at(-1)?.body).toMatchObject({ op: "agent.status" });

		const stopRes = await runTool("agent_stop", { nodeId: "node_1", agentId: "ag_1", controllerGeneration: 1 });
		expect(stopRes.isError).toBeUndefined();
		expect(edgePayloads.at(-1)?.body).toMatchObject({ op: "agent.stop" });

		const wtRes = await runTool("worktree_create", { nodeId: "node_1", repoKey: "repo:github.com/acme/app" });
		expect(wtRes.isError).toBeUndefined();
		expect(edgePayloads.at(-1)?.body).toMatchObject({ op: "worktree.create" });

		const cancelRes = await runTool("wait_cancel", { waitId: "w_1" });
		expect(cancelRes.isError).toBeUndefined();
		expect(edgePayloads.at(-1)?.body).toMatchObject({ action: "cancel", waitId: "w_1" });

		// Bot policy enforcement: deny vs ask (non-parked approval!) vs allow
		ownerKind = "bot_persistent";
		toolEffects = { agent_spawn: "ask", worktree_create: "deny", agent_status: "allow" };
		edgePayloads.length = 0;

		const botDeny = await runTool("worktree_create", { nodeId: "node_1" });
		expect(botDeny.isError).toBe(true);
		expect(botDeny.output[0]!.text).toContain("policy_denied");
		expect(edgePayloads).toHaveLength(0);

		const botAsk = await runTool("agent_spawn", { nodeId: "node_1", prompt: "deploy" });
		expect(botAsk.isError).toBeUndefined();
		expect(JSON.parse(botAsk.output[0]!.text)).toMatchObject({
			status: "waiting_for_owner",
			approvalId: "apr_1",
		});
		expect(approvalsOpened).toHaveLength(1);
		expect(edgePayloads).toHaveLength(0);

		const botAllow = await runTool("agent_status", { nodeId: "node_1", agentId: "ag_1" });
		expect(botAllow.isError).toBeUndefined();
		expect(edgePayloads).toHaveLength(1);
	});

	// =========================================================================
	// 7. Adversarial Review Regressions (P0 #1, P1 #3/#6/#7, P2 #8/#9/#11)
	// =========================================================================

	it("P0 #1 & P2 #9: paused/released Bot NEVER obtains live LLM credentials or auto-resumes in alarm(), and converges released locally", async () => {
		const uid = "alice";

		// Part A: Paused Bot gets HTTP 200 config WITH magpieCloud credentials -> MUST refuse credentials (0 LLM calls, exec_paused = 0)!
		const convPaused = "cc_p0_paused_01";
		const stubPaused = await initConv(uid, convPaused, {
			ownerKind: "bot_persistent",
			botId: "bot_p0",
			botEpoch: 1,
			paused: true,
		});
		let llmCallsPaused = 0;
		setTestProviderStreamFactory((model) => {
			llmCallsPaused++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "MUST NOT RUN" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		expect(
			(
				await signedFetch(uid, convPaused, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "paused-turn-1",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "run while paused",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convPaused, "error");
		expect(llmCallsPaused).toBe(0);
		const pausedMeta = await runInDurableObject(stubPaused, (_i, state) =>
			state.storage.sql
				.exec(`SELECT exec_paused, conv_min_epoch FROM host_meta WHERE singleton = 1`)
				.one() as { exec_paused: number; conv_min_epoch: number },
		);
		expect(pausedMeta.exec_paused).toBe(0);

		// Part B: exec_paused = 1 (from prior 503) + alarm() sees config.paused === true -> MUST NOT resume!
		// Even after paused flips back to false at botEpoch = 2, stale epoch-1 paused turn MUST NOT auto-resume!
		const convAlarm = "cc_p0_alarm_001";
		const stubAlarm = await initConv(uid, convAlarm, {
			ownerKind: "bot_persistent",
			botId: "bot_p0_alarm",
			botEpoch: 1,
			paused: false,
		});
		let llmCallsAlarm = 0;
		setTestProviderStreamFactory((model) => {
			llmCallsAlarm++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "MUST NOT RESUME" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		// Force transient 503 outage on first turn so DO legitimately enters exec_paused = 1
		await configureMockEdge({ configResponse: { status: 503, body: { error: "unavailable" } } });
		expect(
			(
				await signedFetch(uid, convAlarm, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "alarm-outage-1",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "outage then paused",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convAlarm, "paused");
		expect(llmCallsAlarm).toBe(0);

		// Now config returns 200 with paused: true, botEpoch: 2 -> alarm() MUST NOT resume!
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convAlarm,
					lifecycleState: "active",
					initNonce: `nonce-${convAlarm}`,
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convAlarm}`,
					dataAccessMode: "unrestricted",
					paused: true,
					ownerKind: "bot_persistent",
					botId: "bot_p0_alarm",
					botEpoch: 2,
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					tools: { memory: false, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
				},
			},
		});
		await runDurableObjectAlarm(stubAlarm);
		expect(llmCallsAlarm).toBe(0);
		const afterPausedAlarm = await runInDurableObject(stubAlarm, (_i, state) =>
			state.storage.sql
				.exec(`SELECT exec_paused, conv_min_epoch FROM host_meta WHERE singleton = 1`)
				.one() as { exec_paused: number; conv_min_epoch: number },
		);
		expect(afterPausedAlarm.exec_paused).toBe(1);
		expect(afterPausedAlarm.conv_min_epoch).toBe(2);

		// Resume Bot (paused: false, botEpoch: 2) -> alarm() clears exec_paused WITHOUT resurrecting stale epoch-1 turn!
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convAlarm,
					lifecycleState: "active",
					initNonce: `nonce-${convAlarm}`,
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convAlarm}`,
					dataAccessMode: "unrestricted",
					paused: false,
					ownerKind: "bot_persistent",
					botId: "bot_p0_alarm",
					botEpoch: 2,
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					tools: { memory: false, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
				},
			},
		});
		await runDurableObjectAlarm(stubAlarm);
		expect(llmCallsAlarm).toBe(0);

		// Part C: lifecycleState === "released" converges local sealed=1, released=1, adm.sealed=true without LLM calls!
		const convRel = "cc_p2_rel_conv1";
		const stubRel = await initConv(uid, convRel, {
			ownerKind: "bot_automated",
			botId: "bot_rel_cfg",
			botEpoch: 1,
		});
		await configureMockEdge({
			configResponse: {
				status: 200,
				body: {
					conversationId: convRel,
					lifecycleState: "released",
					initNonce: `nonce-${convRel}`,
					configRevision: 1,
					archiveEpoch: 1,
					sessionId: `sess-${convRel}`,
					dataAccessMode: "unrestricted",
					paused: false,
					ownerKind: "bot_automated",
					botId: "bot_rel_cfg",
					botEpoch: 1,
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					tools: { memory: false, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
				},
			},
		});
		let llmCallsRel = 0;
		setTestProviderStreamFactory((model) => {
			llmCallsRel++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "MUST NOT RUN" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		expect(
			(
				await signedFetch(uid, convRel, "POST", "/__internal/admit", {
					body: {
						producer: "pika_webhook",
						occurrenceId: "rel-cfg-1",
						kind: "webhook",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "should converge released",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convRel, "idle");
		expect(llmCallsRel).toBe(0);
		const relState = await runInDurableObject(stubRel, (_i, state) =>
			state.storage.sql
				.exec(`SELECT sealed, released FROM host_meta WHERE singleton = 1`)
				.one() as { sealed: number; released: number },
		);
		expect(relState).toEqual({ sealed: 1, released: 1 });
		const afterRelAdmit = await signedFetch(uid, convRel, "POST", "/__internal/admit", {
			body: {
				producer: "pika_webhook",
				occurrenceId: "rel-cfg-2",
				kind: "webhook",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "blocked by released",
			},
		});
		expect(afterRelAdmit.status).toBe(410);
	});

	it("P1 #3: wait_create generates tenant-unique deterministic occurrenceId across conversations/args while deduplicating identical retries", async () => {
		const seenIds: string[] = [];
		const makeHost = (conversationId: string, nowFn: () => number): CloudToolHost => {
			let mode: CloudDataAccessMode = "unrestricted";
			return {
				env: {
					...typedEnv,
					PIKA_EDGE: {
						fetch: async (_input: string, init?: RequestInit) => {
							const body = JSON.parse(String(init?.body ?? "{}")) as { occurrenceId?: string; requestId?: string };
							seenIds.push(body.occurrenceId ?? "");
							expect(body.requestId).toBeUndefined();
							return Response.json({ status: "active", wait: { waitId: "w_1" } });
						},
					} as unknown as Fetcher,
				},
				uid: "alice",
				conversationId,
				now: nowFn,
				getDataAccessMode: () => mode,
				setDataAccessMode: async (next) => {
					if (mode === "unrestricted") mode = next;
				},
				getToolsConfig: () => ({ memory: false, web: false, mcp: false, browser: false, nodes: true, waits: true }),
				getPinnedLanguage: () => null,
				getServiceBindingBudget: () => new ServiceBindingBudget(),
				getProjectedContextBytes: async () => 0,
				resolveMagpieCloud: async () => null,
				resolveRemoteMcpServers: async () => [],
				getOwnerKind: () => "human",
			};
		};

		let clock = 1_750_000_000_000;
		const runWait = async (convId: string, taskId: number, args: JsonObject) => {
			const tools = createCloudAgentTools(makeHost(convId, () => clock), async () => ({
				kind: "sleep",
				until: clock + 1000,
				signals: [],
				checkpoint: { budgetYields: 1 },
			}));
			const tool = tools.find((t) => t.name === "wait_create")!;
			const res = (await tool.execute(
				args,
				{ taskId, conversationId: 1, snapshot: async () => ({ run: { first: 1 } }) } as never,
				BACKGROUND_CONTEXT,
			)) as { isError?: boolean };
			expect(res.isError).toBeUndefined();
		};

		// Two conversations with identical taskId=1 and identical args -> distinct tenant-wide occurrenceIds!
		await runWait("cc_wait_conv_a", 1, { kind: "node_online", nodeId: "node_1", durationMs: 60_000 });
		await runWait("cc_wait_conv_b", 1, { kind: "node_online", nodeId: "node_1", durationMs: 60_000 });
		// Same conversation & same taskId=1 with different nodeId -> distinct occurrenceId!
		await runWait("cc_wait_conv_a", 1, { kind: "node_online", nodeId: "node_2", durationMs: 60_000 });
		// Identical retry of first call even 15s later -> EXACT same deterministic occurrenceId!
		clock += 15_000;
		await runWait("cc_wait_conv_a", 1, { kind: "node_online", nodeId: "node_1", durationMs: 60_000 });

		expect(seenIds).toHaveLength(4);
		expect(seenIds[0]).toMatch(/^wait:cc_wait_conv_a:1:[0-9a-f]{16}$/);
		expect(seenIds[1]).toMatch(/^wait:cc_wait_conv_b:1:[0-9a-f]{16}$/);
		expect(seenIds[0]).not.toBe(seenIds[1]);
		expect(seenIds[0]).not.toBe(seenIds[2]);
		expect(seenIds[3]).toBe(seenIds[0]);
	});

	it("P1 #6 & P2 #11: propagates targetDocId/targetRoom/triggerKind/argsHint across policy-decision & approvals, sends X-Pika-Docs-Max-Effect on approved Bot doc calls, and converges Bot fields on config sync", async () => {
		const uid = "alice";
		const convId = "cc_p1_ctx_prop1";
		const capturedDocHeaders: Array<Record<string, string>> = [];
		const fakeDocs = {
			fetch: async (_input: string, init?: RequestInit) => {
				const h: Record<string, string> = {};
				const raw = init?.headers as Record<string, string> | undefined;
				if (raw) {
					for (const [k, v] of Object.entries(raw)) h[k] = v;
				}
				capturedDocHeaders.push(h);
				return Response.json({ change: { summary: "edited" }, output: "" });
			},
		} as unknown as Fetcher;

		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_prop",
			projectId: "proj_prop",
			botEpoch: 1,
			toolEffects: { document_edit: "allow", agent_spawn: "ask" },
			docsService: fakeDocs,
		});
		await configureMockEdge({
			policyDecisionResponse: {
				status: 200,
				body: {
					effect: "ask",
					frozenPolicyTarget: {
						toolName: "document_edit",
						triggerKind: "owner_doc_batch",
						targetDocId: "doc_ctx",
						targetRoom: "eng-room",
						argsHint: { documentMode: "direct" },
						target: { docId: "doc_other", projectId: "proj_prop" },
					},
					targetSummary: "Direct edit on doc_other",
				},
			},
		});

		let step = 0;
		let docApprovalId = "";
		let spawnApprovalId = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("e1", "document_edit", {
								documentId: "doc_other",
								ops: [{ op: "replace", address: "a1", expected: "A", content: "B" }],
							}),
							toolCall("s1", "agent_spawn", { nodeId: "node_1", prompt: "deploy", execFloor: "propose_only" }),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (step === 2) {
					const results = ctx.messages.filter((m) => m.role === "toolResult");
					if (results[0]?.role === "toolResult" && results[0].content[0]?.type === "text") {
						docApprovalId = (JSON.parse(results[0].content[0].text) as { approvalId: string }).approvalId;
					}
					if (results[1]?.role === "toolResult" && results[1].content[0]?.type === "text") {
						spawnApprovalId = (JSON.parse(results[1].content[0].text) as { approvalId: string }).approvalId;
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Waiting on approvals" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Done" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_doc",
						occurrenceId: "ctx-prop-1",
						kind: "doc_batch",
						triggerKind: "owner_doc_batch",
						trustClass: "owner_trusted",
						projectId: "proj_prop",
						targetDocId: "doc_ctx",
						targetRoom: "eng-room",
						botEpoch: 1,
						text: "edit doc_other and spawn agent",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convId, "idle");

		// Verify PikaDO /policy-decision received contextDocId, targetDocId, targetRoom, triggerKind, argsHint!
		const reqs = await getMockEdgeRequests();
		const polReq = reqs.find((r) => r.url.includes("/__internal/cloud-conv/policy-decision"));
		expect(polReq).toBeDefined();
		expect(JSON.parse(polReq!.body)).toMatchObject({
			triggerKind: "owner_doc_batch",
			contextDocId: "doc_ctx",
			targetDocId: "doc_other",
			targetRoom: "eng-room",
			mode: "direct",
			argsHint: { documentMode: "direct" },
			target: { docId: "doc_other", projectId: "proj_prop" },
		});

		// Verify non-doc agent_spawn approval frozenPolicyTarget ALSO embeds triggerKind, contextDocId, targetRoom, argsHint!
		const spawnRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT frozen_policy_target_json FROM host_approvals WHERE approval_id = ?`, spawnApprovalId)
				.one() as { frozen_policy_target_json: string },
		);
		expect(JSON.parse(spawnRow.frozen_policy_target_json)).toMatchObject({
			toolName: "agent_spawn",
			triggerKind: "owner_doc_batch",
			contextDocId: "doc_ctx",
			targetDocId: "doc_ctx",
			targetRoom: "eng-room",
			argsHint: { execFloor: "propose_only" },
		});

		// Approve document_edit -> verify executeApprovedDocumentTool sends BOTH X-Pika-Docs-Actor AND X-Pika-Docs-Max-Effect!
		const docRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT frozen_policy_target_json FROM host_approvals WHERE approval_id = ?`, docApprovalId)
				.one() as { frozen_policy_target_json: string },
		);
		const approveDocResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: docApprovalId,
				snapshot: {
					approvalId: docApprovalId,
					frozenPolicyTarget: JSON.parse(docRow.frozen_policy_target_json),
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(approveDocResp.status).toBe(200);
		expect(capturedDocHeaders).toHaveLength(1);
		expect(capturedDocHeaders[0]?.["X-Pika-Docs-Actor"]).toBe("actor:bot:bot_prop");
		expect(capturedDocHeaders[0]?.["X-Pika-Docs-Max-Effect"]).toBe("allow");
		await waitForStatus(uid, convId, "idle");

		// Verify #convergeFromConfigUnlocked persists updated soulMd, toolEffects, allowedMemoryScopes on revision bump!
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
					dataAccessMode: "unrestricted",
					paused: false,
					ownerKind: "bot_persistent",
					botId: "bot_prop",
					botEpoch: 1,
					soulMd: "Updated soul v2",
					toolEffects: { document_read: "allow" },
					allowedMemoryScopes: ["bot:bot_prop", "project:proj_prop"],
					provider: MODEL_META.provider,
					model: MODEL_META.id,
					tools: { memory: false, web: false, mcp: false, browser: false },
					modelMeta: MODEL_META,
					magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
				},
			},
		});
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`UPDATE host_meta SET config_sync_pending = 1 WHERE singleton = 1`);
		});
		await runDurableObjectAlarm(stub);
		const syncedBotFields = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT soul_md, tool_effects_json, allowed_memory_scopes_json FROM host_meta WHERE singleton = 1`)
				.one() as { soul_md: string; tool_effects_json: string; allowed_memory_scopes_json: string },
		);
		expect(syncedBotFields.soul_md).toBe("Updated soul v2");
		expect(JSON.parse(syncedBotFields.tool_effects_json)).toEqual({ document_read: "allow" });
		expect(JSON.parse(syncedBotFields.allowed_memory_scopes_json)).toEqual(["bot:bot_prop", "project:proj_prop"]);
	});

	it("P1 #7: #requestToolApproval resolves true running turn epoch from submissionEpochs (NEVER upgrading epoch-1 turn to newer conv_min_epoch)", async () => {
		const uid = "alice";
		const convId = "cc_p1_sub_ep_01";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_ep7",
			botEpoch: 1,
			toolEffects: { agent_spawn: "ask" },
		});

		let turn1Started = false;
		let releaseTurn1 = false;
		let turn2Started = false;
		let releaseTurn2 = false;
		let callCount = 0;
		let seenThirdToolResults: unknown[] = [];
		setTestProviderStreamFactory((model, ctx, opts) => {
			callCount++;
			const current = callCount;
			const s = createAssistantMessageEventStream();
			if (current === 1) {
				turn1Started = true;
				let aborted = false;
				opts?.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				const poll = () => {
					if (aborted) return;
					if (releaseTurn1) {
						const msg = makeAssistant(model, [{ type: "text", text: "turn 1 done" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else if (current === 2) {
				// Queued epoch-1 turn starts! Wait until test nulls active_turn_bot_epoch & bumps conv_min_epoch=2!
				turn2Started = true;
				let aborted = false;
				opts?.signal?.addEventListener("abort", () => {
					aborted = true;
				});
				const poll = () => {
					if (aborted) return;
					if (releaseTurn2) {
						const msg = makeAssistant(
							model,
							[toolCall("c_ep1", "agent_spawn", { nodeId: "node_1", prompt: "stale epoch attempt" })],
							"toolUse",
						);
						s.push({ type: "done", reason: "toolUse", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				seenThirdToolResults = ctx.messages.filter((m) => m.role === "toolResult");
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "waiting for approval" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		// Admit turn 1 (epoch 1) and queue turn 2 (epoch 1)
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "ep7-t1",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "turn 1",
					},
				})
			).status,
		).toBe(200);
		await waitUntilFlag(() => turn1Started);
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "ep7-t2",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "queued epoch-1 turn 2",
					},
				})
			).status,
		).toBe(200);

		// Finish turn 1 -> queued turn 2 starts!
		releaseTurn1 = true;
		await waitUntilFlag(() => turn2Started);

		// Simulate active_turn_bot_epoch cleared AND conv_min_epoch advanced to 2 before tool call opens approval!
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`UPDATE host_meta SET active_turn_bot_epoch = NULL, conv_min_epoch = 2 WHERE singleton = 1`);
		});

		releaseTurn2 = true;
		await waitForStatus(uid, convId, "idle");
		expect(callCount).toBe(3);

		// #requestToolApproval resolved true running turn botEpoch = 1 from PikaAdmissionDoc.submissionEpochs
		// (NEVER upgrading to conv_min_epoch = 2!) -> openOrReuseApprovalTx refused it fail-closed with 0 rows opened!
		expect(JSON.stringify(seenThirdToolResults)).toContain("Cannot open approval for stale botEpoch 1 < convMinEpoch 2");
		const aprCount = await runInDurableObject(stub, (_i, state) =>
			(state.storage.sql.exec(`SELECT COUNT(*) AS c FROM host_approvals`).one() as { c: number }).c,
		);
		expect(aprCount).toBe(0);
	});

	it("P2 #8: crash between conversation.commit and host_internal_receipts mirror + Pause cutoff STILL deduplicates as admitted (never discarded_stale_epoch)", async () => {
		const uid = "alice";
		const convId = "cc_p2_crash_001";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_crash8",
			botEpoch: 1,
		});
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "ok" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const first = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "crash-win-1",
				contentDigest: "dig_crash_1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "admitted before crash",
			},
		});
		expect(first.status).toBe(200);
		const firstJson = (await first.json()) as { submissionId: string };
		await waitForStatus(uid, convId, "idle");

		// Simulate crash between conversation.commit() (PikaInternalReceiptDoc committed) and host_internal_receipts mirror!
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`DELETE FROM host_internal_receipts WHERE occurrence_id = 'crash-win-1'`);
		});

		// Pause cutoff advances conv_min_epoch to 2!
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/pause-cutoff", {
					body: { botId: "bot_crash8", abortEpoch: 2 },
				})
			).status,
		).toBe(200);

		// Retry of the already-admitted epoch-1 occurrence MUST hit PikaInternalReceiptDoc BEFORE stale-epoch fence!
		const retry = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "crash-win-1",
				contentDigest: "dig_crash_1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "admitted before crash",
			},
		});
		expect(retry.status).toBe(200);
		expect(await retry.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: true,
			discardedStaleEpoch: false,
			submissionId: firstJson.submissionId,
		});

		// Verify host_internal_receipts healed with outcome = 'admitted' (NOT 'discarded_stale_epoch')!
		const healed = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT outcome, submission_id FROM host_internal_receipts WHERE occurrence_id = 'crash-win-1'`)
				.one() as { outcome: string; submission_id: string },
		);
		expect(healed).toEqual({ outcome: "admitted", submission_id: firstJson.submissionId });
	});

	// =========================================================================
	// 8. Astra 6.3 Big-Issue Review Fixes (Findings #1–#5)
	// =========================================================================

	it("Astra 6.3 #1 (P0): enforces concrete Bot memory scope via /policy-decision (look_around denies user & allows bot:<id>; Reader denies user save; Proposer opens approval & executes with ownerApproved: true)", async () => {
		// Unit verification of parseBotMemoryScopeKey fail-closed parsing
		expect(parseBotMemoryScopeKey(undefined)).toEqual({ ok: true, value: { scopeKey: "user", memoryScope: "user" } });
		expect(parseBotMemoryScopeKey("user")).toEqual({ ok: true, value: { scopeKey: "user", memoryScope: "user" } });
		expect(parseBotMemoryScopeKey("bot:bot_la")).toEqual({
			ok: true,
			value: { scopeKey: "bot:bot_la", memoryScope: "bot", targetBotId: "bot_la" },
		});
		expect(parseBotMemoryScopeKey("project:proj_1")).toEqual({
			ok: true,
			value: { scopeKey: "project:proj_1", memoryScope: "project", targetProjectId: "proj_1" },
		});
		expect(parseBotMemoryScopeKey("room:ops")).toEqual({
			ok: true,
			value: { scopeKey: "room:ops", memoryScope: "room", targetRoomName: "ops" },
		});
		for (const bad of ["bot:", "project:", "room:", "global:all", "unknown_scope", 123, "bot:has space"]) {
			expect(parseBotMemoryScopeKey(bad).ok).toBe(false);
		}

		const uid = "alice";

		// Part A: look_around Bot — memory_read on "user" denied (0 user memory hits), cross-bot & bogus scopes fail closed,
		// while memory_read on "bot:<botId>" succeeds with scopeKey/triggerKind/targetRoom forwarded!
		const convLa = "cc_mem_scope_la";
		await initConv(uid, convLa, {
			ownerKind: "bot_persistent",
			botId: "bot_la",
			botEpoch: 1,
			toolEffects: { memory_read: "deny", memory_save: "deny" },
			allowedMemoryScopes: ["bot:bot_la"],
		});
		await configureMockEdge({
			policyDecisionResponses: [
				{ status: 200, body: { effect: "deny", reason: "look_around_denies_user_memory" } },
				{ status: 200, body: { effect: "allow" } },
			],
			memoryReadResponse: {
				status: 200,
				body: { notes: [{ id: "bn1", scope: "bot:bot_la", title: "Bot Note", body: "internal note" }] },
			},
		});

		let laStep = 0;
		const laResults: Array<{ isError: boolean; text: string }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				laStep++;
				if (laStep === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("mr_user", "memory_read", {}),
							toolCall("mr_other", "memory_read", { scopeKey: "bot:bot_other" }),
							toolCall("mr_bad", "memory_read", { scopeKey: "global:leak" }),
							toolCall("mr_self", "memory_read", { scopeKey: "bot:bot_la", query: "status" }),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					for (const m of ctx.messages) {
						if (m.role === "toolResult" && m.content[0]?.type === "text") {
							laResults.push({ isError: m.isError, text: m.content[0].text });
						}
					}
					const msg = makeAssistant(model, [{ type: "text", text: "checked memory" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(
				await signedFetch(uid, convLa, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "la-mem-1",
						kind: "schedule",
						triggerKind: "look_around",
						trustClass: "owner_trusted",
						targetRoom: "ops-room",
						botEpoch: 1,
						text: "check memory scopes",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convLa, "idle");

		expect(laResults).toHaveLength(4);
		expect(laResults[0]).toMatchObject({ isError: true });
		expect(laResults[0]!.text).toContain("policy_denied");
		expect(laResults[1]).toMatchObject({ isError: true });
		expect(laResults[1]!.text).toContain("policy_denied");
		expect(laResults[2]).toMatchObject({ isError: true });
		expect(laResults[2]!.text).toContain("invalid_scope_key");
		expect(laResults[3]).toMatchObject({ isError: false });
		expect(laResults[3]!.text).toContain("bot:bot_la");

		const laEdgeReqs = await getMockEdgeRequests();
		const laPolReqs = laEdgeReqs
			.filter((r) => r.url.includes("/__internal/cloud-conv/policy-decision"))
			.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		expect(laPolReqs).toHaveLength(2);
		expect(laPolReqs[0]).toMatchObject({
			toolName: "memory_read",
			triggerKind: "look_around",
			targetRoom: "ops-room",
			argsHint: { memoryScope: "user" },
		});
		expect(laPolReqs[1]).toMatchObject({
			toolName: "memory_read",
			triggerKind: "look_around",
			targetRoom: "ops-room",
			argsHint: { memoryScope: "bot" },
		});
		const laMemReqs = laEdgeReqs.filter((r) => r.url.includes("/__internal/cloud-conv/memory"));
		expect(laMemReqs).toHaveLength(1);
		const laMemUrl = new URL(laMemReqs[0]!.url);
		expect(laMemUrl.searchParams.get("scopeKey")).toBe("bot:bot_la");
		expect(laMemUrl.searchParams.get("triggerKind")).toBe("look_around");
		expect(laMemUrl.searchParams.get("targetRoom")).toBe("ops-room");
		expect(laMemUrl.searchParams.get("query")).toBe("status");

		// Part B: Reader Bot — memory_save on "user" is denied (0 user writes), while memory_save on "bot:<botId>" succeeds with botScopeKey!
		await resetMockEdge();
		const convReader = "cc_mem_scope_rd";
		await initConv(uid, convReader, {
			ownerKind: "bot_persistent",
			botId: "bot_reader",
			botEpoch: 1,
			toolEffects: { memory_read: "allow", memory_save: "deny" },
			allowedMemoryScopes: ["bot:bot_reader"],
		});
		await configureMockEdge({
			policyDecisionResponses: [
				{ status: 200, body: { effect: "deny", reason: "reader_denies_user_save" } },
				{ status: 200, body: { effect: "allow" } },
			],
			memorySaveResponse: { status: 200, body: { noteId: "bn_saved_1", created: true } },
		});

		let rdStep = 0;
		const rdResults: Array<{ isError: boolean; text: string }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				rdStep++;
				if (rdStep === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("ms_user", "memory_save", { title: "User Note", body: "blocked" }),
							toolCall("ms_bot", "memory_save", {
								title: "Bot Note",
								body: "allowed",
								scopeKey: "bot:bot_reader",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					for (const m of ctx.messages) {
						if (m.role === "toolResult" && m.content[0]?.type === "text") {
							rdResults.push({ isError: m.isError, text: m.content[0].text });
						}
					}
					const msg = makeAssistant(model, [{ type: "text", text: "reader save done" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(
				await signedFetch(uid, convReader, "POST", "/__internal/admit", {
					body: {
						producer: "pika_chat",
						occurrenceId: "rd-mem-1",
						kind: "user_chat",
						triggerKind: "owner_chat",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "try saving memory",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convReader, "idle");

		expect(rdResults).toHaveLength(2);
		expect(rdResults[0]).toMatchObject({ isError: true });
		expect(rdResults[0]!.text).toContain("policy_denied");
		expect(rdResults[1]).toMatchObject({ isError: false });
		expect(rdResults[1]!.text).toContain("bn_saved_1");

		const rdEdgeReqs = await getMockEdgeRequests();
		const rdMemSaves = rdEdgeReqs.filter(
			(r) => r.method === "POST" && r.url.includes("/__internal/cloud-conv/memory"),
		);
		expect(rdMemSaves).toHaveLength(1);
		const rdSaveBody = JSON.parse(rdMemSaves[0]!.body) as Record<string, unknown>;
		expect(rdSaveBody).toMatchObject({
			conversationId: convReader,
			title: "Bot Note",
			body: "allowed",
			botScopeKey: "bot:bot_reader",
			triggerKind: "owner_chat",
		});
		expect(rdSaveBody.scopeKey).toBeUndefined();

		// Part C: Proposer Bot — memory_save on "user" opens non-parked host_approvals (waiting_for_owner),
		// and on owner approval executes POST /__internal/cloud-conv/memory with botScopeKey: "user" & ownerApproved: true!
		await resetMockEdge();
		const convProp = "cc_mem_scope_pr";
		const stubProp = await initConv(uid, convProp, {
			ownerKind: "bot_persistent",
			botId: "bot_proposer",
			botEpoch: 1,
			toolEffects: { memory_read: "allow", memory_save: "ask" },
			allowedMemoryScopes: ["bot:bot_proposer", "user"],
		});
		await configureMockEdge({
			policyDecisionResponse: {
				status: 200,
				body: { effect: "ask", targetSummary: "Save user memory note" },
			},
			memorySaveResponse: { status: 200, body: { noteId: "un_approved_1", created: true } },
		});

		let prStep = 0;
		let prToolOut = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				prStep++;
				if (prStep === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("ms_prop", "memory_save", {
								title: "Preference",
								body: "Prefer concise summaries",
								scopeKey: "user",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (prStep === 2) {
					const tr = ctx.messages.find((m) => m.role === "toolResult");
					if (tr?.role === "toolResult" && tr.content[0]?.type === "text") {
						prToolOut = tr.content[0].text;
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Waiting on owner approval." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "User memory note saved." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		expect(
			(
				await signedFetch(uid, convProp, "POST", "/__internal/admit", {
					body: {
						producer: "pika_chat",
						occurrenceId: "prop-mem-1",
						kind: "user_chat",
						triggerKind: "owner_chat",
						trustClass: "owner_trusted",
						targetRoom: "dev-room",
						botEpoch: 1,
						text: "remember my preference",
					},
				})
			).status,
		).toBe(200);
		const stProp = await waitForStatus(uid, convProp, "idle");
		expect(stProp.pendingApprovalsCount).toBe(1);

		const parsedPropOut = JSON.parse(prToolOut) as { status: string; approvalId: string; expiresAt: number };
		expect(parsedPropOut.status).toBe("waiting_for_owner");

		// Zero /memory calls before owner approval!
		const preApproveReqs = await getMockEdgeRequests();
		expect(preApproveReqs.some((r) => r.url.includes("/__internal/cloud-conv/memory"))).toBe(false);

		// Verify frozenPolicyTarget carries scopeKey, triggerKind, targetRoom, argsHint: { memoryScope: "user" }
		const propRow = await runInDurableObject(stubProp, (_i, state) =>
			state.storage.sql
				.exec(`SELECT frozen_policy_target_json FROM host_approvals WHERE approval_id = ?`, parsedPropOut.approvalId)
				.one() as { frozen_policy_target_json: string },
		);
		const propFrozen = JSON.parse(propRow.frozen_policy_target_json) as Record<string, unknown>;
		expect(propFrozen).toMatchObject({
			toolName: "memory_save",
			triggerKind: "owner_chat",
			scopeKey: "user",
			targetRoom: "dev-room",
			argsHint: { memoryScope: "user" },
		});

		// Owner approves -> executes POST /__internal/cloud-conv/memory with ownerApproved: true & botScopeKey: "user"!
		const approvePropResp = await signedFetch(uid, convProp, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: parsedPropOut.approvalId,
				snapshot: {
					approvalId: parsedPropOut.approvalId,
					frozenPolicyTarget: propFrozen,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(approvePropResp.status).toBe(200);
		expect(await approvePropResp.json()).toMatchObject({ ok: true, state: "completed", externalReceipt: true });
		await waitForStatus(uid, convProp, "idle");

		const postApproveReqs = await getMockEdgeRequests();
		const approvedSaveReq = postApproveReqs.find(
			(r) => r.method === "POST" && r.url.includes("/__internal/cloud-conv/memory"),
		);
		expect(approvedSaveReq).toBeDefined();
		const approvedSaveBody = JSON.parse(approvedSaveReq!.body) as Record<string, unknown>;
		expect(approvedSaveBody).toMatchObject({
			conversationId: convProp,
			taskId: parsedPropOut.approvalId,
			title: "Preference",
			body: "Prefer concise summaries",
			botScopeKey: "user",
			triggerKind: "owner_chat",
			targetRoom: "dev-room",
			ownerApproved: true,
		});
		expect(approvedSaveBody.scopeKey).toBeUndefined();
	});

	it("Astra 6.3 #2 (P1): atomic Pause cutoff check inside Pi admission TX prevents post-ACK epoch-1 commit even when pre-check passed with stale hostConvMinEpoch = 1", async () => {
		const uid = "alice";

		// Verify /__internal/init initializes PikaAdmissionDoc.convMinEpoch = Math.max(1, initialConvMinEpoch)
		const convInitEp = "cc_init_minep_4";
		const stubInitEp = await initConv(uid, convInitEp, {
			ownerKind: "bot_persistent",
			botId: "bot_init_ep",
			botEpoch: 4,
		});
		const initAdmEpoch = await runInDurableObject(stubInitEp, (_i, state) => {
			const doc = state.storage.sql
				.exec(
					`SELECT r.content FROM pi_document_revisions r
					 JOIN pi_documents d ON d.id = r.document_id
					 WHERE d.kind = 'pika.admission' ORDER BY r.seq DESC LIMIT 1`,
				)
				.one() as { content: string };
			return (JSON.parse(doc.content) as { convMinEpoch?: number }).convMinEpoch;
		});
		expect(initAdmEpoch).toBe(4);

		// Race test: admission passes pre-check with hostConvMinEpoch = 1, pauses right before admitInternalAtomically,
		// pause-cutoff(abortEpoch = 2) commits adm.convMinEpoch = 2 & returns acked: true, then admission TX runs!
		const convRace = "cc_cutoff_race1";
		const stubRace = await initConv(uid, convRace, {
			ownerKind: "bot_persistent",
			botId: "bot_race",
			botEpoch: 1,
		});

		let llmCalls = 0;
		setTestProviderStreamFactory((model) => {
			llmCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "MUST NOT RUN" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// Pause admission inside DO's own I/O context for 150ms right after pre-check (holding stale meta.conv_min_epoch = 1!)
		await runInDurableObject(stubRace, (instance: ConversationDO) => {
			instance._configureForTest({
				onBeforeInternalAdmitCommitForTest: async () => {
					await new Promise((r) => setTimeout(r, 150));
				},
			});
		});

		// 1. Start epoch-1 admission (passes pre-check while conv_min_epoch === 1, then sleeps before admitInternalAtomically)
		const racingAdmitPromise = signedFetch(uid, convRace, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "race-ep1-post-ack",
				contentDigest: "dig_race_1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "must be discarded atomically inside Pi TX",
			},
		});

		// Wait briefly so racing admission has passed pre-check and is suspended before commit
		await new Promise((r) => setTimeout(r, 30));

		// 2. Concurrent pause-cutoff(abortEpoch = 2) commits adm.convMinEpoch = 2 and returns acked: true!
		const cutoffResp = await signedFetch(uid, convRace, "POST", "/__internal/pause-cutoff", {
			body: { botId: "bot_race", abortEpoch: 2 },
		});
		expect(cutoffResp.status).toBe(200);
		expect(await cutoffResp.json()).toMatchObject({
			ok: true,
			acked: true,
			convMinEpoch: 2,
			abortEpoch: 2,
		});

		// 3. Racing epoch-1 admission resumes with stale hostConvMinEpoch = 1 -> Pi TX atomically sees adm.convMinEpoch === 2!
		const racingAdmitResp = await racingAdmitPromise;
		expect(racingAdmitResp.status).toBe(200);
		expect(await racingAdmitResp.json()).toMatchObject({
			ok: true,
			admitted: false,
			deduplicated: false,
			submissionId: null,
			queued: false,
			discardedStaleEpoch: true,
			convMinEpoch: 2,
		});

		// 4. Verify ZERO inbox enqueue, ZERO LLM runs, durable discarded_stale_epoch receipt in host_internal_receipts!
		expect(llmCalls).toBe(0);
		const receiptRow = await runInDurableObject(stubRace, (_i, state) =>
			state.storage.sql
				.exec(`SELECT outcome, submission_id FROM host_internal_receipts WHERE occurrence_id = 'race-ep1-post-ack'`)
				.one() as { outcome: string; submission_id: string | null },
		);
		expect(receiptRow).toEqual({ outcome: "discarded_stale_epoch", submission_id: null });
		const stRace = (await (await signedFetch(uid, convRace, "GET", "/status")).json()) as {
			inboxCount: number;
			status: string;
		};
		expect(stRace.inboxCount).toBe(0);
		expect(stRace.status).toBe("idle");

		// 5. Replaying same occurrence deduplicates cleanly as discardedStaleEpoch: true
		await runInDurableObject(stubRace, (instance: ConversationDO) => {
			instance._configureForTest({ onBeforeInternalAdmitCommitForTest: null });
		});
		const replayRace = await signedFetch(uid, convRace, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "race-ep1-post-ack",
				contentDigest: "dig_race_1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "must be discarded atomically inside Pi TX",
			},
		});
		expect(replayRace.status).toBe(200);
		expect(await replayRace.json()).toMatchObject({
			ok: true,
			admitted: false,
			deduplicated: true,
			discardedStaleEpoch: true,
			submissionId: null,
		});
		expect(llmCalls).toBe(0);
	});

	it("Astra 6.3 #3 (P1): wait_create freezes issuing triggerKind/targetDocId/targetRoom/botEpoch during look_around, and wait_fired carrying look_around + toolEffects stays strictly bounded", async () => {
		const uid = "alice";
		const convId = "cc_wait_freeze1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_wait_la",
			botEpoch: 3,
			toolEffects: { wait_create: "allow", agent_spawn: "allow", memory_read: "allow" },
		});
		await configureMockEdge({
			waitResponse: { status: 200, body: { ok: true, waitId: "wait_la_1", status: "active" } },
			policyDecisionResponse: {
				status: 200,
				body: { effect: "deny", reason: "look_around_denies_user_memory" },
			},
		});

		let step = 0;
		const firedResults: Array<{ isError: boolean; text: string }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					// Turn 1 (look_around): register a wait
					const msg = makeAssistant(
						model,
						[toolCall("w1", "wait_create", { kind: "timer", durationMs: 60_000, reason: "recheck doc" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (step === 2) {
					const msg = makeAssistant(model, [{ type: "text", text: "Wait registered." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				} else if (step === 3) {
					// Turn 2 (wait_fired with look_around + restricted toolEffects): attempt privileged user memory_read & agent_spawn
					const msg = makeAssistant(
						model,
						[
							toolCall("mr_la", "memory_read", {}),
							toolCall("sp_la", "agent_spawn", { nodeId: "node_1", prompt: "escalate" }),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					for (const m of ctx.messages) {
						if (m.role === "toolResult" && m.content[0]?.type === "text") {
							firedResults.push({ isError: m.isError, text: m.content[0].text });
						}
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Bounded look_around wait completed." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		// 1. Admit look_around turn with explicit targetDocId, targetRoom, botEpoch = 3
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "la-wait-create-1",
						kind: "schedule",
						triggerKind: "look_around",
						trustClass: "owner_trusted",
						targetDocId: "doc_watch_1",
						targetRoom: "alerts-room",
						botEpoch: 3,
						toolEffects: {
							wait_create: "allow",
							memory_read: "deny",
							memory_save: "deny",
							document_edit: "deny",
							agent_spawn: "deny",
						},
						allowedMemoryScopes: ["bot:bot_wait_la"],
						text: "schedule a recheck wait",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convId, "idle");

		// Verify /__internal/cloud-conv/waits create payload froze triggerKind, targetDocId, targetRoom, and botEpoch!
		const reqsAfterCreate = await getMockEdgeRequests();
		const waitCreateReq = reqsAfterCreate.find((r) => r.url.includes("/__internal/cloud-conv/waits"));
		expect(waitCreateReq).toBeDefined();
		const waitBody = JSON.parse(waitCreateReq!.body) as Record<string, unknown>;
		expect(waitBody).toMatchObject({
			action: "create",
			conversationId: convId,
			botId: "bot_wait_la",
			triggerKind: "look_around",
			targetDocId: "doc_watch_1",
			targetRoom: "alerts-room",
			botEpoch: 3,
			kind: "timer",
		});
		expect(waitBody.requestId).toBeUndefined();

		// 2. Subsequent wait_fired admission carrying look_around + look_around-bounded toolEffects keeps turn strictly bounded!
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_control",
						occurrenceId: "wait-fired-la-1",
						kind: "wait_fired",
						triggerKind: "look_around",
						trustClass: "owner_trusted",
						targetDocId: "doc_watch_1",
						targetRoom: "alerts-room",
						botEpoch: 3,
						toolEffects: {
							memory_read: "deny",
							memory_save: "deny",
							document_edit: "deny",
							agent_spawn: "deny",
						},
						allowedMemoryScopes: ["bot:bot_wait_la"],
						text: "wait fired: recheck doc",
					},
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convId, "idle");

		// Verify policy-decision saw triggerKind: "look_around", contextDocId, targetRoom AND ZERO privileged memory/cloud-agent calls!
		const allReqs = await getMockEdgeRequests();
		const polReq = allReqs.find((r) => r.url.includes("/__internal/cloud-conv/policy-decision"));
		expect(polReq).toBeDefined();
		expect(JSON.parse(polReq!.body)).toMatchObject({
			toolName: "memory_read",
			triggerKind: "look_around",
			contextDocId: "doc_watch_1",
			targetRoom: "alerts-room",
			argsHint: { memoryScope: "user" },
		});
		expect(allReqs.some((r) => r.url.includes("/__internal/cloud-conv/memory"))).toBe(false);
		expect(allReqs.some((r) => r.url.includes("/__internal/cloud-agent"))).toBe(false);
		expect(firedResults.some((r) => r.isError && r.text.includes("policy_denied"))).toBe(true);

		const metaRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT active_trigger_kind, active_target_doc_id, active_target_room FROM host_meta WHERE singleton = 1`)
				.one() as {
				active_trigger_kind: string;
				active_target_doc_id: string;
				active_target_room: string;
			},
		);
		expect(metaRow).toEqual({
			active_trigger_kind: "look_around",
			active_target_doc_id: "doc_watch_1",
			active_target_room: "alerts-room",
		});
	});

	it("Astra 6.3 #4 (P1): persists result_delivery_pending = 1 on 429 inbox_full, blocks release with approvals_result_delivery_pending, retries durably after drain/alarm, and releases cleanly once delivered", async () => {
		const uid = "alice";
		const convId = "cc_apr_deliv_01";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_automated",
			botId: "bot_apr_deliv",
			botEpoch: 1,
			toolEffects: { agent_spawn: "ask" },
		});

		let run1Started = false;
		let releaseRun1 = false;
		let turnCount = 0;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			turnCount++;
			const cur = turnCount;
			const s = createAssistantMessageEventStream();
			if (cur === 1) {
				run1Started = true;
				let aborted = false;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						const msg = makeAssistant(model, [], "aborted");
						s.push({ type: "error", reason: "aborted", error: msg });
						s.end(msg);
					},
					{ once: true },
				);
				const poll = () => {
					if (aborted) return;
					if (releaseRun1) {
						const msg = makeAssistant(model, [{ type: "text", text: "run 1 finished" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: `turn ${cur} finished` }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({
				onExecuteApprovedToolForTest: async () => ({
					externalReceipt: true,
					result: { spawnedAgentId: "ag_deliv_1" },
				}),
			});
		});

		// 1. Start Turn 1 and fill inbox completely (8/8 items -> next admit hits 429 inbox_full!)
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_webhook",
						occurrenceId: "deliv-active-0",
						kind: "webhook",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "start active run",
					},
				})
			).status,
		).toBe(200);
		await waitUntilFlag(() => run1Started);

		for (let i = 1; i <= 8; i++) {
			expect(
				(
					await signedFetch(uid, convId, "POST", "/__internal/admit", {
						body: {
							producer: "pika_room",
							occurrenceId: `deliv-q-${i}`,
							kind: "room_mention",
							triggerKind: "room_mention_owner",
							trustClass: "owner_trusted",
							botEpoch: 1,
							text: `queued ${i}`,
						},
					})
				).status,
			).toBe(200);
		}

		// 2. Seed open approval and settle it via owner approval while inbox is FULL (429 inbox_full)!
		const nowMs = Date.now();
		const target = { toolName: "agent_spawn", triggerKind: "owner_schedule", nodeId: "node_1" };
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending, last_result_json, created_at, updated_at
				) VALUES ('apr_full_1', 'ik_full_1', 'agent_spawn', '{}', ?, 'Spawn', 'safe', 1, 'open', ?, 0, 0, 1, 0, 0, NULL, ?, ?)`,
				JSON.stringify(target),
				nowMs + APPROVAL_DEFAULT_TTL_MS,
				nowMs,
				nowMs,
			);
		});

		const approveResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_full_1",
				snapshot: {
					approvalId: "apr_full_1",
					frozenPolicyTarget: target,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(approveResp.status).toBe(200);
		expect(await approveResp.json()).toMatchObject({ ok: true, state: "completed", externalReceipt: true });

		// 3. Verify result_delivery_pending = 1, ZERO pika_approval receipt yet, and release rejects with approvals_result_delivery_pending!
		const pendingRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT state, result_delivery_pending FROM host_approvals WHERE approval_id = 'apr_full_1'`)
				.one() as { state: string; result_delivery_pending: number },
		);
		expect(pendingRow).toEqual({ state: "completed", result_delivery_pending: 1 });

		const receiptBeforeDrain = await runInDurableObject(stub, (_i, state) =>
			(
				state.storage.sql
					.exec(
						`SELECT COUNT(*) AS c FROM host_internal_receipts WHERE producer = 'pika_approval' AND occurrence_id = 'approval:apr_full_1:completed'`,
					)
					.one() as { c: number }
			).c,
		);
		expect(receiptBeforeDrain).toBe(0);

		const relWhilePending = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(relWhilePending.status).toBe(409);
		const relPendingBody = (await relWhilePending.json()) as { error: string; reasons: string[] };
		expect(relPendingBody.error).toBe("release_not_idle");
		expect(relPendingBody.reasons).toContain("approvals_result_delivery_pending");

		// 4. Drain inbox & trigger retry/alarm -> durable pika_approval receipt commits & result_delivery_pending clears to 0!
		releaseRun1 = true;
		await waitForStatus(uid, convId, "idle");
		await runDurableObjectAlarm(stub);
		await waitForStatus(uid, convId, "idle");
		await runDurableObjectAlarm(stub);

		const afterDrainRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT state, result_delivery_pending FROM host_approvals WHERE approval_id = 'apr_full_1'`)
				.one() as { state: string; result_delivery_pending: number },
		);
		expect(afterDrainRow).toEqual({ state: "completed", result_delivery_pending: 0 });

		const committedReceipt = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(
					`SELECT outcome, submission_id FROM host_internal_receipts WHERE producer = 'pika_approval' AND occurrence_id = 'approval:apr_full_1:completed'`,
				)
				.one() as { outcome: string; submission_id: string | null },
		);
		expect(committedReceipt.outcome).toBe("admitted");
		expect(committedReceipt.submission_id).toBeTruthy();

		// 5. Once approval-result turn finishes and outbox drains, POST /__internal/release succeeds!
		const relOk = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(relOk.status).toBe(200);
		expect(await relOk.json()).toMatchObject({ ok: true, frozenForRelease: true });

		// 6. Isolated idle check: prove result_delivery_pending = 1 ALONE blocks release even with 0 active tasks, 0 inbox, 0 outbox, 0 dirty proj!
		const convIso = "cc_apr_deliv_02";
		const stubIso = await initConv(uid, convIso, {
			ownerKind: "bot_automated",
			botId: "bot_apr_deliv",
			botEpoch: 1,
		});
		await runInDurableObject(stubIso, (_i, state) => {
			state.storage.sql.exec(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending, last_result_json, created_at, updated_at
				) VALUES ('apr_iso_1', 'ik_iso_1', 'agent_spawn', '{}', ?, 'Spawn', 'safe', 1, 'denied', ?, 0, 0, 2, 0, 1, '{"status":"denied"}', ?, ?)`,
				JSON.stringify(target),
				nowMs + APPROVAL_DEFAULT_TTL_MS,
				nowMs,
				nowMs,
			);
		});
		const relIsoBlocked = await signedFetch(uid, convIso, "POST", "/__internal/release");
		expect(relIsoBlocked.status).toBe(409);
		expect(await relIsoBlocked.json()).toMatchObject({
			error: "release_not_idle",
			reasons: ["approvals_result_delivery_pending"],
		});
		// Alarm flushes pending delivery -> turn completes -> drain outbox -> release succeeds!
		await runDurableObjectAlarm(stubIso);
		await waitForStatus(uid, convIso, "idle");
		await runDurableObjectAlarm(stubIso);
		const isoAfter = await runInDurableObject(stubIso, (_i, state) =>
			state.storage.sql
				.exec(`SELECT result_delivery_pending FROM host_approvals WHERE approval_id = 'apr_iso_1'`)
				.one() as { result_delivery_pending: number },
		);
		expect(isoAfter.result_delivery_pending).toBe(0);
		expect((await signedFetch(uid, convIso, "POST", "/__internal/release")).status).toBe(200);
	});

	it("Astra 6.3 #5 (P1): POST /__internal/release rejects BOTH human and bot_persistent conversations with 409 release_requires_bot_automated without setting sealed or released", async () => {
		const uid = "alice";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "still usable" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// Case 1: Human conversation rejected without mutating host_meta or PikaAdmissionDoc.sealed!
		const convHuman = "cc_rel_human_no";
		const stubHuman = await initConv(uid, convHuman, { ownerKind: "human" });
		const relHuman = await signedFetch(uid, convHuman, "POST", "/__internal/release");
		expect(relHuman.status).toBe(409);
		expect(await relHuman.json()).toMatchObject({
			error: "release_requires_bot_automated",
			ownerKind: "human",
		});
		const humanState = await runInDurableObject(stubHuman, (_i, state) => {
			const meta = state.storage.sql
				.exec(`SELECT sealed, released FROM host_meta WHERE singleton = 1`)
				.one() as { sealed: number; released: number };
			const doc = state.storage.sql
				.exec(
					`SELECT r.content FROM pi_document_revisions r
					 JOIN pi_documents d ON d.id = r.document_id
					 WHERE d.kind = 'pika.admission' ORDER BY r.seq DESC LIMIT 1`,
				)
				.one() as { content: string };
			return { meta, admSealed: (JSON.parse(doc.content) as { sealed: boolean }).sealed };
		});
		expect(humanState).toEqual({ meta: { sealed: 0, released: 0 }, admSealed: false });
		// Still accepts messages cleanly!
		expect(
			(await signedFetch(uid, convHuman, "POST", "/messages", { body: { requestId: "still-open-h", text: "hi" } }))
				.status,
		).toBe(202);
		await waitForStatus(uid, convHuman, "idle");

		// Case 2: bot_persistent conversation rejected without mutating host_meta or PikaAdmissionDoc.sealed!
		const convPersist = "cc_rel_botp_no1";
		const stubPersist = await initConv(uid, convPersist, {
			ownerKind: "bot_persistent",
			botId: "bot_persist_norel",
			botEpoch: 1,
		});
		const relPersist = await signedFetch(uid, convPersist, "POST", "/__internal/release");
		expect(relPersist.status).toBe(409);
		expect(await relPersist.json()).toMatchObject({
			error: "release_requires_bot_automated",
			ownerKind: "bot_persistent",
		});
		const persistState = await runInDurableObject(stubPersist, (_i, state) => {
			const meta = state.storage.sql
				.exec(`SELECT sealed, released FROM host_meta WHERE singleton = 1`)
				.one() as { sealed: number; released: number };
			const doc = state.storage.sql
				.exec(
					`SELECT r.content FROM pi_document_revisions r
					 JOIN pi_documents d ON d.id = r.document_id
					 WHERE d.kind = 'pika.admission' ORDER BY r.seq DESC LIMIT 1`,
				)
				.one() as { content: string };
			return { meta, admSealed: (JSON.parse(doc.content) as { sealed: boolean }).sealed };
		});
		expect(persistState).toEqual({ meta: { sealed: 0, released: 0 }, admSealed: false });
		// Still admits internal Bot turns cleanly!
		const admitAfter = await signedFetch(uid, convPersist, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "still-open-bp",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "still active",
			},
		});
		expect(admitAfter.status).toBe(200);
		expect(await admitAfter.json()).toMatchObject({ ok: true, admitted: true });
		await waitForStatus(uid, convPersist, "idle");
	});

	it("P1-1: first-turn owner_doc_batch selects the full 23-tool Proposer set under separated 4,096 persona / 12,288 schema budgets while oversized stored SOUL >4,096 tokens still fails 400 prompt_budget_exceeded", async () => {
		const uid = "alice";
		const fakeDocs = {
			fetch: async () => Response.json({ items: [] }),
		} as unknown as Fetcher;

		// All 23 default Proposer × OwnerDocBatch tools registered in pika-conv (10 DOCUMENT_TOOLS + 13 non-doc tools = ~17,007 B > 12,288 B!)
		const DEFAULT_PROPOSER_23_TOOL_EFFECTS: Record<string, PolicyEffect> = {
			document_list: "allow",
			document_create: "allow",
			document_read: "allow",
			document_links: "allow",
			document_picture: "allow",
			document_output: "allow",
			document_comments: "allow",
			document_reply: "allow",
			document_edit: "allow",
			document_script: "allow",
			memory_read: "allow",
			memory_save: "allow",
			mcp__magpie_web_search__web_search: "allow",
			cloud_mcp_list_tools: "allow",
			cloud_mcp_call: "ask",
			node_list: "allow",
			wait_create: "allow",
			wait_cancel: "allow",
			worktree_create: "allow",
			agent_spawn: "allow",
			agent_send: "allow",
			agent_status: "allow",
			agent_stop: "allow",
		};

		const seenToolNamesByRun: string[][] = [];
		const seenUserPrompts: string[] = [];
		setTestProviderStreamFactory((model, ctx) => {
			const sysMsgs = ctx.messages.filter((m) => m.role === "system");
			const addedTools = sysMsgs.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []));
			seenToolNamesByRun.push(addedTools.map((t) => t.name).sort());
			const firstUser = ctx.messages.find((m) => m.role === "user");
			if (firstUser?.role === "user") {
				const text =
					typeof firstUser.content === "string"
						? firstUser.content
						: firstUser.content
								.filter((b) => b.type === "text")
								.map((b) => (b.type === "text" ? b.text : ""))
								.join("\n");
				seenUserPrompts.push(text);
			}
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Reviewed document batch." }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const all23ToolNames = Object.keys(DEFAULT_PROPOSER_23_TOOL_EFFECTS).sort();
		expect(all23ToolNames.length).toBe(23);

		// Case 1: all 23 Proposer tools + compact SOUL.md + pinnedMemory -> separated schema ceiling
		// (23 tools ≈ 17 KB ≈ 5.7K est. tokens <= 12,288) and persona budget both fit, so the full
		// explicit 23-tool set is selected (no obsolete 4,096-token tool-schema narrowing).
		const convStage1 = "cc_p1_doc_stg1";
		await initConv(uid, convStage1, {
			ownerKind: "bot_persistent",
			botId: "bot_proposer_1",
			botEpoch: 1,
			soulMd: "You are a careful technical editor reviewing document comments.",
			toolEffects: DEFAULT_PROPOSER_23_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		const admitStage1 = await signedFetch(uid, convStage1, "POST", "/__internal/admit", {
			body: {
				producer: "doc_batch",
				occurrenceId: "doc-batch-stage1-1",
				kind: "doc_batch",
				triggerKind: "owner_doc_batch",
				trustClass: "owner_trusted",
				targetDocId: "doc_stage1",
				botEpoch: 1,
				pinnedMemory: "Prefer concise bullet summaries.",
				text: "Please address the 2 new comments on doc_stage1.",
			},
		});
		expect(admitStage1.status).toBe(200);
		expect(await admitStage1.json()).toMatchObject({ ok: true, admitted: true, deduplicated: false });
		await waitForStatus(uid, convStage1, "idle");

		expect(seenToolNamesByRun[0]).toEqual(all23ToolNames);
		expect(seenUserPrompts[0]).toContain("<pinned_memory>");
		expect(seenUserPrompts[0]).toContain("Prefer concise bullet summaries.");

		// Case 2: all 23 Proposer tools + realistic ~2.5 KiB SOUL.md + pinnedMemory + targetDocId
		// fits the 4,096 persona allowance and 12,288 schema ceiling, selecting the full 23-tool set.
		const convStage2 = "cc_p1_doc_stg2";
		const realisticSoul = `${"Review specs carefully, preserve author voice, and verify every claim against source notes. ".repeat(28)}End.`;
		expect(utf8ByteLength(realisticSoul)).toBeGreaterThan(2_200);
		expect(utf8ByteLength(realisticSoul)).toBeLessThan(3_200);
		await initConv(uid, convStage2, {
			ownerKind: "bot_persistent",
			botId: "bot_proposer_2",
			botEpoch: 1,
			soulMd: realisticSoul,
			toolEffects: DEFAULT_PROPOSER_23_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		const admitStage2 = await signedFetch(uid, convStage2, "POST", "/__internal/admit", {
			body: {
				producer: "doc_batch",
				occurrenceId: "doc-batch-stage2-1",
				kind: "doc_batch",
				triggerKind: "owner_doc_batch",
				trustClass: "owner_trusted",
				targetDocId: "doc_stage2",
				botEpoch: 1,
				pinnedMemory: "Pinned note: keep section 3 terminology intact.",
				text: "Please respond to the review batch on doc_stage2.",
			},
		});
		expect(admitStage2.status).toBe(200);
		expect(await admitStage2.json()).toMatchObject({ ok: true, admitted: true, deduplicated: false });
		await waitForStatus(uid, convStage2, "idle");

		expect(seenToolNamesByRun[1]).toEqual(all23ToolNames);
		expect(seenUserPrompts[1]).toContain("<pinned_memory>");
		expect(seenUserPrompts[1]).toContain("keep section 3 terminology intact.");

		// Case 3: an oversized stored SOUL.md (> 4,096 estimated tokens on its own) still fails
		// cleanly with 400 prompt_budget_exceeded regardless of the separate schema ceiling.
		const convOversize = "cc_p1_doc_over";
		const oversizeStub = await initConv(uid, convOversize, {
			ownerKind: "bot_persistent",
			botId: "bot_proposer_3",
			botEpoch: 1,
			soulMd: "S".repeat(SOUL_MD_MAX_BYTES),
			toolEffects: DEFAULT_PROPOSER_23_TOOL_EFFECTS,
			docsService: fakeDocs,
		});
		await runInDurableObject(oversizeStub, (_i, state) => {
			state.storage.sql.exec(
				`UPDATE host_meta SET soul_md = ? WHERE singleton = 1`,
				"S".repeat(12_289),
			);
		});
		const admitOversize = await signedFetch(uid, convOversize, "POST", "/__internal/admit", {
			body: {
				producer: "doc_batch",
				occurrenceId: "doc-batch-over-1",
				kind: "doc_batch",
				triggerKind: "owner_doc_batch",
				trustClass: "owner_trusted",
				targetDocId: "doc_oversize",
				botEpoch: 1,
				text: "Should still fail closed when SOUL.md alone blows the budget.",
			},
		});
		expect(admitOversize.status).toBe(400);
		expect(await admitOversize.json()).toMatchObject({
			error: "prompt_budget_exceeded",
			reason: "persona_budget_exceeded",
		});
	});

	it("P1-7: admits quote/backslash-heavy webhook envelopes whose doubly-escaped queued item fits <= 524,288 B and rejects > 524,288 B with 413 queued_message_too_large", async () => {
		const uid = "alice";
		const seenPrompts: string[] = [];
		setTestProviderStreamFactory((model, ctx) => {
			const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
			if (lastUser?.role === "user") {
				seenPrompts.push(typeof lastUser.content === "string" ? lastUser.content : JSON.stringify(lastUser.content));
			}
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "Webhook envelope processed." }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		const buildWebhookEnvelope = (payloadPreview: string, payloadTruncated: boolean): string =>
			JSON.stringify({
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "untrusted_external",
				receiptId: "rcpt_p1_7_esc",
				webhookId: "wh_p1_7",
				botId: "bot_wh_p1_7",
				automationId: "auto_wh_p1_7",
				projectId: null,
				provider: "github",
				eventName: "push",
				deliveryId: "deliv_p1_7_1",
				headers: { "x-github-event": "push", "content-type": "application/json" },
				payloadPreview,
				payloadTruncated,
				receivedAt: 1_770_000_000_000,
			});

		const measureQueuedItemBytes = (serializedEnvelope: string): number =>
			utf8ByteLength(
				JSON.stringify({
					id: 1,
					mode: "followUp",
					content: serializedEnvelope,
					onAbort: "keep",
				}),
			);

		// Binary-search the largest adversarial `\"`-pair preview (tens of thousands of quotes & backslashes!)
		// whose doubly-escaped `{ id: 1, mode: "followUp", content: serializedEnvelope, onAbort: "keep" }` fits <= 524,288 B.
		let lo = 0;
		let hi = 200_000;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			const candidate = buildWebhookEnvelope('\\"'.repeat(mid), true);
			if (measureQueuedItemBytes(candidate) <= MAX_QUEUED_ITEM_BYTES) {
				lo = mid;
			} else {
				hi = mid - 1;
			}
		}
		expect(lo).toBeGreaterThan(60_000); // > 60,000 `\` and > 60,000 `"` characters!

		const boundedEnvelope = buildWebhookEnvelope('\\"'.repeat(lo), true);
		const boundedEnvelopeBytes = utf8ByteLength(boundedEnvelope);
		const boundedQueuedBytes = measureQueuedItemBytes(boundedEnvelope);
		expect(boundedQueuedBytes).toBeLessThanOrEqual(MAX_QUEUED_ITEM_BYTES);
		expect(boundedQueuedBytes).toBeGreaterThan(MAX_QUEUED_ITEM_BYTES - 32);
		// Confirm single-encoded size is ~half of doubly-escaped size due to `\"` -> `\\\"` expansion!
		expect(boundedEnvelopeBytes).toBeLessThan(300_000);

		// Exact boundary: pad boundedEnvelope preview with ASCII 'a' bytes to hit exact 524,288 B and 524,289 B!
		const padToExact = MAX_QUEUED_ITEM_BYTES - boundedQueuedBytes;
		const exactLimitEnvelope = buildWebhookEnvelope(`${'\\"'.repeat(lo)}${"a".repeat(padToExact)}`, true);
		expect(measureQueuedItemBytes(exactLimitEnvelope)).toBe(MAX_QUEUED_ITEM_BYTES);

		const overByOneEnvelope = buildWebhookEnvelope(`${'\\"'.repeat(lo)}${"a".repeat(padToExact + 1)}`, true);
		expect(utf8ByteLength(overByOneEnvelope)).toBeLessThan(MAX_QUEUED_ITEM_BYTES);
		expect(measureQueuedItemBytes(overByOneEnvelope)).toBe(MAX_QUEUED_ITEM_BYTES + 1);

		// Case 1: Unbounded quote/backslash envelope (< 512 KiB singly encoded, > 512 KiB doubly escaped)
		// AND exact +1 byte over cap BOTH fail cleanly with 413 queued_message_too_large and commit ZERO receipts!
		const convReject = "cc_p1_7_wh_rej";
		const stubReject = await initConv(uid, convReject, {
			ownerKind: "bot_automated",
			botId: "bot_wh_p1_7",
			trustClass: "untrusted_external",
			botEpoch: 1,
		});

		const massiveEscapedEnvelope = buildWebhookEnvelope('\\"'.repeat(lo + 5_000), false);
		expect(utf8ByteLength(massiveEscapedEnvelope)).toBeLessThan(MAX_QUEUED_ITEM_BYTES);
		expect(measureQueuedItemBytes(massiveEscapedEnvelope)).toBeGreaterThan(MAX_QUEUED_ITEM_BYTES);

		for (const [occ, envelope] of [
			["hook:p1_7_massive", massiveEscapedEnvelope],
			["hook:p1_7_over_by_1", overByOneEnvelope],
		] as const) {
			const res413 = await signedFetch(uid, convReject, "POST", "/__internal/admit", {
				body: {
					producer: "webhook",
					occurrenceId: occ,
					admissionId: `adm_${occ}`,
					kind: "webhook",
					triggerKind: "external_webhook",
					trustClass: "untrusted_external",
					botEpoch: 1,
					content: envelope,
					whenBusy: "followUp",
				},
			});
			expect(res413.status).toBe(413);
			expect(await res413.json()).toMatchObject({ error: "queued_message_too_large" });
		}

		const rejectReceiptCount = await runInDurableObject(stubReject, (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT COUNT(*) AS c FROM host_internal_receipts`)
				.one() as { c: number };
			return row.c;
		});
		expect(rejectReceiptCount).toBe(0);

		// Case 2: Quote/backslash-heavy webhook envelope bounded to exact 524,288 B queued item is admitted cleanly (200)!
		const convAdmit = "cc_p1_7_wh_ok";
		await initConv(uid, convAdmit, {
			ownerKind: "bot_automated",
			botId: "bot_wh_p1_7",
			trustClass: "untrusted_external",
			botEpoch: 1,
		});
		const res200 = await signedFetch(uid, convAdmit, "POST", "/__internal/admit", {
			body: {
				producer: "webhook",
				occurrenceId: "hook:p1_7_exact_limit",
				admissionId: "adm_hook_p1_7_ok",
				kind: "webhook",
				triggerKind: "external_webhook",
				trustClass: "untrusted_external",
				botEpoch: 1,
				content: exactLimitEnvelope,
				whenBusy: "followUp",
			},
		});
		expect(res200.status).toBe(200);
		expect(await res200.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: false,
			discardedStaleEpoch: false,
		});
		await waitForStatus(uid, convAdmit, "idle");

		expect(seenPrompts).toHaveLength(1);
		expect(seenPrompts[0]).toBe(exactLimitEnvelope);
		const parsedPrompt = JSON.parse(seenPrompts[0]!) as {
			payloadPreview: string;
			payloadTruncated: boolean;
		};
		expect(parsedPrompt.payloadTruncated).toBe(true);
		expect(parsedPrompt.payloadPreview).toBe(`${'\\"'.repeat(lo)}${"a".repeat(padToExact)}`);
	});

	it("ConversationDO getModelConfig: agent_spawn inherits (provider, model, snapshotRev) via parseModelMeta fallback when omitted and honors explicit overrides", async () => {
		const uid = "alice";
		const convId = "cc_spawn_model_inherit_1";
		const directMeta: CloudModelDescriptor = {
			...MODEL_META,
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "anthropic-direct",
			baseUrl: "https://api.anthropic.com",
		};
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
					ownerKind: "human",
					botId: null,
					botEpoch: 1,
					trustClass: "owner_trusted",
					projectId: null,
					soulMd: null,
					toolEffects: null,
					provider: directMeta.provider,
					model: directMeta.id,
					snapshotRev: 42,
					thinking: "off",
					serviceTier: "standard",
					tools: { memory: true, web: false, mcp: false, browser: false, nodes: true },
					modelMeta: directMeta,
					directProviders: [
						{
							id: directMeta.provider,
							api: directMeta.api,
							baseUrl: directMeta.baseUrl,
							apiKey: "sk-ant-test",
						},
					],
				},
			},
			cloudAgentResponse: {
				status: 200,
				body: { ok: true, agentId: "ag_inh_1", sessionId: "sess_ag_1", controllerGeneration: 1 },
			},
		});

		// Init passes ONLY `modelMeta` (leaving `host_meta.provider` and `host_meta.model` NULL) to exercise `parseModelMeta(...)` fallback.
		const initRes = await signedFetch(uid, convId, "POST", "/__internal/init", {
			scopeExtra: `nonce-${convId}`,
			body: {
				uid,
				conversationId: convId,
				initNonce: `nonce-${convId}`,
				sessionId: `sess-${convId}`,
				ownerKind: "human",
				trustClass: "owner_trusted",
				tools: { memory: true, web: false, mcp: false, browser: false, nodes: true },
				dataAccessMode: "unrestricted",
				modelMeta: directMeta,
			},
		});
		expect(initRes.status).toBe(200);

		let turn = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				if (turn === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("sp_inherit", "agent_spawn", { nodeId: "node_1", prompt: "use default model" }),
							toolCall("sp_explicit", "agent_spawn", {
								nodeId: "node_1",
								prompt: "use explicit model",
								provider: "magpie",
								model: "gpt-v011",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const msg = makeAssistant(model, [{ type: "text", text: "Spawned both agents." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const msgRes = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-inherit-1", text: "Spawn two agents" },
		});
		expect(msgRes.status).toBe(202);
		await waitForStatus(uid, convId, "idle");

		const edgeReqs = await getMockEdgeRequests();
		const spawnBodies = edgeReqs
			.filter((r) => r.url.endsWith("/__internal/cloud-agent"))
			.map((r) => JSON.parse(r.body) as { op?: string; params?: Record<string, unknown> })
			.filter((b) => b.op === "agent.spawn");

		expect(spawnBodies).toHaveLength(2);
		expect(spawnBodies[0]?.params).toMatchObject({
			nodeId: "node_1",
			prompt: "use default model",
			provider: "anthropic-direct",
			model: "claude-sonnet-4-5",
			snapshotRev: 42,
		});
		expect(spawnBodies[1]?.params).toMatchObject({
			nodeId: "node_1",
			prompt: "use explicit model",
			provider: "magpie",
			model: "gpt-v011",
			snapshotRev: 42,
		});
	});

	// =========================================================================
	// RFC-016 §3.3 Bot budget enforcement in ConversationDO
	// =========================================================================

	it("Bot budget: pre-turn check denies admission when PikaDO reports spent >= cap and latches the attention state", async () => {
		const uid = "alice";
		const convId = "cc_budget_deny_1";
		let modelCalls = 0;
		setTestProviderStreamFactory((model) => {
			modelCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "should never run" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const stub = await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_1", botEpoch: 1 });
		void stub;
		await configureMockEdge({
			botBudgetCheckResponse: {
				status: 200,
				body: {
					ok: true,
					data: { allowed: false, reason: "usd_budget_exceeded", spentUsdMicros: 10_000, capUsdMicros: 10_000, spentTokens: 0, capTokens: null, unpricedTurns: 0 },
				},
			},
		});
		const admitRes = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-budget-deny-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Spend tokens please",
			},
		});
		expect(admitRes.status).toBe(429);
		const denyBody = (await admitRes.json()) as Record<string, unknown>;
		expect(denyBody.error).toBe("bot_budget_exceeded");
		expect(modelCalls).toBe(0);
		const edgeReqs = await getMockEdgeRequests();
		const checkReqs = edgeReqs.filter((r) => r.url.endsWith("/__internal/cloud-conv-bot-budget-check"));
		expect(checkReqs).toHaveLength(1);
		expect(JSON.parse(checkReqs[0]!.body)).toMatchObject({ botId: "bot_budget_1", modelIsPriced: true });
		const st = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(st.botBudgetExceeded).toBe(true);
		expect(st.botBudgetReason).toBe("usd_budget_exceeded");
	});

	it("Bot budget: settled turn records idempotent spend keyed by per-turn UUID and advances the watermark", async () => {
		const uid = "alice";
		const convId = "cc_budget_rec_1";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "budgeted reply" }]);
				msg.usage = {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				};
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const stub = await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_2", botEpoch: 1 });
		void stub;
		const admitRes = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-budget-rec-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Hello bot",
			},
		});
		expect(admitRes.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		// Settle recording runs in the terminal-transition waitUntil chain; poll the mock Edge log.
		let recordReqs: Array<{ url: string; body: string }> = [];
		for (let i = 0; i < 50; i++) {
			const all = await getMockEdgeRequests();
			recordReqs = all.filter((r) => r.url.endsWith("/__internal/cloud-conv-bot-budget-record"));
			if (recordReqs.length > 0) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(recordReqs).toHaveLength(1);
		const recBody = JSON.parse(recordReqs[0]!.body) as Record<string, unknown>;
		expect(recBody).toMatchObject({
			botId: "bot_budget_2",
			sourceKey: `cloud:${convId}:150:3000`,
			tokens: 150,
			usdMicros: 3000,
			pricingStatus: "priced",
		});
		const usageRows = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(
					`SELECT turn_uuid, bot_id, tokens, usd_micros, pricing_status, delivered, attempts, next_retry_at FROM host_bot_budget_usage`,
				)
				.toArray() as Array<Record<string, unknown>>,
		);
		expect(usageRows).toEqual([
			{
				turn_uuid: `cloud:${convId}:150:3000`,
				bot_id: "bot_budget_2",
				tokens: 150,
				usd_micros: 3000,
				pricing_status: "priced",
				delivered: 1,
				attempts: 0,
				next_retry_at: null,
			},
		]);
		const mirror = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT bot_budget_recorded_turn, bot_budget_recorded_usd_micros FROM host_meta WHERE singleton = 1`)
				.one() as Record<string, unknown>,
		);
		expect(mirror).toMatchObject({ bot_budget_recorded_turn: 150, bot_budget_recorded_usd_micros: 3000 });
	});

	it("Bot budget: terminal cap refusal latches, revalidates against PikaDO on each admission, and clears when the cap resets", async () => {
		const uid = "alice";
		const convId = "cc_budget_msg_latch_1";
		let modelCalls = 0;
		setTestProviderStreamFactory((model) => {
			modelCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "allowed after reset" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_msg", botEpoch: 1 });
		const denied = {
			status: 200,
			body: {
				allowed: false,
				reason: "usd_budget_exceeded",
				spentUsdMicros: 10_000,
				capUsdMicros: 10_000,
				spentTokens: 0,
				capTokens: null,
				unpricedTurns: 0,
			},
		};
		await configureMockEdge({
			botBudgetCheckResponses: [
				denied,
				denied,
				{
					status: 200,
					body: {
						allowed: true,
						reason: null,
						spentUsdMicros: 0,
						capUsdMicros: 10_000,
						spentTokens: 0,
						capTokens: null,
						unpricedTurns: 0,
					},
				},
			],
		});

		const first = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-budget-deny-1", text: "Hello bot" },
		});
		expect(first.status).toBe(429);
		expect(await first.json()).toMatchObject({
			error: "bot_budget_exceeded",
			botBudgetExceeded: true,
			botBudgetReason: "usd_budget_exceeded",
		});
		expect(modelCalls).toBe(0);
		const st = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(st.botBudgetExceeded).toBe(true);
		expect(st.botBudgetReason).toBe("usd_budget_exceeded");

		// Even while latched, a new admission revalidates against PikaDO (fresh check #2 still denies).
		const second = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-budget-deny-2", text: "Still denied?" },
		});
		expect(second.status).toBe(429);
		expect(await second.json()).toMatchObject({ error: "bot_budget_exceeded", botBudgetExceeded: true });
		expect(modelCalls).toBe(0);
		const twoChecks = (await getMockEdgeRequests()).filter((r) =>
			r.url.endsWith("/__internal/cloud-conv-bot-budget-check"),
		);
		expect(twoChecks).toHaveLength(2);
		expect(JSON.parse(twoChecks[0]!.body)).toMatchObject({ botId: "bot_budget_msg", modelIsPriced: true });

		// Cap reset / new period: fresh PikaDO check allows -> stale latch clears and turn proceeds.
		const third = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-budget-reset-1", text: "Budget reset!" },
		});
		expect(third.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(modelCalls).toBe(1);
		const stAfterReset = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(stAfterReset.botBudgetExceeded).toBe(false);
		expect(stAfterReset.botBudgetReason).toBeNull();
		const threeChecks = (await getMockEdgeRequests()).filter((r) =>
			r.url.endsWith("/__internal/cloud-conv-bot-budget-check"),
		);
		expect(threeChecks).toHaveLength(3);
	});

	it("Bot budget: transient check failures return recoverable 503 without latching and owner /messages re-checks fresh", async () => {
		const uid = "alice";
		const convId = "cc_budget_msg_transient_1";
		let modelCalls = 0;
		setTestProviderStreamFactory((model) => {
			modelCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "finally allowed" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_transient", botEpoch: 1 });
		await configureMockEdge({
			botBudgetCheckResponses: [
				{ status: 503, body: { error: "edge_unavailable", message: "temporarily unavailable" } },
				// Malformed 200 envelope must also stay transient instead of latching.
				{ status: 200, body: { unexpected: true } },
				// Missing and unknown refusal reasons must never latch forever.
				{ status: 200, body: { allowed: false } },
				{ status: 200, body: { allowed: false, reason: "mystery_budget_reason" } },
				{
					status: 200,
					body: {
						allowed: true,
						reason: null,
						spentUsdMicros: 0,
						capUsdMicros: null,
						spentTokens: 0,
						capTokens: null,
						unpricedTurns: 0,
					},
				},
			],
		});

		const fail503 = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-transient-1", text: "Try one" },
		});
		expect(fail503.status).toBe(503);
		expect(await fail503.json()).toMatchObject({
			error: "bot_budget_check_unavailable",
			botBudgetExceeded: false,
			botBudgetReason: "edge_unavailable",
			botBudgetCheckTransient: true,
		});
		expect(modelCalls).toBe(0);
		const stAfter503 = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(stAfter503.botBudgetExceeded).toBe(false);

		const failMalformed = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-transient-2", text: "Try two" },
		});
		expect(failMalformed.status).toBe(503);
		expect(await failMalformed.json()).toMatchObject({
			error: "bot_budget_check_unavailable",
			botBudgetExceeded: false,
			botBudgetReason: "invalid_budget_check_response",
			botBudgetCheckTransient: true,
		});
		expect(modelCalls).toBe(0);

		const failMissingReason = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-transient-3", text: "Try three" },
		});
		expect(failMissingReason.status).toBe(503);
		expect(await failMissingReason.json()).toMatchObject({
			error: "bot_budget_check_unavailable",
			botBudgetExceeded: false,
			botBudgetReason: "budget_refusal_reason_missing",
			botBudgetCheckTransient: true,
		});
		expect(modelCalls).toBe(0);

		const failUnknownReason = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-transient-4", text: "Try four" },
		});
		expect(failUnknownReason.status).toBe(503);
		expect(await failUnknownReason.json()).toMatchObject({
			error: "bot_budget_check_unavailable",
			botBudgetExceeded: false,
			botBudgetReason: "mystery_budget_reason",
			botBudgetCheckTransient: true,
		});
		expect(modelCalls).toBe(0);
		const stAfterUnknown = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(stAfterUnknown.botBudgetExceeded).toBe(false);

		const allowed = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-transient-5", text: "Try five" },
		});
		expect(allowed.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(modelCalls).toBe(1);
		const stAfterAllowed = (await (await signedFetch(uid, convId, "GET", "/status")).json()) as Record<string, unknown>;
		expect(stAfterAllowed.botBudgetExceeded).toBe(false);
		const checks = (await getMockEdgeRequests()).filter((r) =>
			r.url.endsWith("/__internal/cloud-conv-bot-budget-check"),
		);
		expect(checks).toHaveLength(5);
	});

	it("Bot budget: /messages idempotency replay runs BEFORE the budget gate and never consumes a check", async () => {
		const uid = "alice";
		const convId = "cc_budget_msg_replay_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_budget_replay",
			botEpoch: 1,
		});
		void stub;
		let modelCalls = 0;
		setTestProviderStreamFactory((model) => {
			modelCalls++;
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "first reply" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await configureMockEdge({
			botBudgetCheckResponses: [
				{
					status: 200,
					body: {
						allowed: true,
						reason: null,
						spentUsdMicros: 0,
						capUsdMicros: 10_000,
						spentTokens: 0,
						capTokens: null,
						unpricedTurns: 0,
					},
				},
				{
					status: 200,
					body: {
						allowed: false,
						reason: "usd_budget_exceeded",
						spentUsdMicros: 10_000,
						capUsdMicros: 10_000,
						spentTokens: 0,
						capTokens: null,
						unpricedTurns: 0,
					},
				},
			],
		});
		const original = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-replay-1", text: "Original message" },
		});
		expect(original.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
		expect(modelCalls).toBe(1);

		// Deduplicated replay of the same requestId/body returns 202 WITHOUT touching the budget gate,
		// even though the next fresh check would now deny (cap exhausted).
		const replay = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-replay-1", text: "Original message" },
		});
		expect(replay.status).toBe(202);
		expect(await replay.json()).toMatchObject({ ok: true, deduplicated: true, requestId: "msg-replay-1" });
		const afterReplayChecks = (await getMockEdgeRequests()).filter((r) =>
			r.url.endsWith("/__internal/cloud-conv-bot-budget-check"),
		);
		expect(afterReplayChecks).toHaveLength(1);
		expect(modelCalls).toBe(1);

		const freshDenied = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "msg-replay-2", text: "New message after cap" },
		});
		expect(freshDenied.status).toBe(429);
		expect(await freshDenied.json()).toMatchObject({ error: "bot_budget_exceeded", botBudgetExceeded: true });
		expect(modelCalls).toBe(1);
		const finalChecks = (await getMockEdgeRequests()).filter((r) =>
			r.url.endsWith("/__internal/cloud-conv-bot-budget-check"),
		);
		expect(finalChecks).toHaveLength(2);
	});

	it("Bot budget: failed post-turn record persists durable per-turn UUID row and retries identical delta on alarm until ACK", async () => {
		const uid = "alice";
		const convId = "cc_budget_retry_1";
		let nowMs = Date.now();
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "billable reply" }]);
				msg.usage = {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				};
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_budget_retry",
			botEpoch: 1,
		});
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ now: () => nowMs });
		});
		await configureMockEdge({
			botBudgetRecordResponses: [
				{ status: 500, body: { error: "internal_error", message: "transient record failure" } },
				{ status: 200, body: { recorded: true, botId: "bot_budget_retry", periodKey: "2026-12" } },
			],
		});
		const admitRes = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-budget-retry-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Bill this turn",
			},
		});
		expect(admitRes.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		const recordRequests = async () =>
			(await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-conv-bot-budget-record"));
		let firstReqs = await recordRequests();
		for (let i = 0; i < 50 && firstReqs.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 50));
			firstReqs = await recordRequests();
		}
		expect(firstReqs).toHaveLength(1);
		const firstBody = JSON.parse(firstReqs[0]!.body) as Record<string, unknown>;
		const turnUuid = `cloud:${convId}:150:3000`;
		expect(firstBody).toMatchObject({
			sourceKey: turnUuid,
			botId: "bot_budget_retry",
			tokens: 150,
			usdMicros: 3000,
			pricingStatus: "priced",
		});

		const readUsageRow = async () =>
			(
				(await runInDurableObject(stub, (_i, state) =>
					state.storage.sql
						.exec(
							`SELECT turn_uuid, bot_id, tokens, usd_micros, pricing_status, delivered, attempts, next_retry_at FROM host_bot_budget_usage WHERE turn_uuid = ?`,
							turnUuid,
						)
						.toArray() as Array<Record<string, unknown>>,
				))[0] ?? null
			);
		let pendingRow = await readUsageRow();
		for (let i = 0; i < 50 && pendingRow?.attempts !== 1; i++) {
			await new Promise((r) => setTimeout(r, 25));
			pendingRow = await readUsageRow();
		}
		expect(pendingRow).toMatchObject({
			turn_uuid: turnUuid,
			bot_id: "bot_budget_retry",
			tokens: 150,
			usd_micros: 3000,
			pricing_status: "priced",
			delivered: 0,
			attempts: 1,
		});
		expect(pendingRow?.next_retry_at).toBe(nowMs + 5_000);
		let armedAt: number | null = null;
		for (let i = 0; i < 50 && armedAt === null; i++) {
			armedAt = await runInDurableObject(stub, async (_i, state) => await state.storage.getAlarm());
			if (armedAt === null) await new Promise((r) => setTimeout(r, 25));
		}
		expect(armedAt).not.toBeNull();
		expect(armedAt!).toBeGreaterThanOrEqual(nowMs + 1_000);

		// Before the per-row backoff elapses, an alarm tick must NOT re-present the delta.
		nowMs += 4_999;
		await runDurableObjectAlarm(stub);
		expect(await recordRequests()).toHaveLength(1);

		// Once the backoff elapses, the alarm retries the EXACT same turn UUID delta until ACK.
		nowMs += 2;
		await runDurableObjectAlarm(stub);
		let retriedReqs = await recordRequests();
		for (let i = 0; i < 50 && retriedReqs.length < 2; i++) {
			await new Promise((r) => setTimeout(r, 50));
			retriedReqs = await recordRequests();
		}
		expect(retriedReqs).toHaveLength(2);
		const retriedBody = JSON.parse(retriedReqs[1]!.body) as Record<string, unknown>;
		expect(retriedBody).toEqual(firstBody);
		expect(retriedBody.sourceKey).toBe(turnUuid);

		let deliveredRow = await readUsageRow();
		for (let i = 0; i < 50 && deliveredRow?.delivered !== 1; i++) {
			await new Promise((r) => setTimeout(r, 25));
			deliveredRow = await readUsageRow();
		}
		expect(deliveredRow).toMatchObject({ turn_uuid: turnUuid, delivered: 1, attempts: 1, next_retry_at: null });
		const rowCount = await runInDurableObject(stub, (_i, state) =>
			(state.storage.sql.exec(`SELECT COUNT(*) AS c FROM host_bot_budget_usage`).one() as { c: number }).c,
		);
		expect(rowCount).toBe(1);
		const mirror = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT bot_budget_recorded_turn, bot_budget_recorded_usd_micros FROM host_meta WHERE singleton = 1`)
				.one() as Record<string, unknown>,
		);
		expect(mirror).toMatchObject({ bot_budget_recorded_turn: 150, bot_budget_recorded_usd_micros: 3000 });

		// Once ACKed, further alarms never re-present the same per-turn UUID (no double-billing).
		nowMs += 60_000;
		await runDurableObjectAlarm(stub);
		expect(await recordRequests()).toHaveLength(2);
	});

	it("Bot budget: empty pending usage table arms NO alarm", async () => {
		const uid = "alice";
		const convId = "cc_budget_empty_alarm_1";
		const nowMs = 1_800_000_000_000;
		const stub = await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_empty", botEpoch: 1 });
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			instance._configureForTest({ now: () => nowMs });
			state.storage.sql.exec(`DELETE FROM host_bot_budget_usage`);
			// Isolate `t_bot_budget`: clear every other persisted alarm term.
			state.storage.sql.exec(
				`UPDATE host_meta SET state = 'active', init_check_at = NULL, meta_dirty = 0, exec_paused = 0,
				        config_sync_pending = 0, pending_cutoff_ack_epoch = NULL, next_open_retry_at = NULL,
				        budget_yield_pending = 0, next_control_retry_at = NULL,
				        bot_usage_reconcile_pending = 0
				  WHERE singleton = 1`,
			);
			state.storage.sql.exec(`DELETE FROM host_approvals`);
			await state.storage.deleteAlarm();
			await instance._reconcileAlarmForTest();
		});
		const snap = await runInDurableObject(stub, async (_i, state) => ({
			alarm: await state.storage.getAlarm(),
			count: (state.storage.sql.exec(`SELECT COUNT(*) AS c FROM host_bot_budget_usage`).one() as { c: number }).c,
		}));
		expect(snap.count).toBe(0);
		expect(snap.alarm).toBeNull();
	});

	it("Bot budget: arbitrary 2xx JSON is NOT a valid ACK; duplicate receipt ACKs after retry", async () => {
		const uid = "alice";
		const convId = "cc_budget_invalid_ack_1";
		let nowMs = Date.now();
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "ack test reply" }]);
				msg.usage = {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				};
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const stub = await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_ack", botEpoch: 1 });
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ now: () => nowMs });
		});
		await configureMockEdge({
			botBudgetRecordResponses: [
				{ status: 200, body: { ok: true } },
				{ status: 200, body: { recorded: false, botId: "bot_budget_ack", periodKey: "2026-12" } },
			],
		});
		const admit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-budget-invalid-ack-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Bill invalid ACK",
			},
		});
		expect(admit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		const turnUuid = `cloud:${convId}:150:3000`;
		const recordRequests = async () =>
			(await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-conv-bot-budget-record"));
		const readRow = async () =>
			(
				(await runInDurableObject(stub, (_i, state) =>
					state.storage.sql
						.exec(
							`SELECT turn_uuid, delivered, attempts, next_retry_at FROM host_bot_budget_usage WHERE turn_uuid = ?`,
							turnUuid,
						)
						.toArray() as Array<Record<string, unknown>>,
				))[0] ?? null
			);
		let reqs = await recordRequests();
		for (let i = 0; i < 50 && reqs.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 50));
			reqs = await recordRequests();
		}
		expect(reqs).toHaveLength(1);
		expect(JSON.parse(reqs[0]!.body)).toMatchObject({ sourceKey: turnUuid, botId: "bot_budget_ack" });
		let row = await readRow();
		for (let i = 0; i < 50 && row?.attempts !== 1; i++) {
			await new Promise((r) => setTimeout(r, 25));
			row = await readRow();
		}
		expect(row).toMatchObject({ turn_uuid: turnUuid, delivered: 0, attempts: 1 });
		expect(row?.next_retry_at).toBe(nowMs + 5_000);

		nowMs += 5_001;
		await runDurableObjectAlarm(stub);
		let reqs2 = await recordRequests();
		for (let i = 0; i < 50 && reqs2.length < 2; i++) {
			await new Promise((r) => setTimeout(r, 50));
			reqs2 = await recordRequests();
		}
		expect(reqs2).toHaveLength(2);
		expect(JSON.parse(reqs2[1]!.body)).toMatchObject({ sourceKey: turnUuid, botId: "bot_budget_ack" });
		let delivered = await readRow();
		for (let i = 0; i < 50 && delivered?.delivered !== 1; i++) {
			await new Promise((r) => setTimeout(r, 25));
			delivered = await readRow();
		}
		expect(delivered).toMatchObject({ turn_uuid: turnUuid, delivered: 1, attempts: 1, next_retry_at: null });
	});

	it("Bot budget: alarm reconciles unrecorded UsageDoc spend into a durable per-turn UUID row", async () => {
		const uid = "alice";
		const convId = "cc_budget_reconcile_1";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "reconcile reply" }]);
				msg.usage = {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				};
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const stub = await initConv(uid, convId, { ownerKind: "bot_persistent", botId: "bot_budget_reconcile", botEpoch: 1 });
		const admit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-budget-reconcile-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Reconcile spend",
			},
		});
		expect(admit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		const turnUuid = `cloud:${convId}:150:3000`;
		const recordRequests = async () =>
			(await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-conv-bot-budget-record"));
		let initialReqs = await recordRequests();
		for (let i = 0; i < 50 && initialReqs.length === 0; i++) {
			await new Promise((r) => setTimeout(r, 50));
			initialReqs = await recordRequests();
		}
		expect(initialReqs).toHaveLength(1);

		// Simulate a settle-time snapshot/insert failure that lost the durable row + mirror while
		// UsageDoc still holds the final cumulative totals.
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(`DELETE FROM host_bot_budget_usage`);
			state.storage.sql.exec(
				`UPDATE host_meta SET bot_budget_recorded_turn = 0, bot_budget_recorded_usd_micros = 0,
				        bot_usage_reconcile_pending = 1
				  WHERE singleton = 1`,
			);
		});
		await runInDurableObject(stub, async (instance: ConversationDO) => {
			await instance._reconcileAlarmForTest();
		});
		const armed = await runInDurableObject(stub, async (_i, state) => await state.storage.getAlarm());
		expect(armed).not.toBeNull();
		await runDurableObjectAlarm(stub);
		let reconciledReqs = await recordRequests();
		for (let i = 0; i < 50 && reconciledReqs.length < 2; i++) {
			await new Promise((r) => setTimeout(r, 50));
			reconciledReqs = await recordRequests();
		}
		expect(reconciledReqs).toHaveLength(2);
		expect(JSON.parse(reconciledReqs[1]!.body)).toMatchObject({
			sourceKey: turnUuid,
			botId: "bot_budget_reconcile",
			tokens: 150,
			usdMicros: 3000,
			pricingStatus: "priced",
		});
		let row: Record<string, unknown> | null = null;
		for (let i = 0; i < 50; i++) {
			row = (
				(await runInDurableObject(stub, (_i, state) =>
					state.storage.sql
						.exec(
							`SELECT turn_uuid, tokens, usd_micros, delivered, attempts, next_retry_at FROM host_bot_budget_usage WHERE turn_uuid = ?`,
							turnUuid,
						)
						.toArray() as Array<Record<string, unknown>>,
				))[0] ?? null
			);
			if (row?.delivered === 1) break;
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(row).toMatchObject({ turn_uuid: turnUuid, tokens: 150, usd_micros: 3000, delivered: 1, next_retry_at: null });
		const metaState = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT bot_usage_reconcile_pending, bot_budget_recorded_turn, bot_budget_recorded_usd_micros FROM host_meta WHERE singleton = 1`)
				.one() as Record<string, unknown>,
		);
		expect(metaState).toMatchObject({
			bot_usage_reconcile_pending: 0,
			bot_budget_recorded_turn: 150,
			bot_budget_recorded_usd_micros: 3000,
		});
	});

	it("Bot budget: release freeze flushes and blocks while pending usage accounting cannot ACK", async () => {
		const uid = "alice";
		const convId = "cc_budget_release_gate_1";
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "release gate reply" }]);
				msg.usage = {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
				};
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_automated",
			botId: "bot_budget_release",
			botEpoch: 1,
		});
		await configureMockEdge({
			botBudgetRecordResponse: { status: 500, body: { error: "record_down" } },
		});
		const msgRes = await signedFetch(uid, convId, "POST", "/messages", {
			body: { requestId: "release-gate-1", text: "Bill before release" },
		});
		expect(msgRes.status).toBe(202);
		await waitForStatus(uid, convId, "idle");
		const turnUuid = `cloud:${convId}:150:3000`;
		let row: Record<string, unknown> | null = null;
		for (let i = 0; i < 50; i++) {
			row = (
				(await runInDurableObject(stub, (_i, state) =>
					state.storage.sql
						.exec(
							`SELECT turn_uuid, delivered, attempts FROM host_bot_budget_usage WHERE turn_uuid = ?`,
							turnUuid,
						)
						.toArray() as Array<Record<string, unknown>>,
				))[0] ?? null
			);
			if (typeof row?.attempts === "number" && row.attempts >= 1) break;
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(row).toMatchObject({ turn_uuid: turnUuid, delivered: 0 });
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);

		const blocked = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(blocked.status).toBe(409);
		const blockedBody = (await blocked.json()) as { error: string; reasons: string[] };
		expect(blockedBody.error).toBe("release_not_idle");
		expect(blockedBody.reasons).toContain("bot_usage_accounting_pending");
		const frozenMeta = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql.exec(`SELECT sealed, released FROM host_meta WHERE singleton = 1`).one() as {
				sealed: number;
				released: number;
			},
		);
		expect(frozenMeta).toEqual({ sealed: 0, released: 0 });

		// Once PikaDO ACKs, the same release flush drains accounting and freeze succeeds.
		await configureMockEdge({ botBudgetRecordResponse: null });
		const released = await signedFetch(uid, convId, "POST", "/__internal/release");
		expect(released.status).toBe(200);
		expect(await released.json()).toMatchObject({ ok: true, frozenForRelease: true });
		const afterRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT delivered, next_retry_at FROM host_bot_budget_usage WHERE turn_uuid = ?`, turnUuid)
				.one() as { delivered: number; next_retry_at: number | null },
		);
		expect(afterRow).toEqual({ delivered: 1, next_retry_at: null });
	});

	it("Bot budget: cap reset clears the latch and an inbox_full 429 is NOT falsely marked delivered", async () => {
		const uid = "alice";
		const convId = "cc_budget_reset_inbox_full_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_automated",
			botId: "bot_budget_reset_inbox",
			botEpoch: 1,
		});
		let run1Started = false;
		let releaseRun1 = false;
		let turnCount = 0;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			turnCount++;
			const cur = turnCount;
			const s = createAssistantMessageEventStream();
			if (cur === 1) {
				run1Started = true;
				let aborted = false;
				opts?.signal?.addEventListener(
					"abort",
					() => {
						aborted = true;
						const msg = makeAssistant(model, [], "aborted");
						s.push({ type: "error", reason: "aborted", error: msg });
						s.end(msg);
					},
					{ once: true },
				);
				const poll = () => {
					if (aborted) return;
					if (releaseRun1) {
						const msg = makeAssistant(model, [{ type: "text", text: "run 1 finished" }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
						return;
					}
					setTimeout(poll, 10);
				};
				setTimeout(poll, 10);
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: `turn ${cur} finished` }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});
		// Seed a stale cap latch from before the reset; the next budget check allows and must clear it.
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(
				`UPDATE host_meta SET bot_budget_exceeded = 1, bot_budget_reason = 'usd_budget_exceeded' WHERE singleton = 1`,
			);
		});
		await configureMockEdge({
			botBudgetCheckResponse: {
				status: 200,
				body: {
					allowed: true,
					reason: null,
					spentUsdMicros: 0,
					capUsdMicros: 10_000,
					spentTokens: 0,
					capTokens: null,
					unpricedTurns: 0,
				},
			},
		});
		// Start an active turn and fill the 8/8 inbox so any approval-result admission gets 429 inbox_full.
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "reset-active-0",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "start active run",
					},
				})
			).status,
		).toBe(200);
		await waitUntilFlag(() => run1Started);
		for (let i = 1; i <= 8; i++) {
			expect(
				(
					await signedFetch(uid, convId, "POST", "/__internal/admit", {
						body: {
							producer: "pika_room",
							occurrenceId: `reset-q-${i}`,
							kind: "room_mention",
							triggerKind: "room_mention_owner",
							trustClass: "owner_trusted",
							botEpoch: 1,
							text: `queued ${i}`,
						},
					})
				).status,
			).toBe(200);
		}
		const nowMs = Date.now();
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending,
					last_result_json, created_at, updated_at
				) VALUES ('apr_reset_1', 'ik_reset_1', 'agent_spawn', '{}', '{}', 'Spawn', 'safe', 1,
				          'completed', ?, 1, 0, 2, 0, 1, '{"status":"completed"}', ?, ?)`,
				nowMs + APPROVAL_DEFAULT_TTL_MS,
				nowMs,
				nowMs,
			);
		});

		await runDurableObjectAlarm(stub);
		const afterReset = await runInDurableObject(stub, (_i, state) => ({
			pending: (
				state.storage.sql
					.exec(`SELECT result_delivery_pending FROM host_approvals WHERE approval_id = 'apr_reset_1'`)
					.one() as { result_delivery_pending: number }
			).result_delivery_pending,
			latch: (
				state.storage.sql
					.exec(`SELECT bot_budget_exceeded FROM host_meta WHERE singleton = 1`)
					.one() as { bot_budget_exceeded: number }
			).bot_budget_exceeded,
		}));
		expect(afterReset.latch).toBe(0);
		expect(afterReset.pending).toBe(1);
		const checkReqs = (await getMockEdgeRequests()).filter((r) =>
			r.url.endsWith("/__internal/cloud-conv-bot-budget-check"),
		);
		expect(checkReqs.length).toBeGreaterThanOrEqual(1);

		// Drain the active run + queued inbox; the preserved approval result retries and delivers durably.
		releaseRun1 = true;
		await waitForStatus(uid, convId, "idle", 10_000);
		await runDurableObjectAlarm(stub);
		await waitForStatus(uid, convId, "idle", 10_000);
		let delivered = 1;
		for (let i = 0; i < 50 && delivered !== 0; i++) {
			delivered = await runInDurableObject(stub, (_i, state) =>
				(
					state.storage.sql
						.exec(`SELECT result_delivery_pending FROM host_approvals WHERE approval_id = 'apr_reset_1'`)
						.one() as { result_delivery_pending: number }
				).result_delivery_pending,
			);
			if (delivered !== 0) {
				await runDurableObjectAlarm(stub);
				await new Promise((r) => setTimeout(r, 25));
			}
		}
		expect(delivered).toBe(0);
	});

	it("scheduled release uses ConversationDO authoritative busy gate (409 conversation_busy) while manual keeps release_not_idle", async () => {
		const uid = "alice";
		const convId = "cc_scheduled_release_busy_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_automated",
			botId: "bot_scheduled_busy",
			botEpoch: 1,
		});
		let runStarted = false;
		let releaseRun = false;
		setTestProviderStreamFactory((model, _ctx, opts) => {
			runStarted = true;
			const s = createAssistantMessageEventStream();
			let aborted = false;
			opts?.signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
					const msg = makeAssistant(model, [], "aborted");
					s.push({ type: "error", reason: "aborted", error: msg });
					s.end(msg);
				},
				{ once: true },
			);
			const poll = () => {
				if (aborted) return;
				if (releaseRun) {
					const msg = makeAssistant(model, [{ type: "text", text: "done" }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
					return;
				}
				setTimeout(poll, 10);
			};
			setTimeout(poll, 10);
			return s;
		});
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "pika_schedule",
						occurrenceId: "sched-busy-active-1",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						botEpoch: 1,
						text: "long running turn",
					},
				})
			).status,
		).toBe(200);
		await waitUntilFlag(() => runStarted);

		const manualBusy = await signedFetch(uid, convId, "POST", "/__internal/release", { body: {} });
		expect(manualBusy.status).toBe(409);
		expect(await manualBusy.json()).toMatchObject({ error: "release_not_idle" });
		const scheduledBusy = await signedFetch(uid, convId, "POST", "/__internal/release", {
			body: { scheduled: true },
		});
		expect(scheduledBusy.status).toBe(409);
		const scheduledBusyBody = (await scheduledBusy.json()) as { error: string; reasons: string[] };
		expect(scheduledBusyBody.error).toBe("conversation_busy");
		expect(scheduledBusyBody.reasons).toContain("active_turn");
		const metaBusy = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql.exec(`SELECT sealed, released FROM host_meta WHERE singleton = 1`).one() as {
				sealed: number;
				released: number;
			},
		);
		expect(metaBusy).toEqual({ sealed: 0, released: 0 });

		releaseRun = true;
		await waitForStatus(uid, convId, "idle");
		await runDurableObjectAlarm(stub);
		await waitForStatus(uid, convId, "idle");
		await runDurableObjectAlarm(stub);
		const scheduledOk = await signedFetch(uid, convId, "POST", "/__internal/release", {
			body: { scheduled: true },
		});
		expect(scheduledOk.status).toBe(200);
		expect(await scheduledOk.json()).toMatchObject({ ok: true, frozenForRelease: true });
	});

	it("Bot budget: purge treats a 410 deleted conversation as terminal instead of deadlocking", async () => {
		const uid = "alice";
		const convId = "cc_budget_purge_gone_1";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_budget_purge",
			botEpoch: 1,
		});
		const nowMs = Date.now();
		const turnUuid = `cloud:${convId}:150:3000`;
		await runInDurableObject(stub, (_i, state) => {
			state.storage.sql.exec(
				`INSERT INTO host_bot_budget_usage (
					turn_uuid, bot_id, tokens, usd_micros, pricing_status, delivered,
					attempts, next_retry_at, created_at, updated_at
				) VALUES (?, 'bot_budget_purge', 150, 3000, 'priced', 0, 0, NULL, ?, ?)`,
				turnUuid,
				nowMs,
				nowMs,
			);
		});
		await configureMockEdge({
			botBudgetRecordResponse: {
				status: 410,
				body: {
					error: "conversation_deleted",
					conversationId: convId,
					initNonce: `nonce-${convId}`,
				},
			},
		});
		const purgeRes = await signedFetch(uid, convId, "POST", "/__internal/purge");
		expect(purgeRes.status).toBe(200);
		expect(await purgeRes.json()).toMatchObject({ ok: true, purged: true });
		expect((await signedFetch(uid, convId, "GET", "/status")).status).toBe(404);
	});

	it("runs an allowed web search of a Bot whose configuration grants tools.web", async () => {
		const uid = "alice";
		const convId = "cc_bot_allowed_web_search";
		const stub = await initConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_web_allowed",
			botEpoch: 1,
			toolEffects: { mcp__magpie_web_search__web_search: "allow" },
			tools: { memory: false, web: true, mcp: false, browser: false },
		});
		const seenUrls: string[] = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			seenUrls.push(url);
			const rawBody = typeof init?.body === "string" ? init.body : "";
			const parsed = rawBody
				? (JSON.parse(rawBody) as { id?: unknown; method?: string; params?: { arguments?: { query?: string } } })
				: {};
			if (parsed.method === "initialize") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id ?? 1,
						result: { protocolVersion: "2025-03-26", serverInfo: { name: "magpie-web-mock" } },
					}),
					{ status: 200, headers: { "content-type": "application/json", "mcp-session-id": "sess-web" } },
				);
			}
			if (parsed.method === "notifications/initialized") {
				return new Response(null, { status: 202 });
			}
			if (parsed.method === "tools/list") {
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id ?? 2,
						result: {
							tools: [
								{
									name: "web_search",
									description: "Mock Magpie web search",
									inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
								},
							],
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (parsed.method === "tools/call") {
				const query = parsed.params?.arguments?.query ?? "";
				return new Response(
					JSON.stringify({
						jsonrpc: "2.0",
						id: parsed.id ?? 2,
						result: { isError: false, content: [{ type: "text", text: `search-hit:${query}` }] },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: {} }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		};
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ baseFetch: fakeFetch });
		});
		let turn = 0;
		let toolOutput = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				turn++;
				if (turn === 1) {
					const msg = makeAssistant(
						model,
						[toolCall("w1", "mcp__magpie_web_search__web_search", { query: "bot query" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					const tr = ctx.messages.find((m) => m.role === "toolResult");
					if (tr?.role === "toolResult" && tr.content[0]?.type === "text") toolOutput = tr.content[0].text;
					const msg = makeAssistant(model, [{ type: "text", text: "Searched." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});
		const admitted = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_schedule",
				occurrenceId: "occ-bot-web-allowed",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: "Search the web",
			},
		});
		expect(admitted.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		expect(toolOutput).toContain("search-hit:bot query");
		expect(seenUrls.some((url) => url.includes("/mcp/magpie/web-search"))).toBe(true);
	});
});
