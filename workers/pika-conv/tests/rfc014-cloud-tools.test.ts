import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveDoName, signCloudConvHeaders } from "../src/auth.ts";
import type { ConversationDO } from "../src/conversation-do.ts";
import { setTestProviderStreamFactory } from "../src/provider.ts";
import { ServiceBindingBudget } from "../src/limits.ts";
import {
	type BotPolicyDecision,
	type BotPolicyDecisionRequest,
	type CloudToolHost,
	createPikaCloudExtension,
	type ToolApprovalRequest,
} from "../src/tools.ts";
import type { CloudDataAccessMode, CloudOwnerKind, Env, PolicyEffect } from "../src/types.ts";

const typedEnv = env as unknown as Env;

const NEW_TOOLS = [
	"room_read",
	"room_post",
	"relay_room",
	"relay_list",
	"relay_status",
	"relay_send",
	"recall_search",
	"recall_read",
	"recall_herder",
	"memory_forget",
] as const;

interface FetchCall {
	url: string;
	method: string | undefined;
	body: any;
}

function makeHost(opts?: {
	ownerKind?: CloudOwnerKind;
	mode?: CloudDataAccessMode;
	decision?: (req: BotPolicyDecisionRequest) => BotPolicyDecision;
	staticEffect?: PolicyEffect;
	edgeBody?: unknown;
	projectId?: string | null;
	budget?: ServiceBindingBudget;
}) {
	const calls: FetchCall[] = [];
	const approvals: ToolApprovalRequest[] = [];
	const decisions: BotPolicyDecisionRequest[] = [];
	let mode: CloudDataAccessMode = opts?.mode ?? "unrestricted";
	const budget = opts?.budget ?? new ServiceBindingBudget();
	const host: CloudToolHost = {
		env: {
			...typedEnv,
			PIKA_EDGE: {
				fetch: async (input: string, init?: RequestInit) => {
					calls.push({
						url: String(input),
						method: init?.method,
						body: init?.body ? JSON.parse(String(init.body)) : undefined,
					});
					const body = opts?.edgeBody ?? { marker: "CANNED_RFC014" };
					return new Response(typeof body === "string" ? body : JSON.stringify(body), {
						status: 200,
						headers: { "content-type": "application/json" },
					});
				},
			} as unknown as Fetcher,
		},
		uid: "alice",
		conversationId: "cc_rfc014_1",
		now: () => 1_700_000_000_000,
		getDataAccessMode: () => mode,
		setDataAccessMode: async (next) => {
			mode = next;
		},
		getToolsConfig: () => ({ memory: true, web: false, mcp: false, browser: false }),
		getPinnedLanguage: () => null,
		getServiceBindingBudget: () => budget,
		getProjectedContextBytes: async () => 0,
		resolveMagpieCloud: async () => null,
		resolveRemoteMcpServers: async () => [],
		getOwnerKind: () => opts?.ownerKind ?? "bot_persistent",
		getBotId: () => "bot_self",
		getProjectId: () => opts?.projectId ?? "proj_self",
		getToolEffect: () => opts?.staticEffect ?? "allow",
		requestBotPolicyDecision: async (req) => {
			decisions.push(req);
			return opts?.decision ? opts.decision(req) : { effect: "allow" as PolicyEffect };
		},
		requestToolApproval: async (req) => {
			approvals.push(req);
			return { approvalId: "appr_1", expiresAt: 1_700_000_060_000 };
		},
	};
	const tools = (createPikaCloudExtension(host as never).tools ?? []) as any[];
	const api = {
		taskId: 41,
		conversationId: 1,
		checkpoint: undefined,
		snapshot: async () => ({ run: { taskId: 40, inputs: [], turns: 1, first: 7 } }),
	};
	const run = (name: string, args: unknown): Promise<any> =>
		tools.find((t) => t.name === name).execute(args, api, BACKGROUND_CONTEXT);
	return { calls, approvals, decisions, host, tools, run, mode: () => mode };
}

function textOf(res: any): string {
	if (res && Array.isArray(res.output) && res.output[0]?.type === "text") return res.output[0].text;
	return "";
}

describe("RFC-014 cloud tools registration", () => {
	it("registers all 10 new tools", () => {
		const { tools } = makeHost();
		const names = tools.map((t) => t.name as string);
		for (const name of NEW_TOOLS) {
			expect(names).toContain(name);
		}
	});
});

