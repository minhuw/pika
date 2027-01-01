import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPROVAL_CALL_MAX_BYTES } from "../src/approval-call.ts";
import { deriveDoName, signCloudConvHeaders, utf8ByteLength } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import {
	APPROVAL_DEFAULT_TTL_MS,
	type CloudModelDescriptor,
	type CloudOwnerKind,
	type Env,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-approval-call",
	name: "GPT Approval Call",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
};

const CALL_KEYS = [
	"approvalId",
	"args",
	"argsBytes",
	"botId",
	"complete",
	"conversationId",
	"createdAt",
	"destination",
	"expiresAt",
	"outcome",
	"state",
	"target",
	"toolName",
	"updatedAt",
].sort();

async function signedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	opts?: { body?: unknown; scopeExtra?: string },
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra: opts?.scopeExtra,
	});
	return SELF.fetch(
		`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}`,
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

function makeAssistant(
	model: Model<Api>,
	content: AssistantMessage["content"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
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

async function initConv(
	uid: string,
	convId: string,
	opts?: { ownerKind?: CloudOwnerKind; botId?: string | null },
): Promise<DurableObjectStub> {
	const nonce = `nonce-${convId}`;
	const ownerKind = opts?.ownerKind ?? "bot_persistent";
	const botId = opts?.botId !== undefined ? opts.botId : ownerKind === "human" ? null : "bot_call_1";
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
				dataAccessMode: "unrestricted",
				paused: false,
				ownerKind,
				botId,
				botEpoch: 1,
				trustClass: "owner_trusted",
				toolEffects: { agent_spawn: "ask" },
				provider: MODEL_META.provider,
				model: MODEL_META.id,
				thinking: "off",
				serviceTier: "standard",
				tools: { memory: true, web: false, mcp: false, browser: false },
				modelMeta: MODEL_META,
				magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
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
			trustClass: "owner_trusted",
			botEpoch: 1,
			toolEffects: { agent_spawn: "ask" },
			tools: { memory: true, web: false, mcp: false, browser: false },
			modelMeta: MODEL_META,
		},
	});
	expect(resp.status).toBe(200);
	return stub;
}

interface SeedApprovalOptions {
	approvalId: string;
	state?: string;
	lastResultJson?: string | null;
	normalizedArgsJson?: string;
	frozenPolicyTargetJson?: string;
	toolName?: string;
	nowMs?: number;
	expiresAt?: number;
}

async function seedApproval(
	stub: DurableObjectStub,
	opts: SeedApprovalOptions,
): Promise<void> {
	const nowMs = opts.nowMs ?? 1_750_000_000_000;
	await runInDurableObject(stub, (_instance, state) => {
		state.storage.sql.exec(
			`INSERT INTO host_approvals (
				approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
				target_summary, replay_safety, bot_epoch, state, expires_at,
				external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending,
				last_result_json, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, 'safe', 1, ?, ?, 0, 0, 1, 0, 0, ?, ?, ?)`,
			opts.approvalId,
			`intent_${opts.approvalId}`,
			opts.toolName ?? "document_edit",
			opts.normalizedArgsJson ?? JSON.stringify({ documentId: "doc_1" }),
			opts.frozenPolicyTargetJson ?? JSON.stringify({ toolName: "document_edit", documentId: "doc_1" }),
			"Edit Notes.md",
			opts.state ?? "open",
			opts.expiresAt ?? nowMs + APPROVAL_DEFAULT_TTL_MS,
			opts.lastResultJson ?? null,
			nowMs,
			nowMs,
		);
	});
}

