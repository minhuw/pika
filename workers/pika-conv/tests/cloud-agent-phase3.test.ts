import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { JsonObject } from "@earendil-works/pi-durable";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	deriveDoName,
	signCloudConvHeaders,
	utf8ByteLength,
	verifyCloudConvRequest,
} from "../src/auth.ts";
import {
	type CloudAgentToolHost,
	createCloudAgentTools,
	formatNodeListBounded,
	formatRpcError,
	normalizeExecFloor,
} from "../src/cloud-agents.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import { measureToolResultJsonBytes } from "../src/mcp.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import {
	CLOUD_AGENT_MUTATING_OP_EXPIRES_MS,
	CLOUD_AGENT_READ_OP_EXPIRES_MS,
	type CloudDataAccessMode,
	type CloudModelDescriptor,
	type CloudOwnerKind,
	type Env,
	type InternalAdmitRequestBody,
	MAX_TOOL_OUTPUT_BYTES,
	NODE_LIST_MAX_OUTPUT_BYTES,
	type PolicyEffect,
	type TriggerKind,
	type TrustClass,
} from "../src/types.ts";

const typedEnv = env as unknown as Env;

const MODEL_META: CloudModelDescriptor = {
	id: "gpt-v011-p3",
	name: "GPT v0.11 Phase 3",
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

async function initBotConv(
	uid: string,
	convId: string,
	opts?: {
		ownerKind?: CloudOwnerKind;
		botId?: string | null;
		trustClass?: TrustClass;
		projectId?: string | null;
		botEpoch?: number;
		toolEffects?: Record<string, PolicyEffect> | null;
		snapshotRev?: number;
	},
): Promise<DurableObjectStub> {
	const nonce = `nonce-${convId}`;
	const ownerKind = opts?.ownerKind ?? "bot_persistent";
	const botId = opts?.botId !== undefined ? opts.botId : "bot_p3";
	const trustClass = opts?.trustClass ?? "owner_trusted";
	const projectId = opts?.projectId ?? null;
	const botEpoch = opts?.botEpoch ?? 2;
	const tools = { memory: false, web: false, mcp: false, browser: false, nodes: true, waits: true };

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
				botEpoch,
				trustClass,
				projectId,
				soulMd: null,
				toolEffects: opts?.toolEffects ?? null,
				provider: MODEL_META.provider,
				model: MODEL_META.id,
				snapshotRev: opts?.snapshotRev ?? 11,
				thinking: "off",
				serviceTier: "standard",
				tools,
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
			trustClass,
			projectId,
			botEpoch,
			toolEffects: opts?.toolEffects ?? undefined,
			tools,
			dataAccessMode: "unrestricted",
			modelMeta: MODEL_META,
		},
	});
	expect(resp.status).toBe(200);
	return stub;
}