describe("RFC-014 allow paths execute via /__internal/cloud-conv/tools", () => {
	it.each([
		["room_read", { room: "ops", limit: 5 }],
		["room_post", { room: "ops", text: "hello room" }],
		["relay_room", { action: "list" }],
		["relay_room", { action: "send", room: "ops", text: "hi there" }],
		["relay_status", {}],
		["relay_send", { room: "ops", text: "hi there" }],
		["relay_send", { to: "Milo", text: "hi milo" }],
		["recall_search", { query: "flaky test" }],
		["recall_read", { sessionId: "s-1" }],
		["recall_herder", {}],
		["memory_forget", { id: "note_1", expectedRevision: 3 }],
	])("executes %s with the shared endpoint contract", async (name, args) => {
		const { calls, run } = makeHost();
		const res = await run(name, args);
		expect(calls).toHaveLength(1);
		expect(calls[0].url).toContain("/__internal/cloud-conv/tools");
		expect(calls[0].method).toBe("POST");
		expect(calls[0].body.tool).toBe(name);
		expect(calls[0].body.conversationId).toBe("cc_rfc014_1");
		expect(textOf(res)).toContain("CANNED_RFC014");
		expect(res.isError).toBeFalsy();
	});

	it("passes relayRoomAction hint for relay_room", async () => {
		const { run, decisions } = makeHost();
		await run("relay_room", { action: "history", room: "ops" });
		expect(decisions[0].argsHint?.relayRoomAction).toBe("history");
		expect(decisions[0].target?.roomName).toBe("ops");
	});

	it("passes relaySendTarget hint for relay_send to a #room", async () => {
		const { run, decisions } = makeHost();
		await run("relay_send", { to: "#ops", text: "hi" });
		expect(decisions[0].argsHint?.relaySendTarget).toBe("room");
		expect(decisions[0].target?.roomName).toBe("ops");
	});

	it("passes relaySendTarget human_or_own_agent for a named DM", async () => {
		const { run, decisions } = makeHost();
		await run("relay_send", { to: "Milo", text: "hi" });
		expect(decisions[0].argsHint?.relaySendTarget).toBe("human_or_own_agent");
	});
});

describe("RFC-014 deny paths never fetch", () => {
	it.each([
		["room_read", { room: "ops" }],
		["room_post", { room: "ops", text: "x" }],
		["relay_room", { action: "list" }],
		["relay_send", { to: "Milo", text: "x" }],
		["recall_search", { query: "q" }],
		["recall_read", { sessionId: "s-1" }],
		["recall_herder", {}],
		["memory_forget", { id: "n1", expectedRevision: 1 }],
	])("dynamic deny blocks %s without fetch", async (name, args) => {
		const { calls, run } = makeHost({ decision: () => ({ effect: "deny", reason: "nope" }) });
		const res = await run(name, args);
		expect(textOf(res)).toContain("policy_denied");
		expect(calls).toHaveLength(0);
	});

	it("static deny blocks relay_list without fetch (no dynamic decision)", async () => {
		const { calls, run, host } = makeHost({ staticEffect: "deny" });
		(host as any).requestBotPolicyDecision = undefined;
		const res = await run("relay_list", {});
		expect(textOf(res)).toContain("policy_denied");
		expect(calls).toHaveLength(0);
	});

	it("static deny blocks room_read without fetch (no dynamic decision)", async () => {
		const { calls, run, host } = makeHost({ staticEffect: "deny" });
		(host as any).requestBotPolicyDecision = undefined;
		const res = await run("room_read", { room: "ops" });
		expect(textOf(res)).toContain("policy_denied");
		expect(calls).toHaveLength(0);
	});
});

describe("RFC-014 ask path parks for owner approval", () => {
	it("room_post ask returns waiting_for_owner, calls approval once, never fetches", async () => {
		const { calls, run, approvals } = makeHost({ decision: () => ({ effect: "ask" }) });
		const res = await run("room_post", { room: "ops", text: "please approve" });
		expect(textOf(res)).toContain("waiting_for_owner");
		expect(textOf(res)).toContain("appr_1");
		expect(approvals).toHaveLength(1);
		expect(approvals[0].toolName).toBe("room_post");
		expect(calls).toHaveLength(0);
	});

	it("memory_forget ask returns waiting_for_owner without fetch", async () => {
		const { calls, run, approvals } = makeHost({ decision: () => ({ effect: "ask" }) });
		const res = await run("memory_forget", { id: "n1", expectedRevision: 2, scopeKey: "project:p1" });
		expect(textOf(res)).toContain("waiting_for_owner");
		expect(approvals).toHaveLength(1);
		expect(approvals[0].toolName).toBe("memory_forget");
		expect(calls).toHaveLength(0);
	});
});