async function getCall(
	uid: string,
	convId: string,
	approvalId: string,
): Promise<Record<string, unknown>> {
	const resp = await signedFetch(uid, convId, "POST", "/__internal/approval-call", {
		body: { approvalId },
	});
	expect(resp.status).toBe(200);
	const body = (await resp.json()) as Record<string, unknown>;
	expect(Object.keys(body).sort()).toEqual(CALL_KEYS);
	expect(typeof body.approvalId).toBe("string");
	expect(typeof body.conversationId).toBe("string");
	expect(body.botId === null || typeof body.botId === "string").toBe(true);
	expect(typeof body.toolName).toBe("string");
	expect(typeof body.state).toBe("string");
	expect(typeof body.createdAt).toBe("number");
	expect(typeof body.updatedAt).toBe("number");
	expect(typeof body.expiresAt).toBe("number");
	expect(typeof body.complete).toBe("boolean");
	expect(typeof body.argsBytes).toBe("number");
	expect(body.args === null || (typeof body.args === "object" && !Array.isArray(body.args))).toBe(true);
	expect(body.target === null || (typeof body.target === "object" && !Array.isArray(body.target))).toBe(true);
	expect(body.destination === null || typeof body.destination === "object").toBe(true);
	expect(body.outcome === null || typeof body.outcome === "string").toBe(true);
	if (typeof body.outcome === "string") {
		expect(body.outcome.length).toBeLessThanOrEqual(160);
	}
	return body;
}

