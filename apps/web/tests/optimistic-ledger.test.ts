import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { createElement, useSyncExternalStore } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type NodesClient,
	PREWARM_COOLDOWN_MS,
	PREWARM_DEBOUNCE_MS,
	PREWARM_HEADROOM_COOLDOWN_MS,
	stopTaskTargetKey,
	type ResolvedApprovalRecord,
} from "../src/nodes/client";
import type {
	AgentAttachEntry,
	AgentCommand,
	AgentInfo,
	AgentPrewarmStatus,
	ClientMessage,
	ConversationTools,
	TerminalInfo,
} from "../src/nodes/contract";
import { DevLatencyController } from "../src/nodes/dev-latency";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";
import { ConversationCanvas } from "../src/nodes/workspace/ConversationsView";
import { resetModelCatalogCacheForTests } from "../src/nodes/workspace/hud/modelCatalogClient";
import type { HarnessModelProvider } from "../src/nodes/workspace/modelPreferences";
import { groupTranscriptEntries, hasVisibleTranscriptItems } from "../src/nodes/workspace/WorklogGroup";
import { type FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import {
	connectFakeClient,
	makeAgent as baseAgent,
	makeConversation as baseConv,
	makeDiffRequest,
	makeNodeView,
	makeTerminal as baseTerminal,
	makeThread,
	reply,
	replyError,
} from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const activeClients: NodesClient[] = [];
beforeEach(() => {
	localStorage.clear();
	resetModelCatalogCacheForTests();
});
afterEach(() => {
	cleanup();
	for (const c of activeClients.splice(0)) c.dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({ agentId: "ag-1", sessionId: "sess-1", rootSessionId: "sess-1", name: "Worker One", cwd: "/home/me/pika", leafId: "e2", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium", serviceTier: "standard", sessionModes: [], ...overrides });
const makeConversation = (overrides: Partial<AgentInfo> = {}) =>
	baseConv({ agentId: "conv-1", sessionId: "conv-sess-1", rootSessionId: "conv-sess-1", name: "Chat One", cwd: "/home/me/pika", leafId: "e2", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium", serviceTier: "standard", sessionModes: [], ...overrides });
const makeTerminal = (overrides: Partial<TerminalInfo> = {}) => baseTerminal({ cwd: "/home/me/pika", createdAt: 1, ...overrides });
const noopConvProps = { onSpawnConversation: async () => {}, onUpdateTools: async () => {}, onAttach: () => {}, onDetach: () => {}, onCommand: async () => {}, onRespond: async () => {}, onStop: async () => {} };
const noopAgentProps = { onAttach: () => {}, onDetach: () => {}, onCommand: async () => {}, onRespond: async () => {}, onStop: async () => {} };

async function createConnectedHarness(
	options: {
		agents?: AgentInfo[];
		terminals?: TerminalInfo[];
		extraCapabilities?: string[];
		latencyController?: DevLatencyController;
		onMessage?: (msg: ClientMessage, node: FakeNode) => boolean | void;
	} = {},
) {
	const res = await connectFakeClient({
		nodeId: "node-1",
		nodeName: "remote-mac",
		repoPath: "/home/me/pika",
		pairFlow: true,
		agents: options.agents ?? [makeAgent()],
		terminals: options.terminals ?? [makeTerminal()],
		capabilities: ["terminal", "files", "agent", ...(options.extraCapabilities ?? [])],
		latencyController: options.latencyController,
		onMessage: options.onMessage,
	});
	activeClients.push(res.client);
	expect(res.client.getSnapshot().nodes[0]?.link.kind).toBe("ready");
	return res;
}

const attachOk = (fake: FakeNode, id: string, extra: Record<string, unknown> = {}) =>
	reply(fake, id, { generation: 1, sessionId: "sess-1", leafId: "e2", entries: [], hasMoreBefore: false, resync: false, runState: "idle", pendingRequests: [], ...extra });

const sendAgentEvent = (node: FakeNode, seq: number, event: Record<string, unknown>) =>
	node.send({ type: "agent.event", agentId: "ag-1", generation: 1, seq, event } as never);

const approvalResolutionEntry = (
	id: string,
	parentId: string | null,
	requestId: string,
	data: Record<string, unknown> = {},
): AgentAttachEntry => ({
	id,
	parentId,
	type: "custom",
	customType: "pika.approval_resolution",
	data: { v: 1, requestId, ...data },
});

const diffApprovalData = (note: string, resolvedAt: number) => ({
	method: "diff_review",
	title: "Apply edit to status.tsx",
	path: "apps/web/src/nodes/workspace/status.tsx",
	tool: "edit",
	outcome: { tone: "positive", decisionLabel: "Applied", summary: "apps/web/src/nodes/workspace/status.tsx", note },
	resolvedAt,
});

const editEntries: AgentAttachEntry[] = [
	{ id: "e1", parentId: null, type: "message", message: { role: "user", content: "edit status" } },
	{ id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "proposing" }] } },
];

describe("Unified OptimisticLedger & Mutations", () => {
	it("applies set_model (with atomic serviceTier), set_thinking_level, and setAgentServiceTier at 0ms under 300ms synthetic RTT", async () => {
		const latency = new DevLatencyController({ persist: false });
		const agentState = makeAgent();
		const { node, client, agentOf } = await createConnectedHarness({
			agents: [agentState],
			latencyController: latency,
			onMessage: (msg, fake) => {
				if (msg.type === "agent.command") {
					const cmd = msg.command;
					if (cmd.type === "set_model") {
						agentState.provider = cmd.provider;
						agentState.model = cmd.modelId;
						if (cmd.serviceTier) agentState.serviceTier = cmd.serviceTier;
						reply(fake, msg.id, { response: { command: "set_model", data: { provider: cmd.provider, model: cmd.modelId, ...(cmd.serviceTier ? { serviceTier: cmd.serviceTier } : {}) } } });
						return true;
					}
					if (cmd.type === "set_thinking_level") {
						agentState.thinking = cmd.level;
						reply(fake, msg.id, { response: { command: "set_thinking_level", data: { thinking: cmd.level } } });
						return true;
					}
					if (cmd.type === "set_service_tier") {
						agentState.serviceTier = cmd.serviceTier;
						reply(fake, msg.id, { response: { command: "set_service_tier", data: { serviceTier: cmd.serviceTier } } });
						return true;
					}
				}
			},
		});

		latency.setPreset("300ms");
		const t0 = performance.now();
		const modelPromise = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "gpt-5.2", serviceTier: "fast" });
		const thinkingPromise = client.commandAgent("node-1", "ag-1", { type: "set_thinking_level", level: "high" });

		const expected = { provider: "openai", model: "gpt-5.2", serviceTier: "fast", thinking: "high" };
		expect(performance.now() - t0).toBeLessThan(50);
		expect(agentOf()).toMatchObject(expected);
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(3);

		await node.send({ type: "agent.status", agent: makeAgent({ provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium", serviceTier: "standard" }) });
		expect(agentOf()).toMatchObject(expected);

		await Promise.all([modelPromise, thinkingPromise]);
		expect(agentOf()).toMatchObject(expected);
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(0);

		const tierPromise = client.setAgentServiceTier("node-1", "ag-1", "flex");
		expect(agentOf()?.serviceTier).toBe("flex");
		await tierPromise;
		expect(agentOf()?.serviceTier).toBe("flex");
	});

	it("rapid A -> B failure restores last server-confirmed truth (never failed A) and preserves concurrent agent.status", async () => {
		const pendingReplies: Array<{ resolve: (ok: boolean) => void }> = [];
		const { node, client, agentOf } = await createConnectedHarness({
			agents: [makeAgent({ provider: "anthropic", model: "orig-model", thinking: "medium", runState: "idle" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.command" && msg.command.type === "set_model") {
					const cmd = msg.command;
					pendingReplies.push({
						resolve: (ok) => ok
							? reply(fake, msg.id, { response: { command: "set_model", data: { provider: cmd.provider, model: cmd.modelId } } })
							: replyError(fake, msg.id, "invalid", `failed ${cmd.modelId}`),
					});
					return true;
				}
			},
		});

		const pA = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "model-A" });
		expect(agentOf()?.model).toBe("model-A");
		const pB = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "magpie", modelId: "model-B" });
		expect(agentOf()?.model).toBe("model-B");
		await settle();
		expect(pendingReplies).toHaveLength(2);

		await node.send({ type: "agent.status", agent: makeAgent({ provider: "anthropic", model: "orig-model", thinking: "high", runState: "running" }) });
		await settle();
		expect(agentOf()).toMatchObject({ model: "model-B", thinking: "high", runState: "running" });

		pendingReplies[0]!.resolve(false);
		await expect(pA).rejects.toThrow("failed model-A");
		expect(agentOf()).toMatchObject({ provider: "magpie", model: "model-B", thinking: "high", runState: "running" });

		pendingReplies[1]!.resolve(false);
		await expect(pB).rejects.toThrow("failed model-B");
		expect(agentOf()).toMatchObject({ provider: "anthropic", model: "orig-model", thinking: "high", runState: "running" });

		pendingReplies.length = 0;
		const pA2 = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "model-A2" });
		const pB2 = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "magpie", modelId: "model-B2" });
		await settle();
		pendingReplies[0]!.resolve(true);
		await pA2;
		expect(agentOf()?.model).toBe("model-B2");
		pendingReplies[1]!.resolve(false);
		await expect(pB2).rejects.toThrow("failed model-B2");
		expect(agentOf()).toMatchObject({ provider: "openai", model: "model-A2" });
	});

	it("optimistically projects archive & pin with single-flight coalescing, zero stale double-toggle flips, and rollback on failure", async () => {
		const archiveCalls: Array<{ archived: boolean; pinned?: boolean; reply: (ok: boolean) => void }> = [];
		let serverAgent = makeAgent({ archived: false, pinned: false });

		const { client, agentOf } = await createConnectedHarness({
			agents: [serverAgent],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.archive") {
					archiveCalls.push({
						archived: msg.archived,
						...(msg.pinned !== undefined ? { pinned: msg.pinned } : {}),
						reply: (ok) => {
							if (!ok) return replyError(fake, msg.id, "internal", "archive failed");
							serverAgent = { ...serverAgent, archived: msg.archived, ...(msg.pinned !== undefined ? { pinned: msg.pinned } : {}) };
							reply(fake, msg.id, { agent: serverAgent });
						},
					});
					return true;
				}
			},
		});

		const p1 = client.toggleAgentPin("node-1", "ag-1");
		expect(agentOf()?.pinned).toBe(true);
		const p2 = client.toggleAgentPin("node-1", "ag-1");
		expect(agentOf()?.pinned).toBe(false);

		await settle();
		expect(archiveCalls).toHaveLength(1);
		expect(archiveCalls[0]).toMatchObject({ archived: false, pinned: true });

		archiveCalls[0]!.reply(true);
		await p1;
		await settle();
		expect(agentOf()?.pinned).toBe(false);
		expect(archiveCalls).toHaveLength(2);
		expect(archiveCalls[1]).toMatchObject({ archived: false, pinned: false });
		archiveCalls[1]!.reply(true);
		await p2;
		expect(agentOf()?.pinned).toBe(false);

		archiveCalls.length = 0;
		const pPin = client.archiveAgent("node-1", "ag-1", false, true);
		expect(agentOf()).toMatchObject({ archived: false, pinned: true });
		const pArch = client.archiveAgent("node-1", "ag-1", true);
		expect(agentOf()).toMatchObject({ archived: true, pinned: true });
		await settle();
		expect(archiveCalls).toHaveLength(1);
		archiveCalls[0]!.reply(true);
		await pPin;
		await settle();
		expect(archiveCalls).toHaveLength(2);
		expect(archiveCalls[1]).toMatchObject({ archived: true });
		archiveCalls[1]!.reply(true);
		await pArch;
		expect(agentOf()).toMatchObject({ archived: true, pinned: true });

		archiveCalls.length = 0;
		const pFail = client.archiveAgent("node-1", "ag-1", false);
		expect(agentOf()?.archived).toBe(false);
		await settle();
		archiveCalls[0]!.reply(false);
		await expect(pFail).rejects.toThrow("archive failed");
		expect(agentOf()?.archived).toBe(true);
		expect(client.getAgentMutationMeta("node-1", "ag-1").lastRollback?.message).toContain("archive failed");
	});

	it("optimistically hides deleted agent at 0ms and restores row at exact index on error", async () => {
		let replyDelete: ((ok: boolean) => void) | undefined;
		const { client } = await createConnectedHarness({
			agents: ["1", "2", "3"].map((n) => makeAgent({ agentId: `ag-${n}`, sessionId: `s${n}`, rootSessionId: `s${n}` })),
			onMessage: (msg, fake) => {
				if (msg.type === "agent.delete") {
					replyDelete = (ok) => ok
						? reply(fake, msg.id, { deleted: true, removedAgentIds: ["ag-2"], removedFiles: 1 })
						: replyError(fake, msg.id, "forbidden", "admin required");
					return true;
				}
			},
		});

		const ids = () => client.getSnapshot().nodes[0]?.agents?.map((a) => a.agentId);
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		const pFail = client.deleteAgent("node-1", "s2");
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		replyDelete!(false);
		await expect(pFail).rejects.toThrow("admin required");
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		const pOk = client.deleteAgent("node-1", "s2");
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		replyDelete!(true);
		await pOk;
		expect(ids()).toEqual(["ag-1", "ag-3"]);
	});

	it("coalesces rapid conversationTools toggles (Memory -> Web -> MCP) in single-flight with ZERO clobber race", async () => {
		const rpcLog: Array<{ tools: ConversationTools; reply: (ok: boolean) => void }> = [];
		let serverConv = makeConversation({ conversationTools: { memory: false, web: false, browser: false, mcp: false } });

		const { client, agentOf } = await createConnectedHarness({
			agents: [serverConv],
			onMessage: (msg, fake) => {
				if (msg.type === "conversation.updateTools") {
					rpcLog.push({
						tools: { ...msg.conversationTools },
						reply: (ok) => {
							if (!ok) return replyError(fake, msg.id, "internal", "worker recycle failed");
							serverConv = { ...serverConv, conversationTools: { ...msg.conversationTools } };
							reply(fake, msg.id, { agent: serverConv });
						},
					});
					return true;
				}
			},
		});

		const pMem = client.toggleConversationTool("node-1", "conv-1", "memory");
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: false, browser: false, mcp: false });

		const pWeb = client.toggleConversationTool("node-1", "conv-1", "web");
		const pMcp = client.toggleConversationTool("node-1", "conv-1", "mcp");
		const wantAll = { memory: true, web: true, browser: false, mcp: true };
		expect(agentOf("conv-1")?.conversationTools).toEqual(wantAll);
		await settle();
		expect(rpcLog).toHaveLength(1);
		expect(rpcLog[0]!.tools).toEqual({ memory: true, web: false, browser: false, mcp: false });

		rpcLog[0]!.reply(true);
		await pMem;
		await settle();
		expect(agentOf("conv-1")?.conversationTools).toEqual(wantAll);
		expect(rpcLog).toHaveLength(2);
		expect(rpcLog[1]!.tools).toEqual(wantAll);
		rpcLog[1]!.reply(true);
		await Promise.all([pWeb, pMcp]);
		expect(agentOf("conv-1")?.conversationTools).toEqual(wantAll);

		rpcLog.length = 0;
		const pFailBrowser = client.toggleConversationTool("node-1", "conv-1", "browser");
		const pToggleMcpOff = client.toggleConversationTool("node-1", "conv-1", "mcp");
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: true, mcp: false });
		await settle();
		expect(rpcLog).toHaveLength(1);
		rpcLog[0]!.reply(false);
		await expect(pFailBrowser).rejects.toThrow("worker recycle failed");
		await settle();
		const wantFinal = { memory: true, web: true, browser: false, mcp: false };
		expect(agentOf("conv-1")?.conversationTools).toEqual(wantFinal);
		expect(rpcLog).toHaveLength(2);
		expect(rpcLog[1]!.tools).toEqual(wantFinal);
		rpcLog[1]!.reply(true);
		await pToggleMcpOff;
		expect(agentOf("conv-1")?.conversationTools).toEqual(wantFinal);
	});

	it("handles compact, abort, and stopTask deduplication cleanly", async () => {
		const commandCalls: Array<{ type: string; reply: (ok: boolean, data?: Record<string, unknown>) => void }> = [];
		const stopTaskCalls: Array<{ key: string; reply: (ok: boolean) => void }> = [];

		const { client, threadOf } = await createConnectedHarness({
			agents: [makeAgent({ sessionModes: [] })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") { attachOk(fake, msg.id); return true; }
				if (msg.type === "agent.command") {
					if (msg.command.type === "orchestration" && msg.command.action === "stop") {
						const target = msg.command.target;
						stopTaskCalls.push({
							key: stopTaskTargetKey(target),
							reply: (ok) => ok
								? reply(fake, msg.id, { response: { command: "orchestration", data: { action: "stop", stopped: true, scope: target.kind } } })
								: replyError(fake, msg.id, "internal", "stop failed"),
						});
						return true;
					}
					commandCalls.push({
						type: msg.command.type,
						reply: (ok, data = {}) => ok
							? reply(fake, msg.id, { response: { command: msg.command.type, data } })
							: replyError(fake, msg.id, "internal", `${msg.command.type} failed`),
					});
					return true;
				}
			},
		});

		await client.attachAgent("node-1", "ag-1");

		commandCalls.length = 0;
		const c1 = client.commandAgent("node-1", "ag-1", { type: "compact" });
		const c2 = client.commandAgent("node-1", "ag-1", { type: "compact" });
		expect(threadOf()?.compacting).toBe(true);
		expect(client.getAgentMutationMeta("node-1", "ag-1").compactingSince).toBeTypeOf("number");
		await settle();
		expect(commandCalls).toHaveLength(1);
		commandCalls[0]!.reply(true);
		await Promise.all([c1, c2]);
		expect(threadOf()?.compacting).toBe(false);
		expect(client.getAgentMutationMeta("node-1", "ag-1").compactingSince).toBeUndefined();

		commandCalls.length = 0;
		const a1 = client.commandAgent("node-1", "ag-1", { type: "abort" });
		const a2 = client.commandAgent("node-1", "ag-1", { type: "abort" });
		expect(client.getAgentMutationMeta("node-1", "ag-1").abortingSince).toBeTypeOf("number");
		await settle();
		expect(commandCalls).toHaveLength(1);
		commandCalls[0]!.reply(true);
		await Promise.all([a1, a2]);
		expect(client.getAgentMutationMeta("node-1", "ag-1").abortingSince).toBeUndefined();

		const targetA = { kind: "worker" as const, workerId: "w-1" };
		const targetB = { kind: "council" as const, councilId: "c-1" };
		const s1 = client.stopAgentTask("node-1", "ag-1", targetA);
		const s2 = client.stopAgentTask("node-1", "ag-1", targetA);
		const s3 = client.stopAgentTask("node-1", "ag-1", targetB);
		expect(client.getAgentMutationMeta("node-1", "ag-1").stoppingTasks.has("worker:w-1")).toBe(true);
		expect(client.getAgentMutationMeta("node-1", "ag-1").stoppingTasks.has("council:c-1")).toBe(true);
		await settle();
		expect(stopTaskCalls).toHaveLength(2);
		stopTaskCalls[0]!.reply(true);
		stopTaskCalls[1]!.reply(true);
		await Promise.all([s1, s2, s3]);
		expect(client.getAgentMutationMeta("node-1", "ag-1").stoppingTasks.size).toBe(0);
	});

	it("implements Dual-View Persistent Approval Lifecycle: 0ms badge clear, permanent settlement, pika.approval_resolution dedup, not_found neutral settle, and lossless rollback", async () => {
		const [req1, req2, req3] = [makeDiffRequest("req-1"), makeDiffRequest("req-2"), makeDiffRequest("req-3")];
		let respondHandler: ((id: string, reqId: string, fake: FakeNode) => void) | undefined;
		const initialAgent = makeAgent({ runState: "waiting_approval", pendingRequests: [req1] });

		const { node, client, agentOf, threadOf } = await createConnectedHarness({
			agents: [initialAgent],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachOk(fake, msg.id, { entries: editEntries, runState: "waiting_approval", pendingRequests: [req1], agent: initialAgent });
					return true;
				}
				if (msg.type === "agent.respond") { respondHandler?.(msg.id, msg.requestId, fake); return true; }
			},
		});

		await client.attachAgent("node-1", "ag-1");
		expect(agentOf()?.runState).toBe("waiting_approval");
		expect(agentOf()?.pendingRequests).toHaveLength(1);

		// Scenario 1: Happy path ACK -> permanent settled record + Phase 4 handoff dedup
		let replyAck: (() => void) | undefined;
		respondHandler = (id, _reqId, fake) => { replyAck = () => reply(fake, id, { agent: makeAgent({ runState: "running", pendingRequests: [] }) }); };
		const pRespond = client.respondAgent("node-1", "ag-1", "req-1", { choice: "apply", note: "looks great" });

		expect(agentOf()?.pendingRequests).toEqual([]);
		expect(agentOf()?.runState).toBe("running");
		expect(threadOf()?.runState).toBe("running");
		expect(client.getAgentMutationMeta("node-1", "ag-1").inFlightRequestIds.has("req-1")).toBe(true);
		const inFlightRec: ResolvedApprovalRecord | undefined = threadOf()?.resolvedApprovals?.[0];
		expect(inFlightRec).toMatchObject({
			requestId: "req-1",
			method: "diff_review",
			title: "Apply edit to status.tsx",
			summary: "apps/web/src/nodes/workspace/status.tsx",
			outcomeTone: "positive",
			decisionLabel: "Applied",
			note: "looks great",
			anchorEntryId: "e2",
			phase: "in_flight",
		});
		expect(inFlightRec?.pendingSnapshot).toEqual(req1);

		await settle();
		replyAck!();
		await pRespond;

		const settledRec = threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-1");
		expect(settledRec).toMatchObject({ requestId: "req-1", phase: "settled", outcomeTone: "positive", decisionLabel: "Applied", note: "looks great" });
		expect(settledRec?.pendingSnapshot).toBeUndefined();
		expect(client.getAgentMutationMeta("node-1", "ag-1").inFlightRequestIds.size).toBe(0);

		await new Promise((r) => setTimeout(r, 550));
		expect(threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-1")?.phase).toBe("settled");

		await sendAgentEvent(node, 10, { type: "entry_appended", agentId: "ag-1", entry: approvalResolutionEntry("e3-approval", "e2", "req-1") });
		await settle();
		expect(client.getAgentStreamSnapshot("node-1", "ag-1").handoffKeys.get("e3-approval")).toBe("ag-1:req-1");
		expect(threadOf()?.resolvedApprovals?.some((r) => r.requestId === "req-1")).toBe(false);

		// Scenario 2: not_found -> neutral settle
		await sendAgentEvent(node, 11, { type: "extension_ui_request", agentId: "ag-1", request: req2 });
		await settle();
		expect(agentOf()?.pendingRequests.map((r) => r.id)).toEqual(["req-2"]);

		respondHandler = (id, _reqId, fake) => replyError(fake, id, "not_found", "request already resolved");
		await expect(client.respondAgent("node-1", "ag-1", "req-2", { choice: "approve" })).rejects.toThrow("request already resolved");
		expect(agentOf()?.pendingRequests).toEqual([]);
		const neutralRec = threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-2");
		expect(neutralRec).toMatchObject({ requestId: "req-2", phase: "settled", outcomeTone: "neutral", decisionLabel: "Handled elsewhere", summary: "Expired or already resolved" });
		expect(neutralRec?.pendingSnapshot).toBeUndefined();

		// Scenario 3: Transient error -> lossless rollback preserving concurrent agent.status
		await sendAgentEvent(node, 12, { type: "extension_ui_request", agentId: "ag-1", request: req3 });
		await settle();
		expect(agentOf()?.runState).toBe("waiting_approval");

		let failTransient: (() => void) | undefined;
		respondHandler = (id, _reqId, fake) => { failTransient = () => replyError(fake, id, "internal", "relay timeout"); };
		const pFail = client.respondAgent("node-1", "ag-1", "req-3", { choice: "reject", note: "fix lint" });
		expect(agentOf()?.pendingRequests).toEqual([]);
		expect(agentOf()?.runState).toBe("running");

		await node.send({ type: "agent.status", agent: makeAgent({ model: "gpt-5-concurrent", runState: "waiting_approval", pendingRequests: [req3] }) });
		await settle();
		expect(agentOf()?.model).toBe("gpt-5-concurrent");
		expect(agentOf()?.pendingRequests).toEqual([]);

		failTransient!();
		await expect(pFail).rejects.toThrow("relay timeout");
		expect(threadOf()?.resolvedApprovals?.some((r) => r.requestId === "req-3")).toBe(false);
		expect(agentOf()?.pendingRequests.map((r) => r.id)).toEqual(["req-3"]);
		expect(agentOf()?.runState).toBe("waiting_approval");
		expect(threadOf()?.runState).toBe("waiting_approval");
		expect(agentOf()?.model).toBe("gpt-5-concurrent");
	});

	it("optimistically overlays terminal rename, checkout rename/hide, and agent name/workspace helpers with rollback", async () => {
		let failNext = false;
		const { client, repo, agentOf } = await createConnectedHarness({
			onMessage: (msg, fake) => {
				if (msg.type === "term.rename") {
					failNext ? replyError(fake, msg.id, "internal", "rename failed") : reply(fake, msg.id, { terminal: makeTerminal(msg.label ? { label: msg.label } : {}) });
					return true;
				}
				if (msg.type === "checkout.update") {
					failNext ? replyError(fake, msg.id, "internal", "checkout failed") : reply(fake, msg.id, { checkout: { ...repo, name: msg.name ?? "pika", named: true } });
					return true;
				}
			},
		});

		const renameOp = client.beginOptimisticAgentName("node-1", "ag-1", "Refactored Name");
		expect(agentOf()?.name).toBe("Refactored Name");
		renameOp.rollback("HTTP 500");
		expect(agentOf()?.name).toBe("Worker One");
		const renameOk = client.beginOptimisticAgentName("node-1", "ag-1", "Final Name");
		expect(agentOf()?.name).toBe("Final Name");
		renameOk.commit();
		expect(agentOf()?.name).toBe("Final Name");

		const wsOp = client.beginOptimisticAgentWorkspace("node-1", "ag-1", "ws-42");
		expect(agentOf()?.workspaceId).toBe("ws-42");
		wsOp.rollback("move failed");
		expect(agentOf()?.workspaceId).toBeUndefined();

		failNext = true;
		const pTermFail = client.renameTerminal("node-1", "t1", "Build Shell");
		expect(client.getSnapshot().nodes[0]?.terminals[0]?.label).toBe("Build Shell");
		await expect(pTermFail).rejects.toThrow("rename failed");
		expect(client.getSnapshot().nodes[0]?.terminals[0]?.label).toBeUndefined();

		const pChkFail = client.updateCheckout("node-1", repo.id, { name: "Atlas" });
		expect(client.getSnapshot().nodes[0]?.checkouts?.[0]?.name).toBe("Atlas");
		await expect(pChkFail).rejects.toThrow("checkout failed");
		expect(client.getSnapshot().nodes[0]?.checkouts?.[0]?.name).toBe("pika");
	});

	it("tombstones deleted agent at 0ms before beforeNodeDelete runs, enforces owner-first order, and rolls back if either step fails", async () => {
		const order: string[] = [];
		let replyNodeDelete: ((ok: boolean) => void) | undefined;
		const { node, client } = await createConnectedHarness({
			agents: ["1", "2", "3"].map((n) => makeAgent({ agentId: `ag-${n}`, sessionId: `s${n}`, rootSessionId: `s${n}` })),
			onMessage: (msg, fake) => {
				if (msg.type === "agent.delete") {
					order.push("node.delete");
					replyNodeDelete = (ok) => ok
						? reply(fake, msg.id, { deleted: true, removedAgentIds: ["ag-2"], removedFiles: 1 })
						: replyError(fake, msg.id, "internal", "node delete failed");
					return true;
				}
			},
		});

		const ids = () => client.getSnapshot().nodes[0]?.agents?.map((a) => a.agentId);
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		let rejectServerDelete!: (err: Error) => void;
		const pServerFail = client.deleteAgent("node-1", "s2", {
			beforeNodeDelete: () => new Promise<void>((_res, rej) => { order.push("server.delete"); rejectServerDelete = rej; }),
		});
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		expect(order).toEqual(["server.delete"]);
		await node.send({ type: "agent.status", agent: makeAgent({ agentId: "ag-2", sessionId: "s2", rootSessionId: "s2", runState: "running" }) });
		await settle();
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		expect(order).toEqual(["server.delete"]);
		rejectServerDelete(new Error("server HTTP 500"));
		await expect(pServerFail).rejects.toThrow("server HTTP 500");
		expect(order).toEqual(["server.delete"]);
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		order.length = 0;
		let resolveServerDelete!: () => void;
		const pNodeFail = client.deleteAgent("node-1", "s2", {
			beforeNodeDelete: () => new Promise<void>((res) => { order.push("server.delete"); resolveServerDelete = res; }),
		});
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		resolveServerDelete();
		await settle();
		expect(order).toEqual(["server.delete", "node.delete"]);
		replyNodeDelete!(false);
		await expect(pNodeFail).rejects.toThrow("node delete failed");
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		order.length = 0;
		const pOk = client.deleteAgent("node-1", "s2", { beforeNodeDelete: async () => { order.push("server.delete"); } });
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		expect(order).toEqual(["server.delete", "node.delete"]);
		replyNodeDelete!(true);
		await pOk;
		expect(ids()).toEqual(["ag-1", "ag-3"]);
	});

	it("prevents out-of-order stale ACK A (seq=1) from overwriting newer confirmed B (seq=2) while C (seq=3) is pending", async () => {
		const pendingReplies: Array<{ modelId: string; resolve: (ok: boolean) => void }> = [];
		const { client, agentOf } = await createConnectedHarness({
			agents: [makeAgent({ provider: "anthropic", model: "orig-model", name: "Orig Name", workspaceId: "ws-0" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.command" && msg.command.type === "set_model") {
					const cmd = msg.command;
					pendingReplies.push({
						modelId: cmd.modelId,
						resolve: (ok) => ok
							? reply(fake, msg.id, { response: { command: "set_model", data: { provider: cmd.provider, model: cmd.modelId } } })
							: replyError(fake, msg.id, "invalid", `failed ${cmd.modelId}`),
					});
					return true;
				}
			},
		});

		const pA = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "model-A" });
		const pB = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "google", modelId: "model-B" });
		const pC = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "magpie", modelId: "model-C" });
		expect(agentOf()?.model).toBe("model-C");
		await settle();
		expect(pendingReplies.map((r) => r.modelId)).toEqual(["model-A", "model-B", "model-C"]);

		pendingReplies[1]!.resolve(true);
		await pB;
		expect(agentOf()?.model).toBe("model-C");
		pendingReplies[0]!.resolve(true);
		await pA;
		expect(agentOf()?.model).toBe("model-C");
		pendingReplies[2]!.resolve(false);
		await expect(pC).rejects.toThrow("failed model-C");
		expect(agentOf()).toMatchObject({ provider: "google", model: "model-B" });

		const [nameA, nameB, nameC] = ["Name A", "Name B", "Name C"].map((n) => client.beginOptimisticAgentName("node-1", "ag-1", n));
		expect(agentOf()?.name).toBe("Name C");
		nameB!.commit();
		nameA!.commit();
		nameC!.rollback("rename C failed");
		expect(agentOf()?.name).toBe("Name B");

		const [wsA, wsB, wsC] = ["ws-A", "ws-B", "ws-C"].map((w) => client.beginOptimisticAgentWorkspace("node-1", "ag-1", w));
		expect(agentOf()?.workspaceId).toBe("ws-C");
		wsB!.commit();
		wsA!.commit();
		wsC!.rollback("move C failed");
		expect(agentOf()?.workspaceId).toBe("ws-B");
	});

	it("consumes authoritative AgentInfo from agent.command replies, syncs thread.runState + stream telemetry, and never lets stale out-of-order snapshots clobber non-overlapping confirmed lanes", async () => {
		const pendingReplies: Array<{ modelId: string; resolve: () => void }> = [];
		const { client, agentOf, threadOf } = await createConnectedHarness({
			agents: [makeAgent({ provider: "anthropic", model: "orig-model", thinking: "medium", serviceTier: "standard", runState: "idle" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachOk(fake, msg.id, { runState: "idle" });
					return true;
				}
				if (msg.type === "agent.command" && msg.command.type === "set_model") {
					const cmd = msg.command;
					pendingReplies.push({
						modelId: cmd.modelId,
						resolve: () =>
							reply(fake, msg.id, {
								response: { command: "set_model" },
								agent: makeAgent({
									provider: cmd.provider,
									model: cmd.modelId,
									thinking: cmd.thinking ?? "low",
									serviceTier: cmd.serviceTier ?? "standard",
									runState: cmd.modelId === "model-2" ? "running" : "idle",
									name: cmd.modelId === "model-2" ? "Updated Title" : "Stale Title",
									...(cmd.modelId === "model-2" ? { contextUsage: { tokens: 4200, contextWindow: 200_000, percent: 2.1 } } : {}),
								}),
							}),
					});
					return true;
				}
			},
		});

		await client.attachAgent("node-1", "ag-1");
		expect(threadOf()?.runState).toBe("idle");

		// p1 tracks only ["model"]; p2 tracks ["model", "thinking", "serviceTier"].
		const p1 = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "model-1" });
		const p2 = client.commandAgent("node-1", "ag-1", {
			type: "set_model",
			provider: "google",
			modelId: "model-2",
			thinking: "xhigh",
			serviceTier: "fast",
		});
		await settle();
		// Reply out of order: fresh p2 confirms first (syncing thread.runState + streamStore contextUsage).
		pendingReplies[1]!.resolve();
		await p2;
		expect(agentOf()).toMatchObject({
			provider: "google",
			model: "model-2",
			thinking: "xhigh",
			serviceTier: "fast",
			runState: "running",
			name: "Updated Title",
		});
		expect(threadOf()?.runState).toBe("running");
		expect(client.getAgentStreamSnapshot("node-1", "ag-1").contextUsage?.tokens).toBe(4200);

		// Now stale p1 resolves with older thinking/serviceTier/runState/name — must NOT clobber p2's confirmed state.
		pendingReplies[0]!.resolve();
		await p1;
		expect(agentOf()).toMatchObject({
			provider: "google",
			model: "model-2",
			thinking: "xhigh",
			serviceTier: "fast",
			runState: "running",
			name: "Updated Title",
		});
		expect(threadOf()?.runState).toBe("running");
		expect(client.getAgentStreamSnapshot("node-1", "ag-1").contextUsage?.tokens).toBe(4200);
	});
});

