import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodesClient, stopTaskTargetKey, type AgentThreadState, type ResolvedApprovalRecord } from "../src/nodes/client";
import type { AgentInfo, ClientMessage, ConversationTools, NodeMessage, PendingAgentUIRequest, TerminalInfo } from "../src/nodes/contract";
import { DevLatencyController, wrapWebSocketWithLatency } from "../src/nodes/dev-latency";
import { MemoryKeyStore } from "../src/nodes/identity";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

const activeClients: NodesClient[] = [];

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	for (const c of activeClients.splice(0)) c.dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-1",
		sessionId: "sess-1",
		rootSessionId: "sess-1",
		name: "Worker One",
		cwd: "/home/me/pika",
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: "e2",
		pendingRequests: [],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		serviceTier: "standard",
		sessionModes: [],
		...overrides,
	};
}

function makeConversation(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return makeAgent({
		agentId: "conv-1",
		sessionId: "conv-sess-1",
		rootSessionId: "conv-sess-1",
		name: "Chat One",
		kind: "conversation",
		conversationTools: { memory: false, web: false, browser: false, mcp: false },
		...overrides,
	});
}

function makeDiffRequest(id = "req-diff-1"): PendingAgentUIRequest {
	return {
		id,
		method: "diff_review",
		title: "Apply edit to status.tsx",
		payload: {
			path: "apps/web/src/nodes/workspace/status.tsx",
			before: "const old = 1;",
			after: "const next = 2;",
			tool: "edit",
		},
		createdAt: 1_700_000_000_000,
	};
}

function makeTerminal(overrides: Partial<TerminalInfo> = {}): TerminalInfo {
	return {
		terminalId: "t1",
		title: "bash",
		cwd: "/home/me/pika",
		cols: 80,
		rows: 24,
		pid: 42,
		createdAt: 1,
		argv: ["/bin/bash", "-l"],
		...overrides,
	};
}