describe("POST /__internal/approval-call", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("returns the call of an open approval and every fixed outcome, never the result", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_outcomes";
		const stub = await initConv(uid, convId, { botId: "bot_outcomes" });

		const cases: Array<{
			id: string;
			state: string;
			lastResultJson: string | null;
			outcome: string | null;
		}> = [
			{ id: "apr_open", state: "open", lastResultJson: null, outcome: null },
			{ id: "apr_executing", state: "executing", lastResultJson: null, outcome: null },
			{
				id: "apr_completed_ok",
				state: "completed",
				lastResultJson: JSON.stringify({ ok: true, text: "SECRET_TOOL_RESULT" }),
				outcome: "The tool finished.",
			},
			{
				id: "apr_completed_is_error",
				state: "completed",
				lastResultJson: JSON.stringify({ isError: true, text: "SECRET_TOOL_RESULT" }),
				outcome: "The tool reported an error.",
			},
			{
				id: "apr_completed_not_ok",
				state: "completed",
				lastResultJson: JSON.stringify({ ok: false, text: "SECRET_TOOL_RESULT" }),
				outcome: "The tool reported an error.",
			},
			{
				id: "apr_completed_403",
				state: "completed",
				lastResultJson: JSON.stringify({ error: "forbidden", message: "cloud control is off" }),
				outcome: "The tool reported an error.",
			},
			{
				id: "apr_completed_409",
				state: "completed",
				lastResultJson: JSON.stringify({ error: "conflict", message: "agent is busy" }),
				outcome: "The tool reported an error.",
			},
			{
				id: "apr_completed_ok_with_error",
				state: "completed",
				lastResultJson: JSON.stringify({ ok: true, error: "not_an_error", text: "SECRET_TOOL_RESULT" }),
				outcome: "The tool finished.",
			},
			{
				id: "apr_completed_broken",
				state: "completed",
				lastResultJson: "{not json SECRET_TOOL_RESULT",
				outcome: "The tool finished.",
			},
			{
				id: "apr_unknown",
				state: "unknown",
				lastResultJson: JSON.stringify({ status: "unknown", reason: "evicted_unsafe_tool" }),
				outcome: "It may have run. The result is not known.",
			},
			{
				id: "apr_expired",
				state: "expired",
				lastResultJson: JSON.stringify({ status: "expired", reason: "deadline_reached" }),
				outcome: "It expired and did not run.",
			},
			{
				id: "apr_cancelled_paused",
				state: "cancelled",
				lastResultJson: JSON.stringify({ status: "cancelled", reason: "bot_paused" }),
				outcome: "The Bot was paused. It did not run.",
			},
			{
				id: "apr_cancelled_destination_changed",
				state: "cancelled",
				lastResultJson: JSON.stringify({ status: "cancelled", reason: "destination_changed" }),
				outcome: "The address changed or was not recorded. It did not run.",
			},
			{
				id: "apr_cancelled_destination_not_recorded",
				state: "cancelled",
				lastResultJson: JSON.stringify({ status: "cancelled", reason: "destination_not_recorded" }),
				outcome: "The address changed or was not recorded. It did not run.",
			},
			{
				id: "apr_cancelled_other",
				state: "cancelled",
				lastResultJson: JSON.stringify({ status: "cancelled", reason: "owner_abort" }),
				outcome: "It was cancelled and did not run.",
			},
			{
				id: "apr_denied_policy",
				state: "denied",
				lastResultJson: JSON.stringify({ status: "denied", reason: "policy_denied" }),
				outcome: "The Bot's rules refuse this call. It did not run.",
			},
			{
				id: "apr_denied_owner",
				state: "denied",
				lastResultJson: JSON.stringify({ status: "denied", reason: "owner_denied" }),
				outcome: "It was denied and did not run.",
			},
		];
		for (const c of cases) {
			await seedApproval(stub, {
				approvalId: c.id,
				state: c.state,
				lastResultJson: c.lastResultJson,
			});
		}

		for (const c of cases) {
			const call = await getCall(uid, convId, c.id);
			expect(call.approvalId).toBe(c.id);
			expect(call.conversationId).toBe(convId);
			expect(call.botId).toBe("bot_outcomes");
			expect(call.toolName).toBe("document_edit");
			expect(call.state).toBe(c.state);
			expect(call.createdAt).toBe(1_750_000_000_000);
			expect(call.updatedAt).toBe(1_750_000_000_000);
			expect(call.expiresAt).toBe(1_750_000_000_000 + APPROVAL_DEFAULT_TTL_MS);
			expect(call.complete).toBe(true);
			const open = c.state === "open" || c.state === "executing";
			expect(call.args).toEqual(open ? { documentId: "doc_1" } : null);
			expect(call.target).toEqual(open ? { toolName: "document_edit", documentId: "doc_1" } : null);
			expect(call.argsBytes).toBe(utf8ByteLength(JSON.stringify({ documentId: "doc_1" })));
			expect(call.destination).toBeNull();
			expect(call.outcome).toBe(c.outcome);
			expect(JSON.stringify(call)).not.toContain("SECRET_TOOL_RESULT");
			expect(JSON.stringify(call)).not.toContain("last_result_json");
			expect(JSON.stringify(call)).not.toContain("lastResultJson");
			expect(call).not.toHaveProperty("result");
		}
	});

	it("cuts args and target at 262,144 UTF-8 bytes and counts argsBytes in UTF-8", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_sizes";
		const stub = await initConv(uid, convId);
		const prefix = '{"a":"';
		const suffix = '"}';
		const target = "{}";
		expect(utf8ByteLength(target)).toBe(2);

		const exactArgs = `${prefix}${"x".repeat(APPROVAL_CALL_MAX_BYTES - 2 - utf8ByteLength(prefix) - utf8ByteLength(suffix))}${suffix}`;
		expect(utf8ByteLength(exactArgs)).toBe(APPROVAL_CALL_MAX_BYTES - 2);
		await seedApproval(stub, {
			approvalId: "apr_exact",
			normalizedArgsJson: exactArgs,
			frozenPolicyTargetJson: target,
		});

		const overArgs = `${prefix}${"x".repeat(APPROVAL_CALL_MAX_BYTES - 1 - utf8ByteLength(prefix) - utf8ByteLength(suffix))}${suffix}`;
		expect(utf8ByteLength(overArgs)).toBe(APPROVAL_CALL_MAX_BYTES - 1);
		await seedApproval(stub, {
			approvalId: "apr_over",
			normalizedArgsJson: overArgs,
			frozenPolicyTargetJson: target,
		});

		const multibyteArgs = `${prefix}${"中".repeat((APPROVAL_CALL_MAX_BYTES - 2 - utf8ByteLength(prefix) - utf8ByteLength(suffix)) / 3)}${suffix}`;
		expect(utf8ByteLength(multibyteArgs)).toBeLessThanOrEqual(APPROVAL_CALL_MAX_BYTES - 2);
		expect(utf8ByteLength(multibyteArgs)).toBeGreaterThan(APPROVAL_CALL_MAX_BYTES - 5);
		await seedApproval(stub, {
			approvalId: "apr_utf8",
			normalizedArgsJson: multibyteArgs,
			frozenPolicyTargetJson: target,
		});

		const exact = await getCall(uid, convId, "apr_exact");
		expect(exact.complete).toBe(true);
		expect(exact.argsBytes).toBe(APPROVAL_CALL_MAX_BYTES - 2);
		expect(exact.args).toEqual({ a: "x".repeat(APPROVAL_CALL_MAX_BYTES - 2 - utf8ByteLength(prefix) - utf8ByteLength(suffix)) });
		expect(exact.target).toEqual({});

		const over = await getCall(uid, convId, "apr_over");
		expect(over.complete).toBe(false);
		expect(over.argsBytes).toBe(APPROVAL_CALL_MAX_BYTES - 1);
		expect(over.args).toBeNull();
		expect(over.target).toBeNull();

		const utf8 = await getCall(uid, convId, "apr_utf8");
		expect(utf8.complete).toBe(true);
		expect(utf8.argsBytes).toBe(utf8ByteLength(multibyteArgs));
		expect(utf8.args).not.toBeNull();
	});

	it("returns null args when the stored arguments are not an object", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_args";
		const stub = await initConv(uid, convId);
		for (const [id, raw] of [
			["apr_array", "[1,2,3]"],
			["apr_string", '"text"'],
			["apr_null", "null"],
			["apr_number", "42"],
			["apr_broken", "{broken"],
		] as const) {
			await seedApproval(stub, {
				approvalId: id,
				normalizedArgsJson: raw,
				frozenPolicyTargetJson: "{}",
			});
			const call = await getCall(uid, convId, id);
			expect(call.complete).toBe(true);
			expect(call.args).toBeNull();
			expect(call.argsBytes).toBe(utf8ByteLength(raw));
			expect(call.target).toEqual({});
		}
		await seedApproval(stub, {
			approvalId: "apr_bad_target",
			normalizedArgsJson: "{}",
			frozenPolicyTargetJson: "[1]",
		});
		const badTarget = await getCall(uid, convId, "apr_bad_target");
		expect(badTarget.args).toEqual({});
		expect(badTarget.target).toBeNull();
	});

	it("reads the R1 destination record without its digest, on NULL or broken JSON", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_destination";
		const stub = await initConv(uid, convId);
		const records: Array<[string, string | null, unknown]> = [
			["apr_dest_null", null, null],
			[
				"apr_dest_mcp",
				JSON.stringify({
					v: 1,
					kind: "mcp",
					serverId: "github",
					url: "https://host/path",
					query: false,
					digest: "DIGEST_SHOULD_NOT_APPEAR",
				}),
				{ serverId: "github", url: "https://host/path", query: false },
			],
			[
				"apr_dest_web_search",
				JSON.stringify({
					v: 1,
					kind: "web_search",
					serverId: null,
					url: "https://magpie.example.com/mcp/magpie/web-search",
					query: true,
					digest: "DIGEST_SHOULD_NOT_APPEAR",
				}),
				{ serverId: null, url: "https://magpie.example.com/mcp/magpie/web-search", query: true },
			],
			["apr_dest_broken", "{broken", null],
			[
				"apr_dest_other_version",
				JSON.stringify({ v: 2, kind: "mcp", serverId: "github", url: "https://host/path", query: false, digest: "d" }),
				null,
			],
			[
				"apr_dest_other_kind",
				JSON.stringify({ v: 1, kind: "other", serverId: "github", url: "https://host/path", query: false, digest: "d" }),
				null,
			],
			[
				"apr_dest_bad_server",
				JSON.stringify({ v: 1, kind: "mcp", serverId: 5, url: "https://host/path", query: false, digest: "d" }),
				null,
			],
			[
				"apr_dest_missing_query",
				JSON.stringify({ v: 1, kind: "mcp", serverId: "github", url: "https://host/path", digest: "d" }),
				null,
			],
			["apr_dest_array", "[]", null],
		];
		for (const [id] of records) {
			await seedApproval(stub, { approvalId: id });
		}
		for (const [id, raw] of records) {
			await runInDurableObject(stub, (_instance, state) => {
				state.storage.sql.exec(
					`UPDATE host_approvals SET destination_json = ? WHERE approval_id = ?`,
					raw,
					id,
				);
			});
		}
		for (const [id, , expected] of records) {
			const call = await getCall(uid, convId, id);
			expect(call.destination, id).toEqual(expected);
			expect(JSON.stringify(call)).not.toContain("DIGEST_SHOULD_NOT_APPEAR");
			expect(call).not.toHaveProperty("digest");
		}
	});

	it("answers while the approved call is running, then gives only the state and outcome", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_running";
		const stub = await initConv(uid, convId);
		const frozenTarget = { toolName: "agent_spawn", nodeId: "node_1" };
		await seedApproval(stub, {
			approvalId: "apr_running",
			toolName: "agent_spawn",
			normalizedArgsJson: JSON.stringify({ nodeId: "node_1" }),
			frozenPolicyTargetJson: JSON.stringify(frozenTarget),
		});

		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		let releaseResolve: (() => void) | undefined;
		const release = new Promise<void>((resolve) => {
			releaseResolve = resolve;
		});
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: "done" }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({
				now: () => 1_750_000_000_000,
				onExecuteApprovedToolForTest: async () => {
					startedResolve?.();
					await release;
					return { externalReceipt: true, result: { ok: true, text: "SECRET_APPROVED_RESULT" } };
				},
			});
		});

		const approvePromise = signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: "apr_running",
				snapshot: {
					approvalId: "apr_running",
					frozenPolicyTarget: frozenTarget,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			},
		});
		await started;
		const running = await getCall(uid, convId, "apr_running");
		expect(running.state).toBe("executing");
		expect(running.outcome).toBeNull();
		expect(JSON.stringify(running)).not.toContain("SECRET_APPROVED_RESULT");

		releaseResolve?.();
		const approveResp = await approvePromise;
		expect(approveResp.status).toBe(200);

		const completed = await getCall(uid, convId, "apr_running");
		expect(completed.state).toBe("completed");
		expect(completed.outcome).toBe("The tool finished.");
		expect(completed.args).toBeNull();
		expect(completed.target).toBeNull();
		expect(JSON.stringify(completed)).not.toContain("SECRET_APPROVED_RESULT");
	});

	it("refuses a missing approval or bad body and is authenticated like other internal routes", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_errors";
		await initConv(uid, convId);

		const missing = await signedFetch(uid, convId, "POST", "/__internal/approval-call", {
			body: { approvalId: "apr_missing" },
		});
		expect(missing.status).toBe(404);
		expect(((await missing.json()) as { error: string }).error).toBe("approval_not_found");

		const blank = await signedFetch(uid, convId, "POST", "/__internal/approval-call", {
			body: { approvalId: "  " },
		});
		expect(blank.status).toBe(400);
		const tooLong = await signedFetch(uid, convId, "POST", "/__internal/approval-call", {
			body: { approvalId: "a".repeat(129) },
		});
		expect(tooLong.status).toBe(400);
		const invalid = await signedFetch(uid, convId, "POST", "/__internal/approval-call", {
			body: null,
		});
		expect(invalid.status).toBe(400);

		const uninitConv = "cc_approval_call_uninit";
		const uninit = await signedFetch(uid, uninitConv, "POST", "/__internal/approval-call", {
			body: { approvalId: "apr_missing" },
		});
		expect(uninit.status).toBe(404);
		expect(((await uninit.json()) as { error: string }).error).toBe("not_found");

		const unsigned = await SELF.fetch(
			`https://pika-conv.internal/u/${uid}/conversations/${convId}/__internal/approval-call`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ approvalId: "apr_missing" }),
			},
		);
		expect(unsigned.status).toBe(400);
		expect(((await unsigned.json()) as { error: string }).error).toBe("unsupported_protocol_version");
	});

	it("adds destination_json to a 0.12.0 host_approvals table before use and keeps its rows", async () => {
		const uid = "alice";
		const convId = "cc_approval_call_upgrade_012";
		const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
		await runInDurableObject(stub, (_instance, state) => {
			state.storage.sql.exec(
				`CREATE TABLE host_approvals (
					approval_id TEXT PRIMARY KEY,
					intent_key TEXT NOT NULL UNIQUE,
					tool_name TEXT NOT NULL,
					normalized_args_json TEXT NOT NULL,
					frozen_policy_target_json TEXT NOT NULL,
					target_summary TEXT NOT NULL,
					replay_safety TEXT NOT NULL CHECK(replay_safety IN ('safe', 'unsafe')),
					bot_epoch INTEGER NOT NULL,
					state TEXT NOT NULL CHECK(state IN ('open', 'executing', 'completed', 'denied', 'expired', 'cancelled', 'unknown')),
					expires_at INTEGER NOT NULL,
					external_receipt INTEGER NOT NULL DEFAULT 0 CHECK(external_receipt IN (0, 1)),
					exec_recovery INTEGER NOT NULL DEFAULT 0 CHECK(exec_recovery IN (0, 1)),
					proj_rev INTEGER NOT NULL DEFAULT 1,
					proj_dirty INTEGER NOT NULL DEFAULT 1 CHECK(proj_dirty IN (0, 1)),
					result_delivery_pending INTEGER NOT NULL DEFAULT 0 CHECK(result_delivery_pending IN (0, 1)),
					last_result_json TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				) STRICT`,
			);
			state.storage.sql.exec(
				`CREATE INDEX idx_host_approvals_state ON host_approvals(state)`,
			);
			state.storage.sql.exec(
				`INSERT INTO host_approvals (
					approval_id, intent_key, tool_name, normalized_args_json, frozen_policy_target_json,
					target_summary, replay_safety, bot_epoch, state, expires_at,
					external_receipt, exec_recovery, proj_rev, proj_dirty, result_delivery_pending,
					last_result_json, created_at, updated_at
				) VALUES ('apr_old_012', 'ik_old_012', 'document_edit', '{"documentId":"doc_1"}',
					'{"toolName":"document_edit","documentId":"doc_1"}', 'Edit Notes.md', 'safe', 1,
					'open', 1767003600000, 0, 0, 1, 0, 0, NULL, 1767000000000, 1767000000000)`,
			);
		});
		const upgradedStub = await initConv(uid, convId);
		const columns = await runInDurableObject(upgradedStub, (_instance, state) =>
			[...state.storage.sql.exec(`PRAGMA table_info(host_approvals)`)].map(
				(row) => String((row as unknown as { name: string }).name),
			),
		);
		expect(columns).toContain("destination_json");
		const row = await runInDurableObject(upgradedStub, (_instance, state) =>
			state.storage.sql
				.exec(`SELECT approval_id, state, destination_json FROM host_approvals WHERE approval_id = 'apr_old_012'`)
				.one() as unknown as { approval_id: string; state: string; destination_json: string | null },
		);
		expect(row).toEqual({ approval_id: "apr_old_012", state: "open", destination_json: null });
		const call = await getCall(uid, convId, "apr_old_012");
		expect(call.destination).toBeNull();
	});
});