describe("RFC-015 Phase 3: Cloud↔Node Dispatch Envelopes, Handles, Structured Errors, & agent_event Admission", () => {
	beforeEach(async () => {
		await resetMockEdge();
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it("sends complete signed POST /__internal/cloud-agent envelopes with frozen expiresAt, turn context, normalized execFloor, and returns full bounded handle payloads", async () => {
		// Verify pure execFloor normalization helper
		expect(normalizeExecFloor("read-only")).toBe("read-only");
		expect(normalizeExecFloor("read_only")).toBe("read-only");
		expect(normalizeExecFloor("propose-only")).toBe("propose-only");
		expect(normalizeExecFloor("propose_only")).toBe("propose-only");
		expect(normalizeExecFloor("full")).toBe("full");
		expect(normalizeExecFloor("admin")).toBeUndefined();
		expect(normalizeExecFloor("")).toBeUndefined();
		expect(normalizeExecFloor(42)).toBeUndefined();

		const captured: Array<{ request: Request; body: Record<string, unknown> }> = [];
		const responses: Response[] = [];
		let clockMs = 1_760_000_000_000;
		let mode: CloudDataAccessMode = "unrestricted";
		let activeAdmissionId: string | null = "adm_turn_ctx_99";
		const triggerKind: TriggerKind = "owner_doc_batch";
		const projectId: string | null = "proj_core";
		const trustClass: TrustClass = "owner_trusted";
		const targetDocId: string | null = "doc_spec_15";
		const targetRoom: string | null = "eng-infra";
		const activeBotEpoch = 4;

		const fakeEnv: Env = {
			...typedEnv,
			PIKA_EDGE: {
				fetch: async (input: string, init?: RequestInit) => {
					const req = new Request(input, init);
					const raw = await req.clone().text();
					const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
					captured.push({ request: req, body });
					return responses.shift() ?? Response.json({ ok: true });
				},
			} as unknown as Fetcher,
		};

		const host: CloudAgentToolHost = {
			env: fakeEnv,
			uid: "alice",
			conversationId: "cc_p3_env_001",
			now: () => clockMs,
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
			getOwnerKind: () => "bot_persistent",
			getBotId: () => "bot_p3_coder",
			getBotEpoch: () => activeBotEpoch,
			getTriggerKind: () => triggerKind,
			getProjectId: () => projectId,
			getTrustClass: () => trustClass,
			getTargetDocId: () => targetDocId,
			getTargetRoom: () => targetRoom,
			getToolEffect: () => "allow",
			getModelConfig: () => ({ provider: "magpie", model: "gpt-v011-p3", snapshotRev: 17 }),
			resolveActiveTurnContext: async () => ({
				botEpoch: activeBotEpoch,
				triggerKind,
				targetDocId,
				targetRoom,
				projectId,
				trustClass,
				admissionId: activeAdmissionId,
			}),
		};

		const tools = createCloudAgentTools(host, async () => ({
			kind: "sleep",
			until: clockMs + 1000,
			signals: [],
			checkpoint: { budgetYields: 1 },
		}));
		const runTool = (name: string, args: JsonObject, taskId = 101, runEpoch = 19) =>
			tools
				.find((t) => t.name === name)!
				.execute(
					args,
					{ taskId, conversationId: 1, snapshot: async () => ({ run: { first: runEpoch } }) } as never,
					BACKGROUND_CONTEXT,
				) as Promise<{ isError?: boolean; output: Array<{ type: string; text: string }> }>;

		const verifyLastSignedRequest = async (expectedNowMs: number) => {
			const entry = captured.at(-1)!;
			expect(entry.request.method).toBe("POST");
			expect(new URL(entry.request.url).pathname).toBe("/u/alice/__internal/cloud-agent");
			const verified = await verifyCloudConvRequest(entry.request, fakeEnv, {
				dir: "c2e",
				uid: "alice",
				convId: "cc_p3_env_001",
				relPath: "/__internal/cloud-agent",
				nowMs: expectedNowMs,
			});
			expect(verified).toMatchObject({ ok: true, timestampMs: expectedNowMs });
			return entry.body;
		};

		// 1. worktree_create (mutating -> expiresAt = now + 60_000, active turn admissionId)
		responses.push(
			Response.json({
				ok: true,
				allocationId: "alloc_wt_1",
				worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
				branch: "bot/fix-1",
				baseSha: "abc1234",
				deduplicated: false,
			}),
		);
		const wtRes = await runTool("worktree_create", {
			nodeId: "node_mac_1",
			repoKey: "repo:github.com/acme/pika",
			baseRef: "main",
			branch: "bot/fix-1",
		});
		expect(wtRes.isError).toBeUndefined();
		const wtBody = await verifyLastSignedRequest(clockMs);
		expect(wtBody).toMatchObject({
			op: "worktree.create",
			runEpoch: 19,
			taskId: "101",
			expiresAt: clockMs + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS,
			conversationId: "cc_p3_env_001",
			botId: "bot_p3_coder",
			botEpoch: 4,
			admissionId: "adm_turn_ctx_99",
			triggerKind: "owner_doc_batch",
			projectId: "proj_core",
			trustClass: "owner_trusted",
			targetDocId: "doc_spec_15",
			targetRoom: "eng-infra",
			params: {
				nodeId: "node_mac_1",
				repoKey: "repo:github.com/acme/pika",
				baseRef: "main",
				branch: "bot/fix-1",
			},
		});
		expect(String(wtBody.opId)).toMatch(/^op_[0-9a-f]{48}$/);
		expect(JSON.parse(wtRes.output[0]!.text)).toMatchObject({
			allocationId: "alloc_wt_1",
			worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
			branch: "bot/fix-1",
			baseSha: "abc1234",
			deduplicated: false,
		});

		// 2. agent_spawn with underscore alias "propose_only" -> normalizes to "propose-only",
		//    and fallback deterministic admissionId `adm_${conversationId}_${taskId}` when turn context omits it!
		activeAdmissionId = null;
		clockMs += 5_000;
		responses.push(
			Response.json({
				ok: true,
				opId: "op_echo",
				result: {
					agentId: "ag_p3_1",
					sessionId: "sess_local_1",
					controllerGeneration: 1,
					runState: "running",
					execFloor: "propose-only",
					allocationId: "alloc_wt_1",
					worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
					scratchRestricted: true,
					deduplicated: false,
				},
			}),
		);
		const spawnUnderscore = await runTool(
			"agent_spawn",
			{
				nodeId: "node_mac_1",
				prompt: "run cargo test",
				allocationId: "alloc_wt_1",
				worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
				execFloor: "propose_only",
			},
			102,
			19,
		);
		expect(spawnUnderscore.isError).toBeUndefined();
		const spawnBodyAlias = await verifyLastSignedRequest(clockMs);
		expect(spawnBodyAlias).toMatchObject({
			op: "agent.spawn",
			runEpoch: 19,
			taskId: "102",
			expiresAt: clockMs + 60_000,
			botId: "bot_p3_coder",
			botEpoch: 4,
			admissionId: "adm_cc_p3_env_001_102",
			triggerKind: "owner_doc_batch",
			projectId: "proj_core",
			trustClass: "owner_trusted",
			targetDocId: "doc_spec_15",
			targetRoom: "eng-infra",
			params: {
				nodeId: "node_mac_1",
				prompt: "run cargo test",
				allocationId: "alloc_wt_1",
				worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
				provider: "magpie",
				model: "gpt-v011-p3",
				snapshotRev: 17,
				execFloor: "propose-only",
			},
		});
		// Unwrapped cloud_agent.res handle payload preserves all handle fields!
		expect(JSON.parse(spawnUnderscore.output[0]!.text)).toMatchObject({
			agentId: "ag_p3_1",
			sessionId: "sess_local_1",
			controllerGeneration: 1,
			runState: "running",
			execFloor: "propose-only",
			allocationId: "alloc_wt_1",
			worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
			scratchRestricted: true,
			deduplicated: false,
		});

		// Same spawn with canonical "propose-only" produces identical opId!
		responses.push(
			Response.json({
				ok: true,
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				runState: "running",
				execFloor: "propose-only",
				deduplicated: true,
			}),
		);
		const spawnCanonical = await runTool(
			"agent_spawn",
			{
				nodeId: "node_mac_1",
				prompt: "run cargo test",
				allocationId: "alloc_wt_1",
				worktreePath: "/repo/.git/pika/worktrees/cloud/claim_1",
				execFloor: "propose-only",
			},
			102,
			19,
		);
		expect(spawnCanonical.isError).toBeUndefined();
		const spawnBodyCanonical = await verifyLastSignedRequest(clockMs);
		expect(spawnBodyCanonical.opId).toBe(spawnBodyAlias.opId);
		expect((spawnBodyCanonical.params as Record<string, unknown>).execFloor).toBe("propose-only");
		expect(JSON.parse(spawnCanonical.output[0]!.text)).toMatchObject({ deduplicated: true });

		// Invalid execFloor fails closed without touching PIKA_EDGE
		const prevCaptured = captured.length;
		const badFloor = await runTool("agent_spawn", {
			nodeId: "node_mac_1",
			prompt: "bad floor",
			execFloor: "superuser",
		});
		expect(badFloor.isError).toBe(true);
		expect(badFloor.output[0]!.text).toContain("invalid_args");
		expect(captured.length).toBe(prevCaptured);

		// 3. agent_send with "read_only" alias -> normalized "read-only" & mutating expiresAt = now + 60_000
		clockMs += 2_000;
		responses.push(
			Response.json({
				ok: true,
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				runState: "queued",
				status: "queued",
				deduplicated: false,
			}),
		);
		const sendRes = await runTool(
			"agent_send",
			{
				nodeId: "node_mac_1",
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				prompt: "summarize failing tests",
				execFloor: "read_only",
			},
			103,
			19,
		);
		expect(sendRes.isError).toBeUndefined();
		const sendBody = await verifyLastSignedRequest(clockMs);
		expect(sendBody).toMatchObject({
			op: "agent.send",
			runEpoch: 19,
			taskId: "103",
			expiresAt: clockMs + 60_000,
			botId: "bot_p3_coder",
			botEpoch: 4,
			admissionId: "adm_cc_p3_env_001_103",
			triggerKind: "owner_doc_batch",
			projectId: "proj_core",
			trustClass: "owner_trusted",
			targetDocId: "doc_spec_15",
			targetRoom: "eng-infra",
			params: {
				nodeId: "node_mac_1",
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				prompt: "summarize failing tests",
				execFloor: "read-only",
				dataOnly: true,
			},
		});
		expect(JSON.parse(sendRes.output[0]!.text)).toMatchObject({
			agentId: "ag_p3_1",
			sessionId: "sess_local_1",
			controllerGeneration: 1,
			runState: "queued",
		});

		// 4. agent_status (read op -> expiresAt = now + 15_000, includes opId/runEpoch/taskId/admissionId/context)
		clockMs += 1_000;
		responses.push(
			Response.json({
				ok: true,
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				runState: "idle",
				execFloor: "propose-only",
				lastSummary: "All 42 tests passed.",
			}),
		);
		const statusRes = await runTool(
			"agent_status",
			{ nodeId: "node_mac_1", agentId: "ag_p3_1", sessionId: "sess_local_1", controllerGeneration: 1 },
			104,
			19,
		);
		expect(statusRes.isError).toBeUndefined();
		const statusBody = await verifyLastSignedRequest(clockMs);
		expect(statusBody).toMatchObject({
			op: "agent.status",
			runEpoch: 19,
			taskId: "104",
			expiresAt: clockMs + CLOUD_AGENT_READ_OP_EXPIRES_MS,
			botId: "bot_p3_coder",
			botEpoch: 4,
			admissionId: "adm_cc_p3_env_001_104",
			triggerKind: "owner_doc_batch",
			projectId: "proj_core",
			trustClass: "owner_trusted",
			targetDocId: "doc_spec_15",
			targetRoom: "eng-infra",
			params: {
				nodeId: "node_mac_1",
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
			},
		});
		expect(String(statusBody.opId)).toMatch(/^op_[0-9a-f]{48}$/);
		expect(JSON.parse(statusRes.output[0]!.text)).toMatchObject({
			agentId: "ag_p3_1",
			sessionId: "sess_local_1",
			controllerGeneration: 1,
			runState: "idle",
			execFloor: "propose-only",
			lastSummary: "All 42 tests passed.",
		});

		// 5. agent_stop (mutating -> expiresAt = now + 60_000)
		clockMs += 1_000;
		responses.push(
			Response.json({
				ok: true,
				stopped: true,
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				outcome: "cancelled",
			}),
		);
		const stopRes = await runTool(
			"agent_stop",
			{
				nodeId: "node_mac_1",
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				reason: "redirecting to hotfix",
			},
			105,
			19,
		);
		expect(stopRes.isError).toBeUndefined();
		const stopBody = await verifyLastSignedRequest(clockMs);
		expect(stopBody).toMatchObject({
			op: "agent.stop",
			runEpoch: 19,
			taskId: "105",
			expiresAt: clockMs + 60_000,
			botId: "bot_p3_coder",
			botEpoch: 4,
			admissionId: "adm_cc_p3_env_001_105",
			triggerKind: "owner_doc_batch",
			projectId: "proj_core",
			trustClass: "owner_trusted",
			targetDocId: "doc_spec_15",
			targetRoom: "eng-infra",
			params: {
				nodeId: "node_mac_1",
				agentId: "ag_p3_1",
				sessionId: "sess_local_1",
				controllerGeneration: 1,
				reason: "redirecting to hotfix",
			},
		});
		expect(String(stopBody.opId)).toMatch(/^op_[0-9a-f]{48}$/);
		expect(JSON.parse(stopRes.output[0]!.text)).toMatchObject({
			stopped: true,
			agentId: "ag_p3_1",
			sessionId: "sess_local_1",
			outcome: "cancelled",
		});

		// 6. node_list (read op -> expiresAt = now + 15_000)
		clockMs += 1_000;
		responses.push(Response.json({ nodes: [{ id: "node_mac_1", mode: "propose-only" }], checkouts: [], truncated: false }));
		const listRes = await runTool("node_list", { repoKey: "repo:github.com/acme/pika" }, 106, 19);
		expect(listRes.isError).toBeUndefined();
		const listBody = await verifyLastSignedRequest(clockMs);
		expect(listBody).toMatchObject({
			op: "node.capabilities",
			runEpoch: 19,
			taskId: "106",
			expiresAt: clockMs + 15_000,
			botId: "bot_p3_coder",
			botEpoch: 4,
			admissionId: "adm_cc_p3_env_001_106",
			triggerKind: "owner_doc_batch",
		});

		// 7. Oversized handle payload is strictly bounded by MAX_TOOL_OUTPUT_BYTES (256 KiB)
		responses.push(
			Response.json({
				ok: true,
				agentId: "ag_huge",
				lastSummary: "S".repeat(MAX_TOOL_OUTPUT_BYTES + 32_768),
			}),
		);
		const hugeStatus = await runTool("agent_status", { nodeId: "node_mac_1", agentId: "ag_huge" }, 107, 19);
		expect(hugeStatus.isError).toBeUndefined();
		expect(measureToolResultJsonBytes(hugeStatus.output[0]!.text)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
	});

	it("dispatches all Cloud↔Node tools end-to-end through ConversationDO with signed PIKA_EDGE requests and real handle responses", async () => {
		const uid = "alice";
		const convId = "cc_p3_e2e_bot1";
		await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_p3_e2e",
			projectId: "proj_p3",
			botEpoch: 2,
			toolEffects: {
				worktree_create: "allow",
				agent_spawn: "allow",
				agent_send: "allow",
				agent_status: "allow",
				agent_stop: "allow",
			},
		});

		await configureMockEdge({
			cloudAgentResponses: [
				{
					status: 200,
					body: {
						ok: true,
						allocationId: "alloc_e2e_1",
						worktreePath: "/worktrees/cloud/alloc_e2e_1",
						branch: "bot/p3",
						deduplicated: false,
					},
				},
				{
					status: 200,
					body: {
						ok: true,
						agentId: "ag_e2e_1",
						sessionId: "sess_e2e_1",
						controllerGeneration: 1,
						runState: "running",
						execFloor: "propose-only",
						allocationId: "alloc_e2e_1",
					},
				},
				{
					status: 200,
					body: {
						ok: true,
						agentId: "ag_e2e_1",
						sessionId: "sess_e2e_1",
						controllerGeneration: 1,
						runState: "queued",
					},
				},
				{
					status: 200,
					body: {
						ok: true,
						agentId: "ag_e2e_1",
						sessionId: "sess_e2e_1",
						controllerGeneration: 1,
						runState: "running",
						execFloor: "propose-only",
					},
				},
				{
					status: 200,
					body: {
						ok: true,
						stopped: true,
						agentId: "ag_e2e_1",
						sessionId: "sess_e2e_1",
						controllerGeneration: 1,
					},
				},
			],
		});

		let step = 0;
		const seenToolResults: Array<{ toolName: string; isError: boolean; text: string }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("t1", "worktree_create", { nodeId: "node_e2e", repoKey: "repo:github.com/acme/pika" }),
							toolCall("t2", "agent_spawn", {
								nodeId: "node_e2e",
								prompt: "inspect tests",
								allocationId: "alloc_e2e_1",
								execFloor: "propose_only",
							}),
							toolCall("t3", "agent_send", {
								nodeId: "node_e2e",
								agentId: "ag_e2e_1",
								sessionId: "sess_e2e_1",
								controllerGeneration: 1,
								prompt: "check coverage",
								execFloor: "read_only",
							}),
							toolCall("t4", "agent_status", { nodeId: "node_e2e", agentId: "ag_e2e_1" }),
							toolCall("t5", "agent_stop", {
								nodeId: "node_e2e",
								agentId: "ag_e2e_1",
								controllerGeneration: 1,
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					for (const m of ctx.messages) {
						if (m.role === "toolResult" && m.content[0]?.type === "text") {
							seenToolResults.push({ toolName: m.toolName, isError: m.isError, text: m.content[0].text });
						}
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Completed Phase 3 node dispatch." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const admit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "doc_batch",
				occurrenceId: "e2e-p3-occ-1",
				kind: "doc_batch",
				triggerKind: "owner_doc_batch",
				trustClass: "owner_trusted",
				projectId: "proj_p3",
				targetDocId: "doc_p3_1",
				targetRoom: "eng-p3",
				botEpoch: 2,
				text: "Run full cloud agent workflow",
			} satisfies InternalAdmitRequestBody,
		});
		expect(admit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		expect(seenToolResults).toHaveLength(5);
		expect(seenToolResults.every((r) => !r.isError)).toBe(true);
		expect(JSON.parse(seenToolResults[0]!.text)).toMatchObject({ allocationId: "alloc_e2e_1" });
		expect(JSON.parse(seenToolResults[1]!.text)).toMatchObject({
			agentId: "ag_e2e_1",
			sessionId: "sess_e2e_1",
			controllerGeneration: 1,
			execFloor: "propose-only",
		});
		expect(JSON.parse(seenToolResults[4]!.text)).toMatchObject({ stopped: true, agentId: "ag_e2e_1" });

		const edgeReqs = (await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-agent"));
		expect(edgeReqs).toHaveLength(5);
		const bodies = edgeReqs.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		expect(bodies.map((b) => b.op)).toEqual([
			"worktree.create",
			"agent.spawn",
			"agent.send",
			"agent.status",
			"agent.stop",
		]);
		for (const req of edgeReqs) {
			expect(req.headers["x-pika-cloud-conv-proto"]).toBe("1");
			expect(req.headers["x-pika-cloud-conv-id"]).toBe(convId);
			expect(req.headers["x-pika-cloud-conv-token"]).toMatch(/^[0-9a-f]{64}$/);
		}
		for (let i = 0; i < bodies.length; i++) {
			const b = bodies[i]!;
			const ts = Number(edgeReqs[i]!.headers["x-pika-cloud-conv-timestamp"]);
			const expectedTtl = b.op === "agent.status" ? 15_000 : 60_000;
			expect(b).toMatchObject({
				conversationId: convId,
				botId: "bot_p3_e2e",
				botEpoch: 2,
				triggerKind: "owner_doc_batch",
				targetDocId: "doc_p3_1",
				targetRoom: "eng-p3",
				expiresAt: ts + expectedTtl,
			});
			expect(String(b.opId)).toMatch(/^op_[0-9a-f]{48}$/);
			expect(String(b.admissionId)).toMatch(/^adm_cc_p3_e2e_bot1_/);
		}
		expect((bodies[1]!.params as Record<string, unknown>).execFloor).toBe("propose-only");
		expect((bodies[2]!.params as Record<string, unknown>).execFloor).toBe("read-only");
	});

	it("node_list honors <= 256 KiB truncation (both checkouts and nodes) and omits checkouts for mode: 'off'", async () => {
		// 1. Top-level mode: "off" strips checkouts cleanly
		const offTop = formatNodeListBounded({
			mode: "off",
			checkouts: [
				{ id: "ck_1", repository: "repo:github.com/acme/secret", path: "/Users/alice/secret" },
			],
			truncated: false,
		});
		const parsedOffTop = JSON.parse(offTop.text) as { mode: string; checkouts: unknown[]; truncated: boolean };
		expect(parsedOffTop).toEqual({ mode: "off", checkouts: [], truncated: false });

		// 2. Multi-node response: mode: "off" node omits checkouts (both nested and top-level) while active node keeps checkouts
		const mixedNodes = formatNodeListBounded({
			nodes: [
				{
					id: "node_off",
					mode: "off",
					online: true,
					checkouts: [{ id: "ck_hidden", path: "/private/repo" }],
				},
				{
					id: "node_active",
					mode: "propose-only",
					online: true,
					checkouts: [{ id: "ck_visible", path: "/work/app" }],
				},
			],
			checkouts: [
				{ nodeId: "node_off", id: "ck_hidden", path: "/private/repo" },
				{ nodeId: "node_active", id: "ck_visible", path: "/work/app" },
			],
			truncated: false,
		});
		const parsedMixed = JSON.parse(mixedNodes.text) as {
			nodes: Array<{ id: string; mode: string; checkouts?: unknown[] }>;
			checkouts: Array<{ nodeId: string; id: string }>;
			truncated: boolean;
		};
		expect(parsedMixed.nodes[0]).toEqual({ id: "node_off", mode: "off", online: true });
		expect(parsedMixed.nodes[0]!.checkouts).toBeUndefined();
		expect(parsedMixed.nodes[1]!.checkouts).toEqual([{ id: "ck_visible", path: "/work/app" }]);
		expect(parsedMixed.checkouts).toEqual([{ nodeId: "node_active", id: "ck_visible", path: "/work/app" }]);

		// 3. Oversized checkouts (> 256 KiB): trims checkouts first, preserves online nodes, stamps truncated: true, fits <= 256 KiB
		const hugeCheckouts = Array.from({ length: 400 }, (_, i) => ({
			nodeId: "node_active",
			checkoutId: `ck_${i}`,
			path: `/work/${"x".repeat(1200)}/${i}`,
		}));
		const trimmedCheckouts = formatNodeListBounded({
			nodes: [{ id: "node_active", mode: "propose-only" }],
			checkouts: hugeCheckouts,
			truncated: false,
		});
		expect(trimmedCheckouts.truncated).toBe(true);
		expect(utf8ByteLength(trimmedCheckouts.text)).toBeLessThanOrEqual(NODE_LIST_MAX_OUTPUT_BYTES);
		expect(measureToolResultJsonBytes(trimmedCheckouts.text)).toBeLessThanOrEqual(NODE_LIST_MAX_OUTPUT_BYTES);
		const parsedTrimmedCheckouts = JSON.parse(trimmedCheckouts.text) as {
			nodes: Array<{ id: string }>;
			checkouts: unknown[];
			truncated: boolean;
		};
		expect(parsedTrimmedCheckouts.truncated).toBe(true);
		expect(parsedTrimmedCheckouts.nodes).toHaveLength(1);
		expect(parsedTrimmedCheckouts.checkouts.length).toBeGreaterThan(0);
		expect(parsedTrimmedCheckouts.checkouts.length).toBeLessThan(hugeCheckouts.length);

		// 4. End-to-end node_list tool execution against mock PIKA_EDGE returning mode: "off"
		let mode: CloudDataAccessMode = "unrestricted";
		const host: CloudAgentToolHost = {
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async () =>
						Response.json({
							ok: true,
							result: {
								mode: "off",
								checkouts: [{ id: "ck_leaked", path: "/secret" }],
								truncated: false,
							},
						}),
				} as unknown as Fetcher,
			},
			uid: "alice",
			conversationId: "cc_p3_list_off",
			now: () => 1_760_000_000_000,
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
		};
		const nodeListTool = createCloudAgentTools(host, async () => ({
			kind: "sleep",
			until: 1_760_000_001_000,
			signals: [],
			checkpoint: { budgetYields: 1 },
		})).find((t) => t.name === "node_list")!;
		const res = (await nodeListTool.execute(
			{},
			{ taskId: 1, conversationId: 1, snapshot: async () => ({ run: { first: 1 } }) } as never,
			BACKGROUND_CONTEXT,
		)) as { isError?: boolean; output: Array<{ type: string; text: string }> };
		expect(res.isError).toBeUndefined();
		expect(JSON.parse(res.output[0]!.text)).toMatchObject({ mode: "off", checkouts: [], truncated: false });
	});

	it("surfaces structured Phase 3 daemon/edge error codes cleanly without swallowing them", async () => {
		const structuredCases: Array<{
			code: string;
			status: number;
			message: string;
			wrapped?: boolean;
			tool: "agent_spawn" | "agent_send" | "agent_status" | "agent_stop" | "worktree_create" | "node_list";
			args: JsonObject;
		}> = [
			{
				code: "upgrade_activation_pending",
				status: 503,
				message: "node.sqlite v2 activation pending (pending_upgrade_marker)",
				tool: "agent_spawn",
				args: { nodeId: "node_1", prompt: "run" },
			},
			{
				code: "cloud_control_disabled",
				status: 403,
				message: "cloud control is off on node_1",
				tool: "agent_spawn",
				args: { nodeId: "node_1", prompt: "run" },
			},
			{
				code: "node_upgrade_required",
				status: 426,
				message: "Node lacks cloud_agent_v1 capability",
				tool: "worktree_create",
				args: { nodeId: "node_legacy" },
			},
			{
				code: "stale_controller",
				status: 409,
				message: "controllerGeneration mismatch",
				tool: "agent_send",
				args: { nodeId: "node_1", agentId: "ag_1", controllerGeneration: 1, prompt: "next" },
			},
			{
				code: "model_unavailable",
				status: 409,
				message: "model magpie/missing is not registered",
				wrapped: true,
				tool: "agent_spawn",
				args: { nodeId: "node_1", prompt: "run" },
			},
			{
				code: "busy",
				status: 200,
				message: "agent is busy; stop active turn first",
				wrapped: true,
				tool: "agent_send",
				args: { nodeId: "node_1", agentId: "ag_1", controllerGeneration: 1, prompt: "next" },
			},
			{
				code: "op_expired",
				status: 410,
				message: "operation expired on arrival",
				tool: "worktree_create",
				args: { nodeId: "node_1" },
			},
			{
				code: "op_digest_mismatch",
				status: 409,
				message: "payloadDigest mismatch",
				tool: "agent_stop",
				args: { nodeId: "node_1", agentId: "ag_1", controllerGeneration: 1 },
			},
			{
				code: "bot_paused",
				status: 409,
				message: "Bot is paused",
				tool: "agent_status",
				args: { nodeId: "node_1", agentId: "ag_1" },
			},
			{
				code: "node_unavailable",
				status: 503,
				message: "No online node matches",
				tool: "node_list",
				args: {},
			},
			{
				code: "node_ambiguous",
				status: 409,
				message: "2 nodes match repoKey",
				tool: "node_list",
				args: { repoKey: "repo:github.com/acme/app" },
			},
		];

		let nextResponse: Response = Response.json({ ok: true });
		let mode: CloudDataAccessMode = "unrestricted";
		const host: CloudAgentToolHost = {
			env: {
				...typedEnv,
				PIKA_EDGE: {
					fetch: async () => nextResponse,
				} as unknown as Fetcher,
			},
			uid: "alice",
			conversationId: "cc_p3_errors_1",
			now: () => 1_760_000_000_000,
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
		};
		const tools = createCloudAgentTools(host, async () => ({
			kind: "sleep",
			until: 1_760_000_001_000,
			signals: [],
			checkpoint: { budgetYields: 1 },
		}));

		for (const c of structuredCases) {
			nextResponse = c.wrapped
				? Response.json(
						{ ok: false, error: { code: c.code, message: c.message, retryable: c.code === "upgrade_activation_pending" } },
						{ status: c.status },
					)
				: Response.json({ error: c.code, message: c.message }, { status: c.status });
			const tool = tools.find((t) => t.name === c.tool)!;
			const result = (await tool.execute(
				c.args,
				{ taskId: 1, conversationId: 1, snapshot: async () => ({ run: { first: 1 } }) } as never,
				BACKGROUND_CONTEXT,
			)) as { isError?: boolean; output: Array<{ type: string; text: string }> };
			expect(result.isError).toBe(true);
			expect(result.output[0]!.text).toBe(`${c.code}: ${c.message}`);
		}

		// Direct formatRpcError check for unknown / non-JSON fallback
		const fallbackErr = formatRpcError("agent_spawn", {
			ok: false,
			status: 502,
			body: null,
			rawText: "upstream gateway timeout",
		});
		expect(fallbackErr.isError).toBe(true);
		expect(fallbackErr.output[0]!.text).toContain("HTTP 502");
	});

	it("admits native agent_event completions (producer: 'cloud_agent', humanHinted: true), deduplicates replays, and discards stale botEpoch < convMinEpoch cleanly", async () => {
		const uid = "alice";
		const convId = "cc_p3_agent_ev1";
		const stub = await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_p3_events",
			projectId: "proj_ev",
			botEpoch: 2,
		});

		const seenUserPrompts: string[] = [];
		let llmCalls = 0;
		setTestProviderStreamFactory((model, ctx) => {
			llmCalls++;
			const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
			if (lastUser?.role === "user") {
				const text =
					typeof lastUser.content === "string"
						? lastUser.content
						: lastUser.content
								.filter((b) => b.type === "text")
								.map((b) => (b.type === "text" ? b.text : ""))
								.join("\n");
				seenUserPrompts.push(text);
			}
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const msg = makeAssistant(model, [{ type: "text", text: `Handled agent_event #${llmCalls}` }]);
				s.push({ type: "done", reason: "stop", message: msg });
				s.end(msg);
			});
			return s;
		});

		// 1. Native agent_event completion with humanHinted: true -> admitted and wakes Bot turn!
		const event1Body: InternalAdmitRequestBody = {
			producer: "cloud_agent",
			occurrenceId: "node_1:sess_ag_1:1:1",
			admissionId: "adm_evt_1",
			kind: "agent_event",
			triggerKind: "owner_chat",
			trustClass: "owner_trusted",
			projectId: "proj_ev",
			botEpoch: 2,
			humanHinted: true,
			text: "[cloud_agent event] agent ag_1 completed (humanHinted=true): fixed failing test.",
		};
		const admit1 = await signedFetch(uid, convId, "POST", "/__internal/admit", { body: event1Body });
		expect(admit1.status).toBe(200);
		const admit1Json = (await admit1.json()) as {
			ok: boolean;
			admitted: boolean;
			deduplicated: boolean;
			discardedStaleEpoch: boolean;
			submissionId: string;
		};
		expect(admit1Json).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: false,
			discardedStaleEpoch: false,
		});
		expect(admit1Json.submissionId).toBeTruthy();

		await waitForStatus(uid, convId, "idle");
		expect(llmCalls).toBe(1);
		expect(seenUserPrompts[0]).toContain("humanHinted=true");

		// 2. Duplicate delivery of same (producer: "cloud_agent", occurrenceId) -> idempotent 200 without re-running turn,
		//    and NEVER bumps userTakeoverEpoch!
		const replay1 = await signedFetch(uid, convId, "POST", "/__internal/admit", { body: event1Body });
		expect(replay1.status).toBe(200);
		expect(await replay1.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: true,
			discardedStaleEpoch: false,
			submissionId: admit1Json.submissionId,
		});
		expect(llmCalls).toBe(1);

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

		// 3. Pause cutoff advances convMinEpoch to 3 -> stale agent_event (botEpoch: 2 < 3) discarded cleanly!
		const cutoff = await signedFetch(uid, convId, "POST", "/__internal/pause-cutoff", {
			body: { botId: "bot_p3_events", abortEpoch: 3 },
		});
		expect(cutoff.status).toBe(200);
		expect(await cutoff.json()).toMatchObject({ ok: true, acked: true, convMinEpoch: 3 });

		const staleEventBody: InternalAdmitRequestBody = {
			producer: "cloud_agent",
			occurrenceId: "node_1:sess_ag_1:1:2",
			kind: "agent_event",
			triggerKind: "owner_chat",
			trustClass: "owner_trusted",
			projectId: "proj_ev",
			botEpoch: 2,
			humanHinted: true,
			text: "[cloud_agent event] delayed pre-pause completion",
		};
		const staleRes = await signedFetch(uid, convId, "POST", "/__internal/admit", { body: staleEventBody });
		expect(staleRes.status).toBe(200);
		expect(await staleRes.json()).toMatchObject({
			ok: true,
			admitted: false,
			deduplicated: false,
			discardedStaleEpoch: true,
			submissionId: null,
			convMinEpoch: 3,
		});
		expect(llmCalls).toBe(1);

		const staleReceipt = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(
					`SELECT producer, occurrence_id, outcome, submission_id FROM host_internal_receipts WHERE producer = 'cloud_agent' AND occurrence_id = 'node_1:sess_ag_1:1:2'`,
				)
				.one() as { producer: string; occurrence_id: string; outcome: string; submission_id: string | null },
		);
		expect(staleReceipt).toEqual({
			producer: "cloud_agent",
			occurrence_id: "node_1:sess_ag_1:1:2",
			outcome: "discarded_stale_epoch",
			submission_id: null,
		});

		// Replaying stale occurrence deduplicates cleanly as discardedStaleEpoch: true
		const staleReplay = await signedFetch(uid, convId, "POST", "/__internal/admit", { body: staleEventBody });
		expect(staleReplay.status).toBe(200);
		expect(await staleReplay.json()).toMatchObject({
			ok: true,
			admitted: false,
			deduplicated: true,
			discardedStaleEpoch: true,
			submissionId: null,
		});
		expect(llmCalls).toBe(1);

		// 4. Fresh post-Resume agent_event (botEpoch: 3 >= convMinEpoch: 3) admits and runs cleanly!
		const freshEventBody: InternalAdmitRequestBody = {
			producer: "cloud_agent",
			occurrenceId: "node_1:sess_ag_1:1:3",
			kind: "agent_event",
			triggerKind: "owner_chat",
			trustClass: "owner_trusted",
			projectId: "proj_ev",
			botEpoch: 3,
			humanHinted: false,
			text: "[cloud_agent event] post-resume completion succeeded.",
		};
		const freshRes = await signedFetch(uid, convId, "POST", "/__internal/admit", { body: freshEventBody });
		expect(freshRes.status).toBe(200);
		expect(await freshRes.json()).toMatchObject({
			ok: true,
			admitted: true,
			deduplicated: false,
			discardedStaleEpoch: false,
		});
		await waitForStatus(uid, convId, "idle");
		expect(llmCalls).toBe(2);
		expect(seenUserPrompts[1]).toContain("post-resume completion succeeded");
	});

	it("P1-2: freezes expiresAt & opId for mutating cloud-agent retries across clock skew and DO SQLite reload, failing closed with op_expired past deadline", async () => {
		const uid = "alice";
		const convId = "cc_p3_freeze_op";
		const stub = await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_p3_freeze",
			projectId: "proj_freeze",
			botEpoch: 2,
			toolEffects: {
				worktree_create: "allow",
				agent_spawn: "allow",
				agent_send: "allow",
				agent_status: "allow",
				agent_stop: "allow",
			},
		});

		const mutatingCases: Array<{
			tool: "worktree_create" | "agent_spawn" | "agent_send" | "agent_stop";
			expectedOp: string;
			taskId: number;
			args: JsonObject;
		}> = [
			{
				tool: "worktree_create",
				expectedOp: "worktree.create",
				taskId: 301,
				args: { nodeId: "node_frz_1", repoKey: "repo:github.com/acme/pika", branch: "bot/freeze" },
			},
			{
				tool: "agent_spawn",
				expectedOp: "agent.spawn",
				taskId: 302,
				args: { nodeId: "node_frz_1", prompt: "run tests", execFloor: "propose-only" },
			},
			{
				tool: "agent_send",
				expectedOp: "agent.send",
				taskId: 303,
				args: { nodeId: "node_frz_1", agentId: "ag_frz_1", controllerGeneration: 1, prompt: "continue" },
			},
			{
				tool: "agent_stop",
				expectedOp: "agent.stop",
				taskId: 304,
				args: { nodeId: "node_frz_1", agentId: "ag_frz_1", controllerGeneration: 1, reason: "halt" },
			},
		];

		// Part A: Bare host omitting `resolveFrozenCloudOpExpiresAt` uses WeakMap fallback cleanly
		{
			let clockMs = 1_770_000_000_000;
			const captured: Array<{ ts: number; body: Record<string, unknown> }> = [];
			let mode: CloudDataAccessMode = "unrestricted";
			const bareHost: CloudAgentToolHost = {
				env: {
					...typedEnv,
					PIKA_EDGE: {
						fetch: async (input: string, init?: RequestInit) => {
							const req = new Request(input, init);
							const ts = Number(req.headers.get("x-pika-cloud-conv-timestamp"));
							const body = JSON.parse(await req.text()) as Record<string, unknown>;
							captured.push({ ts, body });
							return Response.json({ ok: true, deduplicated: captured.length > 1 });
						},
					} as unknown as Fetcher,
				},
				uid,
				conversationId: "cc_p3_weakmap_fb",
				now: () => clockMs,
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
				getOwnerKind: () => "bot_persistent",
				getBotId: () => "bot_p3_freeze",
				getBotEpoch: () => 2,
				getToolEffect: () => "allow",
			};
			const tools = createCloudAgentTools(bareHost, async () => ({
				kind: "sleep",
				until: clockMs + 1_000,
				signals: [],
				checkpoint: { budgetYields: 1 },
			}));
			const run = (name: string, args: JsonObject, taskId: number) =>
				tools
					.find((t) => t.name === name)!
					.execute(
						args,
						{ taskId, conversationId: 1, snapshot: async () => ({ run: { first: 7 } }) } as never,
						BACKGROUND_CONTEXT,
					) as Promise<{ isError?: boolean; output: Array<{ type: string; text: string }> }>;

			const firstRes = await run("worktree_create", mutatingCases[0]!.args, 401);
			expect(firstRes.isError).toBeUndefined();
			const first = captured.at(-1)!;
			expect(first.body.expiresAt).toBe(1_770_000_000_000 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS);

			// Retry at clockMs + 15_000 -> EXACT same expiresAt & opId!
			clockMs += 15_000;
			const retryRes = await run("worktree_create", mutatingCases[0]!.args, 401);
			expect(retryRes.isError).toBeUndefined();
			const retry = captured.at(-1)!;
			expect(retry.ts).toBe(1_770_000_015_000);
			expect(retry.body.expiresAt).toBe(first.body.expiresAt);
			expect(retry.body.opId).toBe(first.body.opId);

			// Retry past frozenExpiresAt (clockMs + 65_000 from T0) -> fails closed with op_expired, ZERO HTTP fetch!
			clockMs = 1_770_000_065_000;
			const beforeExpiredCount = captured.length;
			const expiredRes = await run("worktree_create", mutatingCases[0]!.args, 401);
			expect(expiredRes.isError).toBe(true);
			expect(expiredRes.output[0]!.text).toMatch(/^op_expired:/);
			expect(captured.length).toBe(beforeExpiredCount);
		}

		// Part B: Durable SQLite `host_cloud_op_deadlines` inside real ConversationDO across simulated cold DO reload
		{
			const t0 = 1_770_100_000_000;
			let clockMs = t0;
			const captured: Array<{ ts: number; body: Record<string, unknown> }> = [];
			const makeSqlBackedTools = () => {
				let mode: CloudDataAccessMode = "unrestricted";
				const host: CloudAgentToolHost = {
					env: {
						...typedEnv,
						PIKA_EDGE: {
							fetch: async (input: string, init?: RequestInit) => {
								const req = new Request(input, init);
								const ts = Number(req.headers.get("x-pika-cloud-conv-timestamp"));
								const body = JSON.parse(await req.text()) as Record<string, unknown>;
								captured.push({ ts, body });
								return Response.json({ ok: true });
							},
						} as unknown as Fetcher,
					},
					uid,
					conversationId: convId,
					now: () => clockMs,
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
					getOwnerKind: () => "bot_persistent",
					getBotId: () => "bot_p3_freeze",
					getBotEpoch: () => 2,
					getToolEffect: () => "allow",
					resolveFrozenCloudOpExpiresAt: (opKey, defaultExpiresAt, nowMs) =>
						runInDurableObject(stub, (instance: ConversationDO) =>
							instance._resolveFrozenCloudOpExpiresAtForTest(opKey, defaultExpiresAt, nowMs),
						),
				};
				return createCloudAgentTools(host, async () => ({
					kind: "sleep",
					until: clockMs + 1_000,
					signals: [],
					checkpoint: { budgetYields: 1 },
				}));
			};

			const toolsBeforeReload = makeSqlBackedTools();
			const firstByTool = new Map<string, { opId: string; expiresAt: number }>();
			for (const c of mutatingCases) {
				const res = (await toolsBeforeReload
					.find((t) => t.name === c.tool)!
					.execute(
						c.args,
						{ taskId: c.taskId, conversationId: 1, snapshot: async () => ({ run: { first: 11 } }) } as never,
						BACKGROUND_CONTEXT,
					)) as { isError?: boolean; output: Array<{ type: string; text: string }> };
				expect(res.isError).toBeUndefined();
				const entry = captured.at(-1)!;
				expect(entry.body.op).toBe(c.expectedOp);
				expect(entry.body.expiresAt).toBe(t0 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS);
				firstByTool.set(c.tool, {
					opId: String(entry.body.opId),
					expiresAt: Number(entry.body.expiresAt),
				});
			}

			// Verify durable SQLite rows persisted in `host_cloud_op_deadlines`
			const persistedCount = await runInDurableObject(stub, (_i, state) => {
				const row = state.storage.sql
					.exec(`SELECT COUNT(*) AS c FROM host_cloud_op_deadlines`)
					.one() as { c: number };
				return row.c;
			});
			expect(persistedCount).toBe(4);

			// Simulate cold DO reload + brand-new tool/host instance, advance clock by +15_000ms
			await runInDurableObject(stub, (instance: ConversationDO) => {
				instance._configureForTest({ resetOpenHandlesForTest: true });
			});
			clockMs = t0 + 15_000;
			const toolsAfterReload = makeSqlBackedTools();
			for (const c of mutatingCases) {
				const res = (await toolsAfterReload
					.find((t) => t.name === c.tool)!
					.execute(
						c.args,
						{ taskId: c.taskId, conversationId: 1, snapshot: async () => ({ run: { first: 11 } }) } as never,
						BACKGROUND_CONTEXT,
					)) as { isError?: boolean; output: Array<{ type: string; text: string }> };
				expect(res.isError).toBeUndefined();
				const entry = captured.at(-1)!;
				const expected = firstByTool.get(c.tool)!;
				expect(entry.ts).toBe(t0 + 15_000);
				expect(entry.body.opId).toBe(expected.opId);
				expect(entry.body.expiresAt).toBe(expected.expiresAt);
			}

			// Advance clock past frozenExpiresAt (t0 + 60_000 boundary AND t0 + 65_000) -> all 4 fail closed with op_expired, ZERO RPC!
			for (const expiredClock of [t0 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS, t0 + 65_000]) {
				clockMs = expiredClock;
				const countBefore = captured.length;
				for (const c of mutatingCases) {
					const res = (await toolsAfterReload
						.find((t) => t.name === c.tool)!
						.execute(
							c.args,
							{ taskId: c.taskId, conversationId: 1, snapshot: async () => ({ run: { first: 11 } }) } as never,
							BACKGROUND_CONTEXT,
						)) as { isError?: boolean; output: Array<{ type: string; text: string }> };
					expect(res.isError).toBe(true);
					expect(res.output[0]!.text).toMatch(/^op_expired:/);
				}
				expect(captured.length).toBe(countBefore);
			}

			// Verify SQLite `expires_at` was NEVER bumped after expired retries!
			const persistedRows = await runInDurableObject(stub, (_i, state) =>
				state.storage.sql
					.exec(`SELECT op_key, expires_at FROM host_cloud_op_deadlines`)
					.toArray() as Array<{ op_key: string; expires_at: number }>,
			);
			expect(persistedRows).toHaveLength(4);
			for (const row of persistedRows) {
				expect(row.expires_at).toBe(t0 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS);
			}

			// Non-mutating read tool (`agent_status`) is unaffected and still mints fresh read expiresAt
			const readRes = (await toolsAfterReload
				.find((t) => t.name === "agent_status")!
				.execute(
					{ nodeId: "node_frz_1", agentId: "ag_frz_1" },
					{ taskId: 399, conversationId: 1, snapshot: async () => ({ run: { first: 11 } }) } as never,
					BACKGROUND_CONTEXT,
				)) as { isError?: boolean };
			expect(readRes.isError).toBeUndefined();
			expect(captured.at(-1)!.body.expiresAt).toBe(clockMs + CLOUD_AGENT_READ_OP_EXPIRES_MS);
		}
	});

	it("P1-2 (approvals): freezes expiresAt keyed by approval:<id> across cold-reload alarm recovery and fails closed with op_expired after 60s", async () => {
		const uid = "alice";
		const convId = "cc_p3_appr_frz";
		// Anchor fake clock in the future so workerd never auto-fires past-due DO alarms concurrently with explicit instance.alarm() calls.
		const t0 = Date.now() + 3_600_000;
		let clockMs = t0;

		const stub = await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_p3_appr",
			projectId: "proj_appr",
			botEpoch: 2,
			toolEffects: {
				worktree_create: "ask",
				agent_spawn: "ask",
			},
		});
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			instance._configureForTest({ now: () => clockMs });
			await state.storage.deleteAlarm();
		});

		await configureMockEdge({
			cloudAgentResponses: [
				{ status: 200, body: { ok: true, allocationId: "alloc_appr_1", deduplicated: false } },
				{ status: 200, body: { ok: true, allocationId: "alloc_appr_1", deduplicated: true } },
				{ status: 200, body: { ok: true, agentId: "ag_appr_2", sessionId: "sess_appr_2", controllerGeneration: 1 } },
			],
		});

		let step = 0;
		const openedApprovals: Array<{ toolName: string; approvalId: string }> = [];
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				step++;
				if (step === 1) {
					const msg = makeAssistant(
						model,
						[
							toolCall("ap1", "worktree_create", { nodeId: "node_appr", repoKey: "repo:github.com/acme/pika" }),
							toolCall("ap2", "agent_spawn", { nodeId: "node_appr", prompt: "run build", execFloor: "propose-only" }),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					for (const m of ctx.messages) {
						if (m.role === "toolResult" && m.content[0]?.type === "text") {
							try {
								const parsed = JSON.parse(m.content[0].text) as { status?: string; approvalId?: string };
								if (parsed.status === "waiting_for_owner" && parsed.approvalId) {
									openedApprovals.push({ toolName: m.toolName, approvalId: parsed.approvalId });
								}
							} catch {
								// ignore
							}
						}
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Waiting for owner approval." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		const admit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "doc_batch",
				occurrenceId: "appr-frz-occ-1",
				kind: "doc_batch",
				triggerKind: "owner_doc_batch",
				trustClass: "owner_trusted",
				projectId: "proj_appr",
				botEpoch: 2,
				text: "Create worktree and spawn agent",
			} satisfies InternalAdmitRequestBody,
		});
		expect(admit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		expect(openedApprovals).toHaveLength(2);

		const wtApprovalId = openedApprovals.find((a) => a.toolName === "worktree_create")!.approvalId;
		const spawnApprovalId = openedApprovals.find((a) => a.toolName === "agent_spawn")!.approvalId;
		const buildApprovalSnapshot = async (approvalId: string) => {
			const row = await runInDurableObject(stub, (_i, state) =>
				state.storage.sql
					.exec(`SELECT frozen_policy_target_json FROM host_approvals WHERE approval_id = ?`, approvalId)
					.one() as { frozen_policy_target_json: string },
			);
			return {
				approvalId,
				frozenPolicyTarget: JSON.parse(row.frozen_policy_target_json) as Record<string, unknown>,
				snapPaused: false,
				snapEpoch: 2,
				snapPolicyEffect: "ask" as const,
			};
		};

		// 1. Approve worktree_create at t0 -> freezes `approval:${wtApprovalId}` at t0 + 60_000
		const appr1Res = await signedFetch(uid, convId, "POST", "/commands", {
			body: { type: "approval_approve", approvalId: wtApprovalId, snapshot: await buildApprovalSnapshot(wtApprovalId) },
		});
		expect(appr1Res.status).toBe(200);
		expect(await appr1Res.json()).toMatchObject({ ok: true, state: "completed", externalReceipt: true });
		await waitForStatus(uid, convId, "idle");

		const reqsAfterFirst = (await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-agent"));
		expect(reqsAfterFirst).toHaveLength(1);
		const body1 = JSON.parse(reqsAfterFirst[0]!.body) as Record<string, unknown>;
		expect(body1).toMatchObject({
			op: "worktree.create",
			approvalId: wtApprovalId,
			expiresAt: t0 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS,
		});

		// Verify SQLite row `approval:${wtApprovalId}` is durably persisted
		const deadlineRow1 = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT op_key, expires_at FROM host_cloud_op_deadlines WHERE op_key = ?`, `approval:${wtApprovalId}`)
				.one() as { op_key: string; expires_at: number },
		);
		expect(deadlineRow1).toEqual({
			op_key: `approval:${wtApprovalId}`,
			expires_at: t0 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS,
		});

		// Simulate mid-RPC DO eviction before external receipt was recorded, then cold-reload alarm retry at t0 + 15_000
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			await state.storage.deleteAlarm();
			state.storage.sql.exec(
				`UPDATE host_approvals
				 SET state = 'executing', external_receipt = 0, exec_recovery = 0, last_result_json = NULL
				 WHERE approval_id = ?`,
				wtApprovalId,
			);
			clockMs = t0 + 15_000;
			instance._configureForTest({ resetOpenHandlesForTest: true, now: () => clockMs });
		});
		await runInDurableObject(stub, (instance: ConversationDO) => instance.alarm());
		await waitForStatus(uid, convId, "idle");

		const reqsAfterRetry = (await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-agent"));
		expect(reqsAfterRetry).toHaveLength(2);
		const body1Retry = JSON.parse(reqsAfterRetry[1]!.body) as Record<string, unknown>;
		expect(Number(reqsAfterRetry[1]!.headers["x-pika-cloud-conv-timestamp"])).toBe(t0 + 15_000);
		expect(body1Retry.opId).toBe(body1.opId);
		expect(body1Retry.expiresAt).toBe(body1.expiresAt);
		expect(body1Retry.approvalId).toBe(wtApprovalId);

		// 2. Approve agent_spawn at t0 + 15_000 -> freezes `approval:${spawnApprovalId}` at t0 + 75_000
		const appr2Res = await signedFetch(uid, convId, "POST", "/commands", {
			body: { type: "approval_approve", approvalId: spawnApprovalId, snapshot: await buildApprovalSnapshot(spawnApprovalId) },
		});
		expect(appr2Res.status).toBe(200);
		await waitForStatus(uid, convId, "idle");
		const reqsAfterSecond = (await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-agent"));
		expect(reqsAfterSecond).toHaveLength(3);
		const body2 = JSON.parse(reqsAfterSecond[2]!.body) as Record<string, unknown>;
		expect(body2).toMatchObject({
			op: "agent.spawn",
			approvalId: spawnApprovalId,
			expiresAt: t0 + 15_000 + CLOUD_AGENT_MUTATING_OP_EXPIRES_MS,
		});

		// Simulate mid-RPC eviction before receipt, then cold-reload alarm wakes at t0 + 80_000 (past 60s frozen op deadline, still inside 24h approval TTL!)
		await runInDurableObject(stub, async (instance: ConversationDO, state) => {
			await state.storage.deleteAlarm();
			state.storage.sql.exec(
				`UPDATE host_approvals
				 SET state = 'executing', external_receipt = 0, exec_recovery = 0, last_result_json = NULL
				 WHERE approval_id = ?`,
				spawnApprovalId,
			);
			clockMs = t0 + 80_000;
			instance._configureForTest({ resetOpenHandlesForTest: true, now: () => clockMs });
		});
		await runInDurableObject(stub, (instance: ConversationDO) => instance.alarm());
		await waitForStatus(uid, convId, "idle");

		// ZERO additional cloud-agent RPC sent; approval settles cleanly to `unknown` with `op_expired`!
		const reqsAfterExpiredAlarm = (await getMockEdgeRequests()).filter((r) => r.url.endsWith("/__internal/cloud-agent"));
		expect(reqsAfterExpiredAlarm).toHaveLength(3);

		const appr2Final = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT state, external_receipt, last_result_json FROM host_approvals WHERE approval_id = ?`, spawnApprovalId)
				.one() as { state: string; external_receipt: number; last_result_json: string | null },
		);
		expect(appr2Final.state).toBe("unknown");
		expect(appr2Final.external_receipt).toBe(0);
		expect(appr2Final.last_result_json ?? "").toContain("op_expired");
	});

	it("P1-6: propagates parent hops across room_mention, DO SQLite reload, wait_fired, agent_event, schedule reset, and approved cloud-agent execution", async () => {
		const uid = "alice";
		const convId = "cc_p3_hops_prop";
		const stub = await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_p3_hops",
			projectId: "proj_hops",
			botEpoch: 2,
			toolEffects: {
				worktree_create: "allow",
				agent_spawn: "allow",
				agent_send: "allow",
			},
		});

		// 1. Validation: reject negative, non-integer, and out-of-range hops cleanly with 400 invalid_hops
		for (const badHops of [-1, 1.5, 65]) {
			const badRes = await signedFetch(uid, convId, "POST", "/__internal/admit", {
				body: {
					producer: "relay_room",
					occurrenceId: `room:eng:bad-hops-${String(badHops)}`,
					kind: "room_mention",
					triggerKind: "room_mention_owner",
					trustClass: "owner_trusted",
					projectId: "proj_hops",
					targetRoom: "eng",
					hops: badHops,
					botEpoch: 2,
					text: "invalid hop count",
				} satisfies InternalAdmitRequestBody,
			});
			expect(badRes.status).toBe(400);
			expect(await badRes.json()).toMatchObject({ error: "invalid_hops" });
		}

		await configureMockEdge({
			cloudAgentResponses: [
				{ status: 200, body: { ok: true, allocationId: "alloc_h1", worktreePath: "/wt/h1" } },
				{ status: 200, body: { ok: true, agentId: "ag_h1", sessionId: "sess_h1", controllerGeneration: 1 } },
				{ status: 200, body: { ok: true, agentId: "ag_h1", sessionId: "sess_h1", controllerGeneration: 1 } },
				{ status: 200, body: { ok: true, agentId: "ag_h1", sessionId: "sess_h1", controllerGeneration: 1 } },
				{ status: 200, body: { ok: true, agentId: "ag_h1", sessionId: "sess_h1", controllerGeneration: 1 } },
				{ status: 200, body: { ok: true, agentId: "ag_h2", sessionId: "sess_h2", controllerGeneration: 1 } },
			],
		});

		let phase = 0;
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const last = ctx.messages.at(-1);
				if (last?.role === "toolResult") {
					const msg = makeAssistant(model, [{ type: "text", text: `Done phase ${phase}` }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
					return;
				}
				phase++;
				if (phase === 1) {
					// room_mention (hops: 2) -> worktree_create + agent_spawn + agent_send
					const msg = makeAssistant(
						model,
						[
							toolCall("h1", "worktree_create", { nodeId: "node_h", repoKey: "repo:github.com/acme/pika" }),
							toolCall("h2", "agent_spawn", { nodeId: "node_h", prompt: "hop 2 spawn" }),
							toolCall("h3", "agent_send", {
								nodeId: "node_h",
								agentId: "ag_h1",
								controllerGeneration: 1,
								prompt: "hop 2 send",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (phase === 2) {
					// wait_fired (no hops field) after DO SQLite reload -> should preserve active_turn_hops = 2!
					const msg = makeAssistant(
						model,
						[
							toolCall("h4", "agent_send", {
								nodeId: "node_h",
								agentId: "ag_h1",
								controllerGeneration: 1,
								prompt: "after reload wait_fired",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (phase === 3) {
					// agent_event (hops: 3) -> should propagate hops: 3!
					const msg = makeAssistant(
						model,
						[
							toolCall("h5", "agent_send", {
								nodeId: "node_h",
								agentId: "ag_h1",
								controllerGeneration: 1,
								prompt: "hop 3 wake send",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else {
					// owner_schedule (omits hops) -> should reset hops back to 0!
					const msg = makeAssistant(
						model,
						[toolCall("h6", "agent_spawn", { nodeId: "node_h", prompt: "fresh schedule spawn" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		// 2. Admit room_mention with hops: 2 -> verify all 3 cloud-agent ops carry hops: 2
		const roomAdmit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "relay_room",
				occurrenceId: "room:eng:msg-hop-2",
				kind: "room_mention",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				projectId: "proj_hops",
				targetRoom: "eng",
				hops: 2,
				botEpoch: 2,
				text: "@bot please check tests",
			} satisfies InternalAdmitRequestBody,
		});
		expect(roomAdmit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		const persistedHops1 = await runInDurableObject(stub, (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT active_turn_hops FROM host_meta WHERE singleton = 1`)
				.one() as { active_turn_hops: number };
			return row.active_turn_hops;
		});
		expect(persistedHops1).toBe(2);

		// 3. Simulate cold DO SQLite reload, then admit wait_fired without hops -> preserves active_turn_hops = 2!
		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});
		const waitAdmit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "pika_control",
				occurrenceId: "wait:hops-preserve-1",
				kind: "wait_fired",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				projectId: "proj_hops",
				targetRoom: "eng",
				botEpoch: 2,
				text: "Node came online after wait",
			} satisfies InternalAdmitRequestBody,
		});
		expect(waitAdmit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		// 4. Admit agent_event with hops: 3 -> propagates hops: 3 and persists active_turn_hops = 3!
		const eventAdmit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "cloud_agent",
				occurrenceId: "agent_ev:node_h:sess_h1:1:1",
				kind: "agent_event",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				projectId: "proj_hops",
				targetRoom: "eng",
				hops: 3,
				botEpoch: 2,
				text: "Local agent finished hop-3 task",
			} satisfies InternalAdmitRequestBody,
		});
		expect(eventAdmit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		const persistedHops3 = await runInDurableObject(stub, (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT active_turn_hops FROM host_meta WHERE singleton = 1`)
				.one() as { active_turn_hops: number };
			return row.active_turn_hops;
		});
		expect(persistedHops3).toBe(3);

		// 5. Admit schedule without hops -> resets active_turn_hops back to 0 (no stale leakage)!
		const schedAdmit = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "schedule",
				occurrenceId: "sched:hops-reset-1",
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				projectId: "proj_hops",
				botEpoch: 2,
				text: "Scheduled maintenance run",
			} satisfies InternalAdmitRequestBody,
		});
		expect(schedAdmit.status).toBe(200);
		await waitForStatus(uid, convId, "idle");

		const persistedHopsReset = await runInDurableObject(stub, (_i, state) => {
			const row = state.storage.sql
				.exec(`SELECT active_turn_hops FROM host_meta WHERE singleton = 1`)
				.one() as { active_turn_hops: number };
			return row.active_turn_hops;
		});
		expect(persistedHopsReset).toBe(0);

		const edgeBodies = (await getMockEdgeRequests())
			.filter((r) => r.url.endsWith("/__internal/cloud-agent"))
			.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		expect(edgeBodies).toHaveLength(6);
		expect(edgeBodies.map((b) => ({ op: b.op, hops: b.hops }))).toEqual([
			{ op: "worktree.create", hops: 2 },
			{ op: "agent.spawn", hops: 2 },
			{ op: "agent.send", hops: 2 },
			{ op: "agent.send", hops: 2 },
			{ op: "agent.send", hops: 3 },
			{ op: "agent.spawn", hops: 0 },
		]);
	});

	it("P1-6 (approvals): freezes hops on open approval and forwards exact hops through executeApprovedCloudAgentTool & approval_result even after intervening hop-0 turns and cold reload", async () => {
		const uid = "alice";
		const convId = "cc_p3_hops_appr";
		const stub = await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_p3_hops_ap",
			projectId: "proj_hops_ap",
			botEpoch: 2,
			toolEffects: {
				agent_spawn: "ask",
				agent_send: "allow",
			},
		});

		await configureMockEdge({
			cloudAgentResponses: [
				{ status: 200, body: { ok: true, agentId: "ag_ap_1", sessionId: "sess_ap_1", controllerGeneration: 1 } },
				{ status: 200, body: { ok: true, agentId: "ag_ap_1", sessionId: "sess_ap_1", controllerGeneration: 1 } },
			],
		});

		let turnStep = 0;
		let openedApprovalId = "";
		setTestProviderStreamFactory((model, ctx) => {
			const s = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const last = ctx.messages.at(-1);
				if (last?.role === "toolResult" && last.content[0]?.type === "text") {
					try {
						const parsed = JSON.parse(last.content[0].text) as { status?: string; approvalId?: string };
						if (parsed.status === "waiting_for_owner" && parsed.approvalId) {
							openedApprovalId = parsed.approvalId;
						}
					} catch {
						// ignore
					}
					const msg = makeAssistant(model, [{ type: "text", text: "Completed step." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
					return;
				}
				turnStep++;
				if (turnStep === 1) {
					// room_mention (hops: 2) requests agent_spawn (policy: ask)
					const msg = makeAssistant(
						model,
						[toolCall("ap_h1", "agent_spawn", { nodeId: "node_ap", prompt: "approved hop-2 spawn" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				} else if (turnStep === 2) {
					// Intervening schedule turn (hops: 0) completes without tools
					const msg = makeAssistant(model, [{ type: "text", text: "Schedule check ok." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				} else {
					// approval_result follow-up turn calls agent_send -> must still carry hops: 2!
					const msg = makeAssistant(
						model,
						[
							toolCall("ap_h2", "agent_send", {
								nodeId: "node_ap",
								agentId: "ag_ap_1",
								controllerGeneration: 1,
								prompt: "follow-up after approval_result",
							}),
						],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				}
			});
			return s;
		});

		// 1. Admit room_mention with hops: 2 -> opens approval freezing hops: 2
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "relay_room",
						occurrenceId: "room:ops:msg-ap-hop-2",
						kind: "room_mention",
						triggerKind: "room_mention_owner",
						trustClass: "owner_trusted",
						projectId: "proj_hops_ap",
						targetRoom: "ops",
						hops: 2,
						botEpoch: 2,
						text: "@bot deploy via local agent",
					} satisfies InternalAdmitRequestBody,
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convId, "idle");
		expect(openedApprovalId).toMatch(/^apr_/);

		const frozenRow = await runInDurableObject(stub, (_i, state) =>
			state.storage.sql
				.exec(`SELECT frozen_policy_target_json FROM host_approvals WHERE approval_id = ?`, openedApprovalId)
				.one() as { frozen_policy_target_json: string },
		);
		const frozenTarget = JSON.parse(frozenRow.frozen_policy_target_json) as Record<string, unknown>;
		expect(frozenTarget.hops).toBe(2);

		// 2. Intervening schedule turn resets host_meta.active_turn_hops to 0, followed by cold DO reload
		expect(
			(
				await signedFetch(uid, convId, "POST", "/__internal/admit", {
					body: {
						producer: "schedule",
						occurrenceId: "sched:intervening-hop-0",
						kind: "schedule",
						triggerKind: "owner_schedule",
						trustClass: "owner_trusted",
						projectId: "proj_hops_ap",
						botEpoch: 2,
						text: "Intervening hop-0 check",
					} satisfies InternalAdmitRequestBody,
				})
			).status,
		).toBe(200);
		await waitForStatus(uid, convId, "idle");

		await runInDurableObject(stub, (instance: ConversationDO) => {
			instance._configureForTest({ resetOpenHandlesForTest: true });
		});

		// 3. Owner approves -> executeApprovedCloudAgentTool forwards hops: 2 AND approval_result turn carries hops: 2!
		const apprResp = await signedFetch(uid, convId, "POST", "/commands", {
			body: {
				type: "approval_approve",
				approvalId: openedApprovalId,
				snapshot: {
					approvalId: openedApprovalId,
					frozenPolicyTarget: frozenTarget,
					snapPaused: false,
					snapEpoch: 2,
					snapPolicyEffect: "ask",
				},
			},
		});
		expect(apprResp.status).toBe(200);
		expect(await apprResp.json()).toMatchObject({ ok: true, state: "completed", externalReceipt: true });
		await waitForStatus(uid, convId, "idle");

		const edgeBodies = (await getMockEdgeRequests())
			.filter((r) => r.url.endsWith("/__internal/cloud-agent"))
			.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		expect(edgeBodies).toHaveLength(2);
		expect(edgeBodies[0]).toMatchObject({
			op: "agent.spawn",
			approvalId: openedApprovalId,
			hops: 2,
			triggerKind: "room_mention_owner",
			targetRoom: "ops",
		});
		expect(edgeBodies[1]).toMatchObject({
			op: "agent.send",
			hops: 2,
			triggerKind: "room_mention_owner",
			targetRoom: "ops",
		});
	});

	it("binds admissionId and hops strictly to the running turn while a hop-3 follow-up is queued", async () => {
		const uid = "alice";
		const convId = "cc_p16_overlap_1";
		await initBotConv(uid, convId, {
			ownerKind: "bot_persistent",
			botId: "bot_overlap",
			projectId: "proj_ov",
			botEpoch: 1,
			toolEffects: { agent_spawn: "allow" },
		});
		await configureMockEdge({
			cloudAgentResponses: [
				{
					status: 200,
					body: { ok: true, agentId: "ag_t1", sessionId: "sess_t1", controllerGeneration: 1 },
				},
				{
					status: 200,
					body: { ok: true, agentId: "ag_t2", sessionId: "sess_t2", controllerGeneration: 1 },
				},
			],
		});

		let releaseTurn1!: () => void;
		const turn1Gate = new Promise<void>((resolve) => {
			releaseTurn1 = resolve;
		});
		let turn1Started!: () => void;
		const turn1Running = new Promise<void>((resolve) => {
			turn1Started = resolve;
		});

		let step = 0;
		setTestProviderStreamFactory((model) => {
			const s = createAssistantMessageEventStream();
			const myStep = ++step;
			if (myStep === 1) {
				turn1Started();
				void turn1Gate.then(() => {
					const msg = makeAssistant(
						model,
						[toolCall("ov_t1", "agent_spawn", { nodeId: "node_ov", prompt: "turn 1" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				});
			} else if (myStep === 2) {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "Turn 1 done." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			} else if (myStep === 3) {
				queueMicrotask(() => {
					const msg = makeAssistant(
						model,
						[toolCall("ov_t2", "agent_spawn", { nodeId: "node_ov", prompt: "turn 2" })],
						"toolUse",
					);
					s.push({ type: "done", reason: "toolUse", message: msg });
					s.end(msg);
				});
			} else {
				queueMicrotask(() => {
					const msg = makeAssistant(model, [{ type: "text", text: "Turn 2 done." }]);
					s.push({ type: "done", reason: "stop", message: msg });
					s.end(msg);
				});
			}
			return s;
		});

		// 1. Start Turn 1 with `adm_room_rcd_hop1`, `hops: 1`.
		const admit1 = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "relay_room",
				occurrenceId: "ov-room-1",
				admissionId: "adm_room_rcd_hop1",
				kind: "room_mention",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				projectId: "proj_ov",
				targetRoom: "overlap-room",
				hops: 1,
				botEpoch: 1,
				whenBusy: "followUp",
				text: "@bot-a handle hop 1",
			} satisfies InternalAdmitRequestBody,
		});
		expect(admit1.status).toBe(200);
		expect(await admit1.json()).toMatchObject({ ok: true, admitted: true, queued: false });
		await turn1Running;

		// 2. While Turn 1 is STILL running, enqueue Turn 2 with `adm_room_rcd_hop3`, `hops: 3`.
		const admit2 = await signedFetch(uid, convId, "POST", "/__internal/admit", {
			body: {
				producer: "relay_room",
				occurrenceId: "ov-room-2",
				admissionId: "adm_room_rcd_hop3",
				kind: "room_mention",
				triggerKind: "room_mention_owner",
				trustClass: "owner_trusted",
				projectId: "proj_ov",
				targetRoom: "overlap-room",
				hops: 3,
				botEpoch: 1,
				whenBusy: "followUp",
				text: "@bot-a handle hop 3 follow-up",
			} satisfies InternalAdmitRequestBody,
		});
		expect(admit2.status).toBe(200);
		expect(await admit2.json()).toMatchObject({ ok: true, admitted: true, queued: true });

		// 3. Release Turn 1 and wait for both turns to finish.
		releaseTurn1();
		await waitForStatus(uid, convId, "idle");

		const edgeBodies = (await getMockEdgeRequests())
			.filter((r) => r.url.endsWith("/__internal/cloud-agent"))
			.map((r) => JSON.parse(r.body) as Record<string, unknown>);
		expect(edgeBodies).toHaveLength(2);
		expect(edgeBodies[0]).toMatchObject({
			op: "agent.spawn",
			admissionId: "adm_room_rcd_hop1",
			hops: 1,
			targetRoom: "overlap-room",
		});
		expect(edgeBodies[1]).toMatchObject({
			op: "agent.spawn",
			admissionId: "adm_room_rcd_hop3",
			hops: 3,
			targetRoom: "overlap-room",
		});
	});
});