describe("relay_send bot DM refusal", () => {
	it.each([["actor:bot:other"], ["bot:other"], ["bot_other"]])(
		"refuses %s locally with bot_dm_refused_use_room, no fetch, no approval",
		async (to) => {
			const approvalSpy = vi.fn(async () => ({ approvalId: "x", expiresAt: 0 }));
			const { calls, run, host, approvals } = makeHost();
			(host as any).requestToolApproval = approvalSpy;
			const res = await run("relay_send", { to, text: "hi bot" });
			expect(textOf(res)).toContain("bot_dm_refused_use_room");
			expect(calls).toHaveLength(0);
			expect(approvalSpy).not.toHaveBeenCalled();
			expect(approvals).toHaveLength(0);
		},
	);
});

describe("relay_list client-side filtering", () => {
	const items = [
		{ id: "s1", handle: "milo", name: "Milo", title: "Fix auth", cwd: "/repo/auth", device: "mac1", deviceName: "MacBook", project: "pika" },
		{ id: "s2", handle: "nova", name: "Nova", title: "Docs", cwd: "/repo/docs", device: "linux1", deviceName: "Server", project: "docs" },
		{ id: "s3", handle: "pip", name: "Pip", title: "Auth tests", cwd: "/repo/auth2", device: "mac1", deviceName: "MacBook", project: "pika" },
	];

	it("filters by device (name or id, case-insensitive)", async () => {
		const { run } = makeHost({ edgeBody: { items } });
		const res = await run("relay_list", { device: "macbook" });
		const parsed = JSON.parse(textOf(res));
		expect(parsed.items.map((i: any) => i.id)).toEqual(["s1", "s3"]);
	});

	it("filters by project and query", async () => {
		const { run } = makeHost({ edgeBody: { items } });
		const byProject = JSON.parse(textOf(await run("relay_list", { project: "PIKA" })));
		expect(byProject.items.map((i: any) => i.id)).toEqual(["s1", "s3"]);
		const byQuery = JSON.parse(textOf(await run("relay_list", { query: "auth" })));
		expect(byQuery.items.map((i: any) => i.id)).toEqual(["s1", "s3"]);
	});
});

describe("human memory_forget guards", () => {
	it("rejects in external_tools mode without fetch", async () => {
		const { calls, run } = makeHost({ ownerKind: "human", mode: "external_tools" });
		const res = await run("memory_forget", { id: "n1", expectedRevision: 1 });
		expect(textOf(res)).toContain("memory_tainted");
		expect(calls).toHaveLength(0);
	});

	it("allows human execution in unrestricted mode and latches private_memory", async () => {
		const { calls, run, mode } = makeHost({ ownerKind: "human", mode: "unrestricted" });
		const res = await run("memory_forget", { id: "n1", expectedRevision: 1 });
		expect(textOf(res)).toContain("CANNED_RFC014");
		expect(calls).toHaveLength(1);
		expect(calls[0].body.tool).toBe("memory_forget");
		expect(mode()).toBe("private_memory");
	});
});