describe("Phase 4 Client Wiring: Capabilities, Prewarm, Atomic Config, Live Commands & Persisted Approvals", () => {
	it("exposes capabilities / hasCapability and merges live agent.status availableCommands on wake", async () => {
		const hibernated = makeAgent({ runState: "hibernated" });
		const { node, client, threadOf } = await createConnectedHarness({
			agents: [hibernated],
			extraCapabilities: ["bots", "browser", "rtc"],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") { attachOk(fake, msg.id, { runState: "hibernated", agent: hibernated }); return true; }
			},
		});

		expect(client.hasCapability("node-1", "bots")).toBe(true);
		expect(client.hasCapability("node-1", "browser")).toBe(true);
		expect(client.hasCapability("node-1", "rtc")).toBe(true);
		expect(client.hasCapability("node-1", "nonexistent.cap")).toBe(false);
		expect(client.capabilities("node-1").has("bots")).toBe(true);
		expect(client.getSnapshot().nodes[0]?.capabilities?.has("rtc")).toBe(true);

		await client.attachAgent("node-1", "ag-1");
		expect(threadOf()?.availableCommands).toBeUndefined();
		expect(client.resolveCommands("node-1", "ag-1", "agent").some((c) => c.name === "repo-release")).toBe(false);

		await node.send({
			type: "agent.status",
			agent: makeAgent({ runState: "idle" }),
			availableCommands: [
				{ name: "compact", description: "Compact", source: "builtin" },
				{ name: "repo-release", description: "Cut a repo release", source: "skill" },
				{ name: "audit-pr", description: "Custom PR prompt", source: "prompt" },
			],
		});
		await settle();
		expect(threadOf()?.availableCommands?.map((c) => c.name)).toEqual(["compact", "repo-release", "audit-pr"]);
		expect(client.learnedCommands("node-1", "agent").map((c) => c.name)).toContain("repo-release");
		expect(client.resolveCommands("node-1", "ag-1", "agent").map((c) => c.name)).toEqual(expect.arrayContaining(["repo-release", "audit-pr"]));
	});

	it("handles NodesClient.prewarmAgent: dedup, 30s normal / 60s headroom cooldowns, re-hibernate reset, and silent error handling", async () => {
		const prewarmCalls: Array<{ agentId: string; reply: (status: AgentPrewarmStatus | Error) => void }> = [];
		const { node, client, agentOf } = await createConnectedHarness({
			agents: [
				makeAgent({ agentId: "ag-hib", runState: "hibernated", archived: false }),
				makeAgent({ agentId: "ag-idle", runState: "idle", archived: false }),
				makeAgent({ agentId: "ag-arch", runState: "hibernated", archived: true }),
			],
			extraCapabilities: ["agent.prewarm"],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.prewarm") {
					prewarmCalls.push({
						agentId: msg.agentId,
						reply: (outcome) => outcome instanceof Error
							? replyError(fake, msg.id, "io", outcome.message)
							: reply(fake, msg.id, { status: outcome, agentId: msg.agentId }),
					});
					return true;
				}
			},
		});

		for (const id of ["ag-idle", "ag-arch", "ag-missing"]) expect(await client.prewarmAgent("node-1", id)).toBeUndefined();
		expect(prewarmCalls).toHaveLength(0);

		let fakeNow = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

		const p1 = client.prewarmAgent("node-1", "ag-hib");
		expect(await client.prewarmAgent("node-1", "ag-hib")).toBeUndefined();
		await settle();
		expect(prewarmCalls).toHaveLength(1);
		expect(agentOf("ag-hib")?.runState).toBe("hibernated");
		prewarmCalls[0]!.reply("hydrating");
		expect(await p1).toBe("hydrating");
		expect(agentOf("ag-hib")?.runState).toBe("hibernated");

		fakeNow += PREWARM_COOLDOWN_MS - 1_000;
		expect(await client.prewarmAgent("node-1", "ag-hib")).toBeUndefined();
		expect(prewarmCalls).toHaveLength(1);

		fakeNow += 2_000;
		const pHeadroom = client.prewarmAgent("node-1", "ag-hib");
		await settle();
		expect(prewarmCalls).toHaveLength(2);
		prewarmCalls[1]!.reply("skipped_headroom");
		expect(await pHeadroom).toBe("skipped_headroom");

		fakeNow += 45_000;
		expect(await client.prewarmAgent("node-1", "ag-hib")).toBeUndefined();
		expect(prewarmCalls).toHaveLength(2);

		await node.send({ type: "agent.status", agent: makeAgent({ agentId: "ag-hib", runState: "idle" }) });
		await settle();
		await node.send({ type: "agent.status", agent: makeAgent({ agentId: "ag-hib", runState: "hibernated" }) });
		await settle();

		const pAfterRehib = client.prewarmAgent("node-1", "ag-hib");
		await settle();
		expect(prewarmCalls).toHaveLength(3);
		prewarmCalls[2]!.reply(new Error("worker fork failed"));
		expect(await pAfterRehib).toBeUndefined();
		expect(client.getSnapshot().nodes[0]?.error).toBeUndefined();
		expect(agentOf("ag-hib")?.runState).toBe("hibernated");

		fakeNow += PREWARM_HEADROOM_COOLDOWN_MS + 1_000;
		const pAfterHeadroom = client.prewarmAgent("node-1", "ag-hib");
		await settle();
		expect(prewarmCalls).toHaveLength(4);
		prewarmCalls[3]!.reply("already_warm");
		expect(await pAfterHeadroom).toBe("already_warm");
	});

	it("debounces silent typing pre-warm in ComposerDock and ConversationCanvas (500ms, cancel on clear/submit/unmount/switch, image attach, 0 spinner)", async () => {
		vi.useFakeTimers();
		const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
		const onPrewarm = vi.fn();

		const dockView = render(createElement(ComposerDock, { onSubmit: () => {}, onPrewarm, canPrewarm: true, prewarmScopeKey: "ag-hib-1" }));
		const textarea = dockView.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;

		fireEvent.change(textarea, { target: { value: "   \n\t " } });
		tick(PREWARM_DEBOUNCE_MS + 100);
		expect(onPrewarm).not.toHaveBeenCalled();

		fireEvent.change(textarea, { target: { value: "h" } });
		tick(300);
		expect(onPrewarm).not.toHaveBeenCalled();
		fireEvent.change(textarea, { target: { value: "" } });
		tick(PREWARM_DEBOUNCE_MS);
		expect(onPrewarm).not.toHaveBeenCalled();

		fireEvent.change(textarea, { target: { value: "fix bug" } });
		tick(PREWARM_DEBOUNCE_MS - 1);
		expect(onPrewarm).not.toHaveBeenCalled();
		expect(dockView.container.querySelector(".pika-spinner")).toBeNull();
		tick(1);
		expect(onPrewarm).toHaveBeenCalledTimes(1);

		onPrewarm.mockClear();
		fireEvent.change(textarea, { target: { value: "" } });
		fireEvent.change(textarea, { target: { value: "quick send" } });
		tick(200);
		fireEvent.click(dockView.container.querySelector<HTMLButtonElement>("[data-agent-send]")!);
		tick(PREWARM_DEBOUNCE_MS);
		expect(onPrewarm).not.toHaveBeenCalled();

		onPrewarm.mockClear();
		dockView.rerender(createElement(ComposerDock, { images: [{ type: "image", data: "AA==", mimeType: "image/png" }], onSubmit: () => {}, onPrewarm, canPrewarm: true, prewarmScopeKey: "ag-hib-1" }));
		tick(PREWARM_DEBOUNCE_MS);
		expect(onPrewarm).toHaveBeenCalledTimes(1);

		onPrewarm.mockClear();
		dockView.rerender(createElement(ComposerDock, { images: [], onSubmit: () => {}, onPrewarm, canPrewarm: true, prewarmScopeKey: "ag-hib-2" }));
		fireEvent.change(textarea, { target: { value: "draft before unmount" } });
		tick(250);
		dockView.unmount();
		tick(PREWARM_DEBOUNCE_MS);
		expect(onPrewarm).not.toHaveBeenCalled();

		const onConvPrewarm = vi.fn();
		const convAgent = makeConversation({ agentId: "conv-hib", runState: "hibernated" });
		const convNode = makeNodeView("node-1", [convAgent], { name: "Mac", capabilities: ["terminal", "files", "agent"] });
		const convView = render(
			createElement(ConversationCanvas, { nodes: [convNode], active: { key: "node-1:conv-hib", node: convNode, agent: convAgent }, ...noopConvProps, onPrewarm: onConvPrewarm }),
		);
		const convInput = convView.container.querySelector<HTMLTextAreaElement>("[data-conversation-input]")!;
		fireEvent.change(convInput, { target: { value: "   " } });
		tick(PREWARM_DEBOUNCE_MS + 50);
		expect(onConvPrewarm).not.toHaveBeenCalled();
		fireEvent.change(convInput, { target: { value: "hello" } });
		tick(PREWARM_DEBOUNCE_MS);
		expect(onConvPrewarm).toHaveBeenCalledTimes(1);
		expect(onConvPrewarm).toHaveBeenCalledWith("node-1", "conv-hib");
		convView.unmount();
	});

	it("supports agent.atomic_config: 1-RPC set_model with thinking + serviceTier in NodesClient ledger AND capability-gated scatter-plot click vs N-1 fallback", async () => {
		const receivedCmds: Array<{ cmd: AgentCommand; reply: (ok: boolean) => void }> = [];
		const { node, client, agentOf } = await createConnectedHarness({
			agents: [makeAgent({ provider: "anthropic", model: "claude-fable-5-2", thinking: "medium", serviceTier: "standard" })],
			extraCapabilities: ["agent.atomic_config"],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.command") {
					receivedCmds.push({
						cmd: msg.command,
						reply: (ok) => {
							if (ok && msg.command.type === "set_model") {
								reply(fake, msg.id, {
									response: {
										command: "set_model",
										data: {
											provider: msg.command.provider,
											model: msg.command.modelId,
											...(msg.command.thinking ? { thinking: msg.command.thinking } : {}),
											...(msg.command.serviceTier ? { serviceTier: msg.command.serviceTier } : {}),
										},
									},
								});
							} else replyError(fake, msg.id, "invalid", "atomic switch rejected");
						},
					});
					return true;
				}
			},
		});

		const wantAstra = { provider: "openai", model: "gpt-6.2-astra", thinking: "high", serviceTier: "fast" };
		const pOk = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "gpt-6.2-astra", thinking: "high", serviceTier: "fast" });
		expect(agentOf()).toMatchObject(wantAstra);
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(3);

		await node.send({ type: "agent.status", agent: makeAgent({ provider: "anthropic", model: "claude-fable-5-2", thinking: "medium", serviceTier: "standard" }) });
		await settle();
		expect(agentOf()).toMatchObject(wantAstra);
		expect(receivedCmds).toHaveLength(1);
		receivedCmds[0]!.reply(true);
		await pOk;
		expect(agentOf()).toMatchObject(wantAstra);
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(0);

		const pFail = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "google", modelId: "gemini-4-neon", thinking: "low", serviceTier: "flex" });
		expect(agentOf()).toMatchObject({ provider: "google", model: "gemini-4-neon", thinking: "low", serviceTier: "flex" });
		await settle();
		receivedCmds[1]!.reply(false);
		await expect(pFail).rejects.toThrow("atomic switch rejected");
		expect(agentOf()).toMatchObject(wantAstra);

		const providers: HarnessModelProvider[] = [
			{ providerId: "anthropic", name: "Anthropic", configured: true, models: [{ id: "claude-fable-5-2", name: "Claude Fable 5.2", reasoning: true, contextWindow: 1_000_000 }] },
			{ providerId: "openai", name: "OpenAI", configured: true, models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 }] },
		];
		const sentCommands: AgentCommand[] = [];
		const view = render(
			createElement(AgentThreadView, {
				node: "node-1",
				nodeName: "Mac",
				home: "/home/me",
				agent: makeAgent({ provider: "anthropic", model: "claude-fable-5-2", thinking: "medium", serviceTier: "standard" }),
				connected: true,
				providers,
				...noopAgentProps,
				onCommand: async (_id, cmd) => { sentCommands.push(cmd); },
			}),
		);
		fireEvent.click(view.container.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!);
		fireEvent.mouseEnter(document.querySelector<HTMLElement>("[data-model-row='openai/gpt-6.2-astra']")!);
		fireEvent.change(document.querySelector<HTMLInputElement>("[data-model-picker-search]")!, { target: { value: "astra" } });
		const highDot = document.querySelector<HTMLElement>("[data-chart-point='gpt-6.2-astra:standard:high']")!;
		expect(highDot).not.toBeNull();
		fireEvent.click(highDot);
		expect(sentCommands).toEqual([{ type: "set_model", provider: "openai", modelId: "gpt-6.2-astra", thinking: "high" }]);
		view.unmount();
	});

	it("renders persisted pika.approval_resolution entries (including mid-worklog ordering), preserves DOM identity via handoffKeys with 0 flicker/dedup, and renders identically across reload in Agent & Conversation views", async () => {
		const midWorklogEntries: AgentAttachEntry[] = [
			{ id: "e1", parentId: null, type: "message", message: { role: "user", content: "Edit status.tsx" } },
			{ id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "edit", arguments: { path: "status.tsx" } }] } },
			approvalResolutionEntry("e3-approval", "e2", "req-mid", diffApprovalData("looks clean", 1_700_000_000_123)),
			{ id: "e4", parentId: "e3-approval", type: "message", message: { role: "toolResult", toolCallId: "tc-1", toolName: "edit", content: [{ type: "text", text: "updated" }], isError: false } },
			{ id: "e5", parentId: "e4", type: "message", message: { role: "assistant", content: [{ type: "text", text: "All updated." }] } },
			{ id: "e6-future", parentId: "e5", type: "custom", customType: "pika.approval_resolution", data: { v: 2, requestId: "req-future", outcome: { tone: "positive", decisionLabel: "Approved" } } },
		];
		const grouped = groupTranscriptEntries(midWorklogEntries);
		expect(grouped.map((g) => g.kind)).toEqual(["entry", "worklog", "approval_resolution", "assistant", "entry"]);
		const worklog = grouped[1]!;
		expect(worklog.kind).toBe("worklog");
		if (worklog.kind === "worklog") {
			expect(worklog.steps).toHaveLength(1);
			expect(worklog.steps[0]).toMatchObject({ resultEntryId: "e4", status: "done" });
		}
		const approvalItem = grouped[2]!;
		expect(approvalItem.kind).toBe("approval_resolution");
		if (approvalItem.kind === "approval_resolution") {
			expect(approvalItem).toMatchObject({
				entryId: "e3-approval",
				requestId: "req-mid",
				outcomeTone: "positive",
				decisionLabel: "Applied",
				title: "Apply edit to status.tsx",
				summary: "apps/web/src/nodes/workspace/status.tsx",
				note: "looks clean",
			});
		}
		expect(hasVisibleTranscriptItems([approvalItem])).toBe(true);

		const liveReq = makeDiffRequest("req-live-1");
		const initialAgent = makeAgent({ runState: "waiting_approval", pendingRequests: [liveReq] });
		const { node, client } = await createConnectedHarness({
			agents: [initialAgent],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					attachOk(fake, msg.id, {
						entries: [editEntries[0]!, { id: "e2", parentId: "e1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Ready to apply" }] } }],
						runState: "waiting_approval",
						pendingRequests: [liveReq],
						agent: initialAgent,
					});
					return true;
				}
				if (msg.type === "agent.respond") { reply(fake, msg.id, { agent: makeAgent({ runState: "running", pendingRequests: [] }) }); return true; }
			},
		});
		await client.attachAgent("node-1", "ag-1");

		function LiveAgentHarness() {
			const snap = useSyncExternalStore(client.subscribe, client.getSnapshot);
			const nv = snap.nodes[0];
			return createElement(AgentThreadView, {
				node: "node-1",
				nodeName: "Mac",
				home: "/home/me",
				agent: nv?.agents?.find((a) => a.agentId === "ag-1"),
				thread: nv?.agentThreads?.get("ag-1"),
				connected: true,
				streamSource: client,
				...noopAgentProps,
				onRespond: async (agentId, requestId, response) => { await client.respondAgent("node-1", agentId, requestId, response); },
			});
		}

		const liveView = render(createElement(LiveAgentHarness));
		const cardPending = liveView.container.querySelector<HTMLElement>("[data-agent-approval='req-live-1']")!;
		expect(cardPending).not.toBeNull();
		fireEvent.change(liveView.container.querySelector<HTMLInputElement>("[data-diff-review-note]")!, { target: { value: "ship it" } });
		await act(async () => {
			fireEvent.click(liveView.container.querySelector<HTMLButtonElement>("[data-diff-apply]")!);
			await settle();
		});

		const cardSettled = liveView.container.querySelector<HTMLElement>("[data-agent-approval='req-live-1']")!;
		expect(cardSettled).toBe(cardPending);
		expect(cardSettled.getAttribute("data-approval-phase")).toBe("settled");
		expect(cardSettled.querySelector("[data-approval-decision]")?.textContent).toBe("Applied");
		expect(cardSettled.querySelector("[data-approval-note]")?.textContent).toContain("ship it");

		await act(async () => {
			await sendAgentEvent(node, 20, { type: "entry_appended", agentId: "ag-1", entry: approvalResolutionEntry("e3-live-approval", "e2", "req-live-1", diffApprovalData("ship it", 1_700_000_000_999)) });
			await settle();
		});

		expect(client.getAgentStreamSnapshot("node-1", "ag-1").handoffKeys.get("e3-live-approval")).toBe("ag-1:req-live-1");
		expect(liveView.container.querySelectorAll("[data-agent-approval='req-live-1']")).toHaveLength(1);
		const persistedCard = liveView.container.querySelector<HTMLElement>("[data-entry-id='e3-live-approval']")!;
		expect(persistedCard).toBe(cardPending);
		expect(persistedCard.querySelector("[data-approval-settled-row]")?.getAttribute("data-approval-tone")).toBe("positive");
		expect(persistedCard.querySelector("[data-approval-decision]")?.textContent).toBe("Applied");
		expect(persistedCard.querySelector("[data-approval-note]")?.textContent).toContain("ship it");
		liveView.unmount();

		const convAgent = makeConversation({ agentId: "conv-reload", runState: "idle" });
		const convNode = makeNodeView("node-1", [convAgent], { name: "Mac", capabilities: ["terminal", "files", "agent"] });
		const reloadedThread = makeThread({
			agentId: "conv-reload",
			hydrationState: "hydrated",
			sessionId: "conv-sess-1",
			leafId: "e-conv-deny",
			entries: [
				approvalResolutionEntry("e-conv-deny", null, "req-conv-deny", {
					method: "confirm",
					title: "Run external script",
					outcome: { tone: "negative", decisionLabel: "Denied", summary: "rm -rf /tmp/demo", note: "too risky" },
					resolvedAt: 1_700_000_001_000,
				}),
			],
			resolvedApprovals: [],
			optimisticPrompts: [],
		});
		const reloadView = render(
			createElement(ConversationCanvas, { nodes: [convNode], active: { key: "node-1:conv-reload", node: convNode, agent: convAgent }, thread: reloadedThread, ...noopConvProps }),
		);
		expect(reloadView.container.querySelector("[data-conversation-empty]")).toBeNull();
		const reloadedRow = reloadView.container.querySelector<HTMLElement>("[data-entry-id='e-conv-deny'] [data-approval-settled-row]")!;
		expect(reloadedRow).not.toBeNull();
		expect(reloadedRow.getAttribute("data-approval-tone")).toBe("negative");
		expect(reloadedRow.querySelector("[data-approval-decision]")?.textContent).toBe("Denied");
		expect(reloadedRow.querySelector("[data-approval-title]")?.textContent).toBe("Run external script");
		expect(reloadedRow.querySelector("[data-approval-summary]")?.textContent).toBe("rm -rf /tmp/demo");
		expect(reloadedRow.querySelector("[data-approval-note]")?.textContent).toContain("too risky");
		reloadView.unmount();
	});
});