async function createConnectedHarness(
	options: {
		agents?: AgentInfo[];
		terminals?: TerminalInfo[];
		latencyController?: DevLatencyController;
		onMessage?: (msg: ClientMessage, node: FakeNode) => boolean | void;
	} = {},
) {
	const node = await FakeNode.create("node-1");
	const baseWelcome = node.welcome.bind(node);
	node.welcome = () => ({
		...baseWelcome(),
		capabilities: [...baseWelcome().capabilities, "agent", "agent.service_tier", "conversation", "checkouts", "term.rename"],
	});

	const agents = options.agents ?? [makeAgent()];
	const terminals = options.terminals ?? [makeTerminal()];
	const repo = gitCheckout("a", "/home/me/pika", { name: "pika" });

	node.onMessage = (msg, fake) => {
		if (options.onMessage?.(msg, fake) === true) return;
		if (msg.type === "term.list") {
			void fake.send({ type: "reply", id: msg.id, result: { terminals } } as NodeMessage);
		} else if (msg.type === "agent.list") {
			void fake.send({ type: "reply", id: msg.id, result: { agents } } as NodeMessage);
		} else if (msg.type === "checkouts.list") {
			void fake.send({ type: "reply", id: msg.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
		} else if (msg.type === "agent.detach") {
			void fake.send({ type: "reply", id: msg.id, result: {} } as NodeMessage);
		}
	};

	const store = new MemoryKeyStore();
	const baseCreate = socketTo(node, "remote-mac");
	const create = options.latencyController ? () => wrapWebSocketWithLatency(baseCreate(), options.latencyController!) : baseCreate;

	const client = new NodesClient({
		socketUrl: "ws://pika.test/api/v1/node/connect",
		store,
		label: "Test",
		socket: { create },
	});
	activeClients.push(client);
	await client.start();
	await settle();

	node.allowed.add(client.getSnapshot().fingerprint!);
	client.pair("node-1");
	await settle();
	await client.confirmPin("node-1");
	await settle();
	expect(client.getSnapshot().nodes[0]?.link.kind).toBe("ready");

	return {
		node,
		client,
		repo,
		agentOf: (id = "ag-1") => client.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === id),
		threadOf: (id = "ag-1"): AgentThreadState | undefined => client.getSnapshot().nodes[0]?.agentThreads?.get(id),
	};
}

describe("Unified OptimisticLedger & Mutations", () => {
	it("applies set_model (with atomic serviceTier), set_thinking_level, and setAgentServiceTier at 0ms under 300ms synthetic RTT", async () => {
		const latency = new DevLatencyController({ persist: false });
		// Keep handshake fast, then enable 300ms RTT right before mutations.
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
						void fake.send({
							type: "reply",
							id: msg.id,
							result: {
								response: {
									command: "set_model",
									data: {
										provider: cmd.provider,
										model: cmd.modelId,
										...(cmd.serviceTier ? { serviceTier: cmd.serviceTier } : {}),
									},
								},
							},
						} as NodeMessage);
						return true;
					}
					if (cmd.type === "set_thinking_level") {
						agentState.thinking = cmd.level;
						void fake.send({
							type: "reply",
							id: msg.id,
							result: { response: { command: "set_thinking_level", data: { thinking: cmd.level } } },
						} as NodeMessage);
						return true;
					}
				}
				if (msg.type === "agent.set_service_tier") {
					agentState.serviceTier = msg.serviceTier;
					void fake.send({
						type: "reply",
						id: msg.id,
						result: { agent: { ...agentState } },
					} as NodeMessage);
					return true;
				}
			},
		});

		latency.setPreset("300ms");

		const t0 = performance.now();
		const modelPromise = client.commandAgent("node-1", "ag-1", {
			type: "set_model",
			provider: "openai",
			modelId: "gpt-5.2",
			serviceTier: "fast",
		});
		const thinkingPromise = client.commandAgent("node-1", "ag-1", {
			type: "set_thinking_level",
			level: "high",
		});

		// 0ms optimistic projection synchronously BEFORE 300ms RTT finishes.
		expect(performance.now() - t0).toBeLessThan(50);
		expect(agentOf()).toMatchObject({
			provider: "openai",
			model: "gpt-5.2",
			serviceTier: "fast",
			thinking: "high",
		});
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(3);

		// A stale agent.status carrying old values while 300ms RPC is in flight must not flicker UI back.
		await node.send({
			type: "agent.status",
			agent: makeAgent({ provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium", serviceTier: "standard" }),
		});
		expect(agentOf()).toMatchObject({
			provider: "openai",
			model: "gpt-5.2",
			serviceTier: "fast",
			thinking: "high",
		});

		await Promise.all([modelPromise, thinkingPromise]);
		expect(agentOf()).toMatchObject({
			provider: "openai",
			model: "gpt-5.2",
			serviceTier: "fast",
			thinking: "high",
		});
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(0);

		const tierPromise = client.setAgentServiceTier("node-1", "ag-1", "flex");
		expect(agentOf()?.serviceTier).toBe("flex");
		await tierPromise;
		expect(agentOf()?.serviceTier).toBe("flex");
	});

	it("rapid A -> B failure restores last server-confirmed truth (never failed A) and preserves concurrent agent.status", async () => {
		const pendingReplies: Array<{ id: string; ok: boolean; data?: Record<string, unknown>; resolve: (ok: boolean) => void }> = [];
		const { node, client, agentOf } = await createConnectedHarness({
			agents: [makeAgent({ provider: "anthropic", model: "orig-model", thinking: "medium", runState: "idle" })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.command" && msg.command.type === "set_model") {
					const cmd = msg.command;
					pendingReplies.push({
						id: msg.id,
						ok: false,
						resolve: (ok: boolean) => {
							if (ok) {
								void fake.send({
									type: "reply",
									id: msg.id,
									result: { response: { command: "set_model", data: { provider: cmd.provider, model: cmd.modelId } } },
								} as NodeMessage);
							} else {
								void fake.send({
									type: "reply",
									id: msg.id,
									error: { code: "invalid", message: `failed ${cmd.modelId}` },
								} as NodeMessage);
							}
						},
					});
					return true;
				}
			},
		});

		// Fire rapid A -> B before either resolves.
		const pA = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "model-A" });
		expect(agentOf()?.model).toBe("model-A");
		const pB = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "magpie", modelId: "model-B" });
		expect(agentOf()?.model).toBe("model-B");
		await settle();
		expect(pendingReplies).toHaveLength(2);

		// Concurrent server update changes runState and thinking while A & B are in flight.
		await node.send({
			type: "agent.status",
			agent: makeAgent({
				provider: "anthropic",
				model: "orig-model",
				thinking: "high",
				runState: "running",
			}),
		});
		await settle();
		expect(agentOf()).toMatchObject({ model: "model-B", thinking: "high", runState: "running" });

		// A fails first -> seq guard ignores stale rollback; B stays displayed!
		pendingReplies[0]!.resolve(false);
		await expect(pA).rejects.toThrow("failed model-A");
		expect(agentOf()).toMatchObject({ provider: "magpie", model: "model-B", thinking: "high", runState: "running" });

		// B fails -> rolls back cleanly to server-confirmed "orig-model" (NEVER failed "model-A"!)
		// while preserving concurrent runState: "running" and thinking: "high".
		pendingReplies[1]!.resolve(false);
		await expect(pB).rejects.toThrow("failed model-B");
		expect(agentOf()).toMatchObject({
			provider: "anthropic",
			model: "orig-model",
			thinking: "high",
			runState: "running",
		});

		// Now test A succeeds while B is in flight, then B fails -> restores server-confirmed A!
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
		const archiveCalls: Array<{
			archived: boolean;
			pinned?: boolean;
			reply: (ok: boolean) => void;
		}> = [];
		let serverAgent = makeAgent({ archived: false, pinned: false });

		const { client, agentOf } = await createConnectedHarness({
			agents: [serverAgent],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.archive") {
					const call = {
						archived: msg.archived,
						...(msg.pinned !== undefined ? { pinned: msg.pinned } : {}),
						reply: (ok: boolean) => {
							if (ok) {
								serverAgent = {
									...serverAgent,
									archived: msg.archived,
									...(msg.pinned !== undefined ? { pinned: msg.pinned } : {}),
								};
								void fake.send({ type: "reply", id: msg.id, result: { agent: serverAgent } } as NodeMessage);
							} else {
								void fake.send({
									type: "reply",
									id: msg.id,
									error: { code: "internal", message: "archive failed" },
								} as NodeMessage);
							}
						},
					};
					archiveCalls.push(call);
					return true;
				}
			},
		});

		// Rapid double-toggle on pin (true -> false) while first RPC is in flight.
		const p1 = client.toggleAgentPin("node-1", "ag-1");
		expect(agentOf()?.pinned).toBe(true);
		const p2 = client.toggleAgentPin("node-1", "ag-1");
		expect(agentOf()?.pinned).toBe(false);

		await settle();
		// Single-flight coalescer: ONLY 1 RPC in flight so far!
		expect(archiveCalls).toHaveLength(1);
		expect(archiveCalls[0]).toMatchObject({ archived: false, pinned: true });

		// Resolve RPC #1 (server replies pinned: true) -> UI MUST NOT flip back to true!
		archiveCalls[0]!.reply(true);
		await p1;
		await settle();
		expect(agentOf()?.pinned).toBe(false);
		expect(archiveCalls).toHaveLength(2);
		expect(archiveCalls[1]).toMatchObject({ archived: false, pinned: false });

		archiveCalls[1]!.reply(true);
		await p2;
		expect(agentOf()?.pinned).toBe(false);

		// Concurrent pin=true then archive=true merges cleanly on second coalesced RPC.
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

		// Failure rollback restores server truth (`archived: true`).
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
		const ag1 = makeAgent({ agentId: "ag-1", sessionId: "s1", rootSessionId: "s1" });
		const ag2 = makeAgent({ agentId: "ag-2", sessionId: "s2", rootSessionId: "s2" });
		const ag3 = makeAgent({ agentId: "ag-3", sessionId: "s3", rootSessionId: "s3" });
		let replyDelete: ((ok: boolean) => void) | undefined;

		const { client } = await createConnectedHarness({
			agents: [ag1, ag2, ag3],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.delete") {
					replyDelete = (ok: boolean) => {
						if (ok) {
							void fake.send({
								type: "reply",
								id: msg.id,
								result: { deleted: true, removedAgentIds: ["ag-2"], removedFiles: 1 },
							} as NodeMessage);
						} else {
							void fake.send({
								type: "reply",
								id: msg.id,
								error: { code: "forbidden", message: "admin required" },
							} as NodeMessage);
						}
					};
					return true;
				}
			},
		});

		const ids = () => client.getSnapshot().nodes[0]?.agents?.map((a) => a.agentId);
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		// 1. Delete fails -> row hides at 0ms, then restores at exact middle index on error.
		const pFail = client.deleteAgent("node-1", "s2");
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		replyDelete!(false);
		await expect(pFail).rejects.toThrow("admin required");
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		// 2. Delete succeeds -> row hides at 0ms and stays gone permanently.
		const pOk = client.deleteAgent("node-1", "s2");
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		replyDelete!(true);
		await pOk;
		expect(ids()).toEqual(["ag-1", "ag-3"]);
	});

	it("coalesces rapid conversationTools toggles (Memory -> Web -> MCP) in single-flight with ZERO clobber race", async () => {
		const rpcLog: Array<{ tools: ConversationTools; reply: (ok: boolean) => void }> = [];
		let serverConv = makeConversation({
			conversationTools: { memory: false, web: false, browser: false, mcp: false },
		});

		const { client, agentOf } = await createConnectedHarness({
			agents: [serverConv],
			onMessage: (msg, fake) => {
				if (msg.type === "conversation.updateTools") {
					rpcLog.push({
						tools: { ...msg.conversationTools },
						reply: (ok: boolean) => {
							if (ok) {
								serverConv = { ...serverConv, conversationTools: { ...msg.conversationTools } };
								void fake.send({ type: "reply", id: msg.id, result: { agent: serverConv } } as NodeMessage);
							} else {
								void fake.send({
									type: "reply",
									id: msg.id,
									error: { code: "internal", message: "worker recycle failed" },
								} as NodeMessage);
							}
						},
					});
					return true;
				}
			},
		});

		// t=0ms: toggle Memory -> fires RPC #1.
		const pMem = client.toggleConversationTool("node-1", "conv-1", "memory");
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: false, browser: false, mcp: false });

		// While RPC #1 is in flight, toggle Web then MCP -> projected updates at 0ms, NO second RPC fired yet.
		const pWeb = client.toggleConversationTool("node-1", "conv-1", "web");
		const pMcp = client.toggleConversationTool("node-1", "conv-1", "mcp");
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: false, mcp: true });
		await settle();
		expect(rpcLog).toHaveLength(1);
		expect(rpcLog[0]!.tools).toEqual({ memory: true, web: false, browser: false, mcp: false });

		// RPC #1 resolves with ONLY memory: true -> projected MUST NOT flicker web/mcp back to false!
		rpcLog[0]!.reply(true);
		await pMem;
		await settle();
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: false, mcp: true });

		// Coalescer immediately fires ONE merged RPC #2 with { memory: true, web: true, browser: false, mcp: true }.
		expect(rpcLog).toHaveLength(2);
		expect(rpcLog[1]!.tools).toEqual({ memory: true, web: true, browser: false, mcp: true });
		rpcLog[1]!.reply(true);
		await Promise.all([pWeb, pMcp]);
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: false, mcp: true });

		// Failure on RPC #1 while a new toggle is queued rolls back only the failed lane and still flushes the new lane.
		rpcLog.length = 0;
		const pFailBrowser = client.toggleConversationTool("node-1", "conv-1", "browser");
		const pToggleMcpOff = client.toggleConversationTool("node-1", "conv-1", "mcp");
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: true, mcp: false });
		await settle();
		expect(rpcLog).toHaveLength(1);
		rpcLog[0]!.reply(false);
		await expect(pFailBrowser).rejects.toThrow("worker recycle failed");
		await settle();
		// browser rolled back to false, mcp: false stayed projected and flushed in RPC #2!
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: false, mcp: false });
		expect(rpcLog).toHaveLength(2);
		expect(rpcLog[1]!.tools).toEqual({ memory: true, web: true, browser: false, mcp: false });
		rpcLog[1]!.reply(true);
		await pToggleMcpOff;
		expect(agentOf("conv-1")?.conversationTools).toEqual({ memory: true, web: true, browser: false, mcp: false });
	});

	it("handles selfdrive optimistic settling, waiting_ui immediate drop, and compact/abort/stopTask dedup", async () => {
		const commandCalls: Array<{ type: string; reply: (ok: boolean, data?: Record<string, unknown>) => void }> = [];
		const stopTaskCalls: Array<{ key: string; reply: (ok: boolean) => void }> = [];

		const { node, client, agentOf, threadOf } = await createConnectedHarness({
			agents: [makeAgent({ sessionModes: [] })],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					void fake.send({
						type: "reply",
						id: msg.id,
						result: {
							generation: 1,
							sessionId: "sess-1",
							leafId: "e2",
							entries: [],
							hasMoreBefore: false,
							resync: false,
							runState: "idle",
							pendingRequests: [],
						},
					} as NodeMessage);
					return true;
				}
				if (msg.type === "agent.command") {
					commandCalls.push({
						type: msg.command.type,
						reply: (ok: boolean, data: Record<string, unknown> = {}) => {
							if (ok) {
								void fake.send({
									type: "reply",
									id: msg.id,
									result: { response: { command: msg.command.type, data } },
								} as NodeMessage);
							} else {
								void fake.send({
									type: "reply",
									id: msg.id,
									error: { code: "internal", message: `${msg.command.type} failed` },
								} as NodeMessage);
							}
						},
					});
					return true;
				}
				if (msg.type === "agent.stopTask") {
					stopTaskCalls.push({
						key: stopTaskTargetKey(msg.target),
						reply: (ok: boolean) => {
							if (ok) {
								void fake.send({
									type: "reply",
									id: msg.id,
									result: { stopped: true, scope: msg.target.kind },
								} as NodeMessage);
							} else {
								void fake.send({
									type: "reply",
									id: msg.id,
									error: { code: "internal", message: "stop failed" },
								} as NodeMessage);
							}
						},
					});
					return true;
				}
			},
		});

		await client.attachAgent("node-1", "ag-1");

		// 1. Selfdrive toggle -> 0ms mode flip, stays projected during settling, confirmed on agent.status.
		const pSd = client.commandAgent("node-1", "ag-1", { type: "prompt", message: "/selfdrive" });
		expect(agentOf()?.sessionModes).toContain("selfdrive");
		await settle();
		commandCalls[0]!.reply(true);
		await pSd;
		// Still settling while awaiting agent.status confirmation.
		expect(agentOf()?.sessionModes).toContain("selfdrive");
		await node.send({ type: "agent.status", agent: makeAgent({ sessionModes: ["selfdrive"] }) });
		await settle();
		expect(agentOf()?.sessionModes).toContain("selfdrive");
		expect(client.getAgentMutationMeta("node-1", "ag-1").pendingLanes.size).toBe(0);

		// 2. Selfdrive returning waiting_ui drops optimistic flip immediately.
		commandCalls.length = 0;
		const pSdUi = client.commandAgent("node-1", "ag-1", { type: "prompt", message: "/selfdrive off" });
		expect(agentOf()?.sessionModes).not.toContain("selfdrive");
		await settle();
		commandCalls[0]!.reply(true, { disposition: "waiting_ui" });
		await pSdUi;
		expect(agentOf()?.sessionModes).toContain("selfdrive");

		// 3. Compact double-click dedup + `compacting` overlay.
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

		// 4. Abort double-click dedup.
		commandCalls.length = 0;
		const a1 = client.commandAgent("node-1", "ag-1", { type: "abort" });
		const a2 = client.commandAgent("node-1", "ag-1", { type: "abort" });
		expect(client.getAgentMutationMeta("node-1", "ag-1").abortingSince).toBeTypeOf("number");
		await settle();
		expect(commandCalls).toHaveLength(1);
		commandCalls[0]!.reply(true);
		await Promise.all([a1, a2]);
		expect(client.getAgentMutationMeta("node-1", "ag-1").abortingSince).toBeUndefined();

		// 5. stopTask in-flight dedup per targetKey (allowing distinct targets concurrently).
		const targetA = { kind: "subagent" as const, subagentId: "sub-1" };
		const targetB = { kind: "council" as const, councilId: "c-1" };
		const s1 = client.stopAgentTask("node-1", "ag-1", targetA);
		const s2 = client.stopAgentTask("node-1", "ag-1", targetA);
		const s3 = client.stopAgentTask("node-1", "ag-1", targetB);
		expect(client.getAgentMutationMeta("node-1", "ag-1").stoppingTasks.has("subagent:sub-1")).toBe(true);
		expect(client.getAgentMutationMeta("node-1", "ag-1").stoppingTasks.has("council:c-1")).toBe(true);
		await settle();
		expect(stopTaskCalls).toHaveLength(2);
		stopTaskCalls[0]!.reply(true);
		stopTaskCalls[1]!.reply(true);
		await Promise.all([s1, s2, s3]);
		expect(client.getAgentMutationMeta("node-1", "ag-1").stoppingTasks.size).toBe(0);
	});

	it("implements Dual-View Persistent Approval Lifecycle: 0ms badge clear, permanent settlement, pika.approval_resolution dedup, not_found neutral settle, and lossless rollback", async () => {
		const req1 = makeDiffRequest("req-1");
		const req2 = makeDiffRequest("req-2");
		const req3 = makeDiffRequest("req-3");
		let respondHandler: ((id: string, reqId: string, fake: FakeNode) => void) | undefined;

		const initialAgent = makeAgent({
			runState: "waiting_approval",
			pendingRequests: [req1],
		});

		const { node, client, agentOf, threadOf } = await createConnectedHarness({
			agents: [initialAgent],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.attach") {
					void fake.send({
						type: "reply",
						id: msg.id,
						result: {
							generation: 1,
							sessionId: "sess-1",
							leafId: "e2",
							entries: [
								{ id: "e1", parentId: null, type: "message", message: { role: "user", content: "edit status" } },
								{
									id: "e2",
									parentId: "e1",
									type: "message",
									message: { role: "assistant", content: [{ type: "text", text: "proposing" }] },
								},
							],
							hasMoreBefore: false,
							resync: false,
							runState: "waiting_approval",
							pendingRequests: [req1],
							agent: initialAgent,
						},
					} as NodeMessage);
					return true;
				}
				if (msg.type === "agent.respond") {
					respondHandler?.(msg.id, msg.requestId, fake);
					return true;
				}
			},
		});

		await client.attachAgent("node-1", "ag-1");
		expect(agentOf()?.runState).toBe("waiting_approval");
		expect(agentOf()?.pendingRequests).toHaveLength(1);

		// --- Scenario 1: Happy path ACK -> permanent settled record + Phase 4 handoff dedup ---
		let replyAck: (() => void) | undefined;
		respondHandler = (id, _reqId, fake) => {
			replyAck = () =>
				void fake.send({
					type: "reply",
					id,
					result: { agent: makeAgent({ runState: "running", pendingRequests: [] }) },
				} as NodeMessage);
		};

		const pRespond = client.respondAgent("node-1", "ag-1", "req-1", { choice: "apply", note: "looks great" });

		// t = 0ms: rail/tab badge cleared AND in_flight ResolvedApprovalRecord anchored at "e2".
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

		// On ACK: phase -> "settled", pendingSnapshot dropped, AND kept permanently in resolvedApprovals!
		const settledRec = threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-1");
		expect(settledRec).toMatchObject({
			requestId: "req-1",
			phase: "settled",
			outcomeTone: "positive",
			decisionLabel: "Applied",
			note: "looks great",
		});
		expect(settledRec?.pendingSnapshot).toBeUndefined();
		expect(client.getAgentMutationMeta("node-1", "ag-1").inFlightRequestIds.size).toBe(0);

		// Wait > 600ms to assert settled record is NEVER auto-deleted after 450ms (Locked Decision #2).
		await new Promise((r) => setTimeout(r, 550));
		expect(threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-1")?.phase).toBe("settled");

		// Phase 4 persisted `pika.approval_resolution` entry arrives -> handoff key recorded & in-memory record retired synchronously.
		await node.send({
			type: "agent.event",
			agentId: "ag-1",
			generation: 1,
			seq: 10,
			event: {
				type: "entry_appended",
				agentId: "ag-1",
				entry: {
					id: "e3-approval",
					parentId: "e2",
					type: "custom",
					customType: "pika.approval_resolution",
					data: { v: 1, requestId: "req-1" },
				},
			},
		});
		await settle();
		expect(client.getAgentStreamSnapshot("node-1", "ag-1").handoffKeys.get("e3-approval")).toBe("ag-1:req-1");
		expect(threadOf()?.resolvedApprovals?.some((r) => r.requestId === "req-1")).toBe(false);

		// --- Scenario 2: Error `not_found` -> settles neutrally ("Handled elsewhere") ---
		await node.send({
			type: "agent.event",
			agentId: "ag-1",
			generation: 1,
			seq: 11,
			event: { type: "extension_ui_request", agentId: "ag-1", request: req2 },
		});
		await settle();
		expect(agentOf()?.pendingRequests.map((r) => r.id)).toEqual(["req-2"]);

		respondHandler = (id, _reqId, fake) => {
			void fake.send({
				type: "reply",
				id,
				error: { code: "not_found", message: "request already resolved" },
			} as NodeMessage);
		};
		await expect(client.respondAgent("node-1", "ag-1", "req-2", { choice: "approve" })).rejects.toThrow("request already resolved");
		expect(agentOf()?.pendingRequests).toEqual([]);
		expect(threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-2")).toMatchObject({
			requestId: "req-2",
			phase: "settled",
			outcomeTone: "neutral",
			decisionLabel: "Handled elsewhere",
			summary: "Expired or already resolved",
		});
		expect(threadOf()?.resolvedApprovals?.find((r) => r.requestId === "req-2")?.pendingSnapshot).toBeUndefined();

		// --- Scenario 3: Transient error -> rollback restores pendingRequests + waiting_approval while preserving concurrent agent.status ---
		await node.send({
			type: "agent.event",
			agentId: "ag-1",
			generation: 1,
			seq: 12,
			event: { type: "extension_ui_request", agentId: "ag-1", request: req3 },
		});
		await settle();
		expect(agentOf()?.runState).toBe("waiting_approval");

		let failTransient: (() => void) | undefined;
		respondHandler = (id, _reqId, fake) => {
			failTransient = () =>
				void fake.send({
					type: "reply",
					id,
					error: { code: "internal", message: "relay timeout" },
				} as NodeMessage);
		};
		const pFail = client.respondAgent("node-1", "ag-1", "req-3", { choice: "reject", note: "fix lint" });
		expect(agentOf()?.pendingRequests).toEqual([]);
		expect(agentOf()?.runState).toBe("running");

		// Concurrent agent.status updates model while respondAgent is in flight.
		await node.send({
			type: "agent.status",
			agent: makeAgent({
				model: "gpt-5-concurrent",
				runState: "waiting_approval",
				pendingRequests: [req3],
			}),
		});
		await settle();
		// Still optimistically hidden while in flight, with updated model visible.
		expect(agentOf()?.model).toBe("gpt-5-concurrent");
		expect(agentOf()?.pendingRequests).toEqual([]);

		failTransient!();
		await expect(pFail).rejects.toThrow("relay timeout");
		// Rollback removes in_flight record, restores pendingRequests + waiting_approval, and keeps model: "gpt-5-concurrent"!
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
					if (failNext) {
						void fake.send({ type: "reply", id: msg.id, error: { code: "internal", message: "rename failed" } } as NodeMessage);
					} else {
						void fake.send({
							type: "reply",
							id: msg.id,
							result: { terminal: makeTerminal(msg.label ? { label: msg.label } : {}) },
						} as NodeMessage);
					}
					return true;
				}
				if (msg.type === "checkout.update") {
					if (failNext) {
						void fake.send({ type: "reply", id: msg.id, error: { code: "internal", message: "checkout failed" } } as NodeMessage);
					} else {
						void fake.send({
							type: "reply",
							id: msg.id,
							result: { checkout: { ...repo, name: msg.name ?? "pika", named: true } },
						} as NodeMessage);
					}
					return true;
				}
			},
		});

		// Agent optimistic name helper: 0ms overlay + rollback + commit.
		const renameOp = client.beginOptimisticAgentName("node-1", "ag-1", "Refactored Name");
		expect(agentOf()?.name).toBe("Refactored Name");
		renameOp.rollback("HTTP 500");
		expect(agentOf()?.name).toBe("Worker One");
		const renameOk = client.beginOptimisticAgentName("node-1", "ag-1", "Final Name");
		expect(agentOf()?.name).toBe("Final Name");
		renameOk.commit();
		expect(agentOf()?.name).toBe("Final Name");

		// Agent optimistic workspace helper: 0ms overlay + rollback.
		const wsOp = client.beginOptimisticAgentWorkspace("node-1", "ag-1", "ws-42");
		expect(agentOf()?.workspaceId).toBe("ws-42");
		wsOp.rollback("move failed");
		expect(agentOf()?.workspaceId).toBeUndefined();

		// Terminal rename optimistic + rollback.
		failNext = true;
		const pTermFail = client.renameTerminal("node-1", "t1", "Build Shell");
		expect(client.getSnapshot().nodes[0]?.terminals[0]?.label).toBe("Build Shell");
		await expect(pTermFail).rejects.toThrow("rename failed");
		expect(client.getSnapshot().nodes[0]?.terminals[0]?.label).toBeUndefined();

		// Checkout rename optimistic + rollback.
		const pChkFail = client.updateCheckout("node-1", repo.id, { name: "Atlas" });
		expect(client.getSnapshot().nodes[0]?.checkouts?.[0]?.name).toBe("Atlas");
		await expect(pChkFail).rejects.toThrow("checkout failed");
		expect(client.getSnapshot().nodes[0]?.checkouts?.[0]?.name).toBe("pika");
	});

	it("tombstones deleted agent at 0ms before beforeNodeDelete runs, enforces owner-first order, and rolls back if either step fails", async () => {
		const ag1 = makeAgent({ agentId: "ag-1", sessionId: "s1", rootSessionId: "s1" });
		const ag2 = makeAgent({ agentId: "ag-2", sessionId: "s2", rootSessionId: "s2" });
		const ag3 = makeAgent({ agentId: "ag-3", sessionId: "s3", rootSessionId: "s3" });
		const order: string[] = [];
		let replyNodeDelete: ((ok: boolean) => void) | undefined;

		const { node, client } = await createConnectedHarness({
			agents: [ag1, ag2, ag3],
			onMessage: (msg, fake) => {
				if (msg.type === "agent.delete") {
					order.push("node.delete");
					replyNodeDelete = (ok: boolean) => {
						if (ok) {
							void fake.send({
								type: "reply",
								id: msg.id,
								result: { deleted: true, removedAgentIds: ["ag-2"], removedFiles: 1 },
							} as NodeMessage);
						} else {
							void fake.send({
								type: "reply",
								id: msg.id,
								error: { code: "internal", message: "node delete failed" },
							} as NodeMessage);
						}
					};
					return true;
				}
			},
		});

		const ids = () => client.getSnapshot().nodes[0]?.agents?.map((a) => a.agentId);
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		// 1. beforeNodeDelete fails -> row hides at 0ms while HTTP delete is in flight, stays hidden across concurrent agent.status,
		//    NEVER invokes agent.delete, and restores at exact middle index when beforeNodeDelete rejects.
		let rejectServerDelete!: (err: Error) => void;
		const pServerFail = client.deleteAgent("node-1", "s2", {
			beforeNodeDelete: () =>
				new Promise<void>((_resolve, reject) => {
					order.push("server.delete");
					rejectServerDelete = reject;
				}),
		});
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		await settle();
		expect(order).toEqual(["server.delete"]);
		// Concurrent agent.status for ag-2 while server delete is in flight must not un-hide it.
		await node.send({ type: "agent.status", agent: makeAgent({ agentId: "ag-2", sessionId: "s2", rootSessionId: "s2", runState: "running" }) });
		await settle();
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		expect(order).toEqual(["server.delete"]);

		rejectServerDelete(new Error("server HTTP 500"));
		await expect(pServerFail).rejects.toThrow("server HTTP 500");
		expect(order).toEqual(["server.delete"]);
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		// 2. beforeNodeDelete succeeds, then agent.delete fails -> restores row at exact middle index.
		order.length = 0;
		let resolveServerDelete!: () => void;
		const pNodeFail = client.deleteAgent("node-1", "s2", {
			beforeNodeDelete: () =>
				new Promise<void>((resolve) => {
					order.push("server.delete");
					resolveServerDelete = resolve;
				}),
		});
		expect(ids()).toEqual(["ag-1", "ag-3"]);
		resolveServerDelete();
		await settle();
		expect(order).toEqual(["server.delete", "node.delete"]);
		replyNodeDelete!(false);
		await expect(pNodeFail).rejects.toThrow("node delete failed");
		expect(ids()).toEqual(["ag-1", "ag-2", "ag-3"]);

		// 3. Both succeed -> owner-first order preserved, row hidden at 0ms and stays permanently removed.
		order.length = 0;
		const pOk = client.deleteAgent("node-1", "s2", {
			beforeNodeDelete: async () => {
				order.push("server.delete");
			},
		});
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
						resolve: (ok: boolean) => {
							if (ok) {
								void fake.send({
									type: "reply",
									id: msg.id,
									result: { response: { command: "set_model", data: { provider: cmd.provider, model: cmd.modelId } } },
								} as NodeMessage);
							} else {
								void fake.send({
									type: "reply",
									id: msg.id,
									error: { code: "invalid", message: `failed ${cmd.modelId}` },
								} as NodeMessage);
							}
						},
					});
					return true;
				}
			},
		});

		// Fire rapid A (seq=1) -> B (seq=2) -> C (seq=3) before any resolve.
		const pA = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "openai", modelId: "model-A" });
		const pB = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "google", modelId: "model-B" });
		const pC = client.commandAgent("node-1", "ag-1", { type: "set_model", provider: "magpie", modelId: "model-C" });
		expect(agentOf()?.model).toBe("model-C");
		await settle();
		expect(pendingReplies.map((r) => r.modelId)).toEqual(["model-A", "model-B", "model-C"]);

		// B (seq=2) confirms first while C (seq=3) is still pending.
		pendingReplies[1]!.resolve(true);
		await pB;
		expect(agentOf()?.model).toBe("model-C");

		// Delayed A (seq=1) resolves next while C (seq=3) is still pending -> MUST NOT overwrite confirmed B in rawAgents!
		pendingReplies[0]!.resolve(true);
		await pA;
		expect(agentOf()?.model).toBe("model-C");

		// C (seq=3) fails -> rollback MUST restore newer confirmed B ("model-B"), NEVER stale A ("model-A")!
		pendingReplies[2]!.resolve(false);
		await expect(pC).rejects.toThrow("failed model-C");
		expect(agentOf()).toMatchObject({ provider: "google", model: "model-B" });

		// Same monotonic confirmed-seq guard for beginOptimisticAgentName & beginOptimisticAgentWorkspace.
		const nameA = client.beginOptimisticAgentName("node-1", "ag-1", "Name A");
		const nameB = client.beginOptimisticAgentName("node-1", "ag-1", "Name B");
		const nameC = client.beginOptimisticAgentName("node-1", "ag-1", "Name C");
		expect(agentOf()?.name).toBe("Name C");
		nameB.commit();
		nameA.commit();
		nameC.rollback("rename C failed");
		expect(agentOf()?.name).toBe("Name B");

		const wsA = client.beginOptimisticAgentWorkspace("node-1", "ag-1", "ws-A");
		const wsB = client.beginOptimisticAgentWorkspace("node-1", "ag-1", "ws-B");
		const wsC = client.beginOptimisticAgentWorkspace("node-1", "ag-1", "ws-C");
		expect(agentOf()?.workspaceId).toBe("ws-C");
		wsB.commit();
		wsA.commit();
		wsC.rollback("move C failed");
		expect(agentOf()?.workspaceId).toBe("ws-B");
	});
});