describe("validation", () => {
	it("rejects recall_read with multiple nonzero ranges without fetch", async () => {
		const { calls, run } = makeHost();
		const res = await run("recall_read", { sessionId: "s-1", seq: 5, fromTurn: 2 });
		expect(res.isError).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("rejects empty text room_post without fetch", async () => {
		const { calls, run } = makeHost();
		const res = await run("room_post", { room: "ops", text: "  " });
		expect(res.isError).toBe(true);
		expect(calls).toHaveLength(0);
	});

	it("parks for budget yield when the budget is exhausted", async () => {
		const budget = new ServiceBindingBudget(0);
		const { calls, run } = makeHost({ budget });
		const res = await run("room_read", { room: "ops" });
		// ToolPark sleep instead of settling a fake error; no fetch happens.
		expect(res.kind).toBe("sleep");
		expect(calls).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Regression (Astra 6.3 P1): approving an Ask-gated RFC-014 cloud tool must
// actually execute it via POST /__internal/cloud-conv/tools with
// ownerApproved: true — previously the approval executor threw
// `unsupported_approved_tool` and settled the approval as `unknown`.
// ---------------------------------------------------------------------------

const APR_MODEL_META = {
	id: "gpt-rfc014-apr",
	name: "GPT RFC014 Approval",
	api: "openai-completions",
	provider: "magpie",
	baseUrl: "https://magpie.example.com/v1",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 4096,
};

function aprMakeAssistant(model: Model<Api>, content: AssistantMessage["content"]): AssistantMessage {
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
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function aprSignedFetch(
	uid: string,
	convId: string,
	method: string,
	actionPath: string,
	body?: unknown,
	scopeExtra?: string,
): Promise<Response> {
	const headers = await signCloudConvHeaders(typedEnv, {
		dir: "e2c",
		uid,
		convId,
		method,
		relPath: actionPath,
		scopeExtra,
	});
	return SELF.fetch(
		`https://pika-conv.internal/u/${encodeURIComponent(uid)}/conversations/${convId}${actionPath}`,
		{
			method,
			headers: {
				...headers,
				...(body !== undefined ? { "content-type": "application/json" } : {}),
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		},
	);
}

async function aprWaitForStatus(
	uid: string,
	convId: string,
	expected: string,
	timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
	const start = Date.now();
	for (;;) {
		const res = await aprSignedFetch(uid, convId, "GET", "/status");
		const json = (await res.json()) as Record<string, unknown>;
		if (json.status === expected) return json;
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for status=${expected}, got ${JSON.stringify(json)}`);
		}
		await new Promise((r) => setTimeout(r, 25));
	}
}

describe("RFC-014 approved execution settles cleanly (unsupported_approved_tool regression)", () => {
	beforeEach(async () => {
		await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/reset", { method: "POST" });
		setTestProviderStreamFactory(null);
	});

	afterEach(() => {
		setTestProviderStreamFactory(null);
	});

	it.each([
		["memory_forget", { id: "note_1", expectedRevision: 3 }],
		["room_post", { room: "ops", text: "approved room post" }],
	])(
		"approving an Operator %s approval executes via /__internal/cloud-conv/tools with ownerApproved: true",
		async (toolName, toolArgs) => {
			const uid = "alice";
			const convId = `cc_rfc014_apr_${toolName}`;
			const nonce = `nonce-${convId}`;
			const toolEffects = { [toolName]: "ask" as PolicyEffect, memory_read: "allow" as PolicyEffect, memory_save: "allow" as PolicyEffect };
			await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/configure", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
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
							ownerKind: "bot_persistent",
							botId: "bot_1",
							botEpoch: 1,
							trustClass: "owner_trusted",
							projectId: null,
							soulMd: null,
							toolEffects,
							provider: APR_MODEL_META.provider,
							model: APR_MODEL_META.id,
							snapshotRev: 7,
							thinking: "off",
							serviceTier: "standard",
							tools: { memory: true, web: false, mcp: false, browser: false },
							modelMeta: APR_MODEL_META,
							magpieCloud: { baseUrl: "https://magpie.example.com", apiKey: "mp-key" },
						},
					},
					policyDecisionResponse: { status: 200, body: { effect: "ask", targetSummary: `Run ${toolName}` } },
					cloudConvToolResponse: { status: 200, body: { ok: true, tool: toolName } },
				}),
			});
			const stub = typedEnv.CONVERSATION_DO.getByName(await deriveDoName(uid, convId));
			const initRes = await aprSignedFetch(
				uid,
				convId,
				"POST",
				"/__internal/init",
				{
					uid,
					conversationId: convId,
					initNonce: nonce,
					sessionId: `sess-${convId}`,
					ownerKind: "bot_persistent",
					botId: "bot_1",
					trustClass: "owner_trusted",
					projectId: null,
					botEpoch: 1,
					soulMd: null,
					toolEffects,
					tools: { memory: true, web: false, mcp: false, browser: false },
					dataAccessMode: "unrestricted",
					modelMeta: APR_MODEL_META,
				},
				nonce,
			);
			if (initRes.status !== 200) {
				// The init body above intentionally mirrors the config tools shape;
				// retry once with the exact tools object if the DO rejects it.
				expect(initRes.status, await initRes.text()).toBe(200);
			}

			let llmTurn = 0;
			let seenToolOutput = "";
			setTestProviderStreamFactory((model, ctx) => {
				const s = createAssistantMessageEventStream();
				queueMicrotask(() => {
					llmTurn++;
					if (llmTurn === 1) {
						const msg = aprMakeAssistant(model, [
							{ type: "toolCall", id: "c1", name: toolName, arguments: toolArgs as never },
						]);
						msg.stopReason = "toolUse";
						s.push({ type: "done", reason: "toolUse", message: msg });
						s.end(msg);
					} else if (llmTurn === 2) {
						const tr = ctx.messages.find((m) => m.role === "toolResult");
						if (tr?.role === "toolResult" && tr.content[0]?.type === "text") {
							seenToolOutput = tr.content[0].text;
						}
						const msg = aprMakeAssistant(model, [{ type: "text", text: "Waiting for owner approval." }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
					} else {
						const msg = aprMakeAssistant(model, [{ type: "text", text: "Approval result received." }]);
						s.push({ type: "done", reason: "stop", message: msg });
						s.end(msg);
					}
				});
				return s;
			});

			const admitRes = await aprSignedFetch(uid, convId, "POST", "/__internal/admit", {
				producer: "pika_schedule",
				occurrenceId: `occ-rfc014-apr-${toolName}`,
				kind: "schedule",
				triggerKind: "owner_schedule",
				trustClass: "owner_trusted",
				botEpoch: 1,
				text: `Please run ${toolName}`,
			});
			expect(admitRes.status).toBe(200);
			const st = await aprWaitForStatus(uid, convId, "idle");
			expect(st.pendingApprovalsCount).toBe(1);
			const parsedToolOut = JSON.parse(seenToolOutput) as { status: string; approvalId: string };
			expect(parsedToolOut.status).toBe("waiting_for_owner");
			expect(parsedToolOut.approvalId).toMatch(/^apr_/);

			const aprRow = await runInDurableObject(stub, (_i: ConversationDO, state) => {
				return state.storage.sql
					.exec(`SELECT * FROM host_approvals WHERE approval_id = ?`, parsedToolOut.approvalId)
					.one() as Record<string, unknown>;
			});
			expect(aprRow.state).toBe("open");
			const frozenTarget = JSON.parse(String(aprRow.frozen_policy_target_json)) as Record<string, unknown>;

			// Owner approve: MUST execute once via /__internal/cloud-conv/tools
			// (previously threw unsupported_approved_tool and settled `unknown`).
			const approveResp = await aprSignedFetch(uid, convId, "POST", "/commands", {
				type: "approval_approve",
				approvalId: parsedToolOut.approvalId,
				snapshot: {
					approvalId: parsedToolOut.approvalId,
					frozenPolicyTarget: frozenTarget,
					snapPaused: false,
					snapEpoch: 1,
					snapPolicyEffect: "ask",
				},
			});
			expect(approveResp.status).toBe(200);
			expect(await approveResp.json()).toMatchObject({
				ok: true,
				approvalId: parsedToolOut.approvalId,
				state: "completed",
				externalReceipt: true,
			});

			const reqs = await (
				await typedEnv.PIKA_EDGE.fetch("https://pika-edge.internal/__test/requests")
			).json() as {
				requests: Array<{ method: string; url: string; body: string }>;
			};
			const toolReqs = reqs.requests.filter((r) => r.url.includes("/__internal/cloud-conv/tools"));
			expect(toolReqs).toHaveLength(1);
			const toolBody = JSON.parse(toolReqs[0].body) as Record<string, unknown>;
			expect(toolBody.tool).toBe(toolName);
			expect(toolBody.ownerApproved).toBe(true);
			expect(toolBody.taskId).toBe(parsedToolOut.approvalId);
			// memory_forget normalizes scopeKey: "user" into the frozen args.
			expect(toolBody.args).toEqual(
				toolName === "memory_forget" ? { ...toolArgs, scopeKey: "user" } : toolArgs,
			);

			await aprWaitForStatus(uid, convId, "idle");
			expect(llmTurn).toBe(3);
		},
	);
});
