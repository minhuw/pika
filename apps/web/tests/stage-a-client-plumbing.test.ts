/**
 * Stage A web client plumbing: preserving failedTurn.kind / subagents / face / telemetry live fields,
 * structural comparison that ignores usage ticks but propagates recent/compactions/models/subagents,
 * and zero-RPC getAgentTelemetry/subscribeAgentTelemetry for attached and unattached agents.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agentStructuralEqual, cleanAgent } from "../src/nodes/client/normalize";
import { connectFakeClient, makeAgent, reply } from "./support/workspace";
import { nodeCrypto, settle } from "./support/fakeNode";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

const now = 1_700_000_000_000;

const telemetry = {
	usage: { input: 10, output: 5, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
	tokensPerSec: 12,
	recent: [{ kind: "edit", what: "AgentRail.tsx", at: now, live: true }],
	compactions: 1,
	models: ["claude-opus-5", "gpt-6"],
};

describe("cleanAgent preserves Stage A fields", () => {
	it("keeps failedTurn.kind, subagents, face, and telemetry recent/compactions/models", () => {
		const raw = makeAgent({
			agentId: "ag-1",
			failedTurn: { turn: 2, reason: "Why.", kind: "quota" },
			subagents: 3,
			face: 17,
			telemetry: {
				...telemetry,
				recent: [{ kind: "read", what: "inbox.ts", at: now, live: true, n: 2, bad: true }],
			},
		});
		const cleaned = cleanAgent(raw);
		expect(cleaned.failedTurn).toEqual({ turn: 2, reason: "Why.", kind: "quota" });
		expect(cleaned.subagents).toBe(3);
		expect(cleaned.face).toBe(17);
		expect(cleaned.telemetry?.recent).toEqual([{ kind: "read", what: "inbox.ts", at: now, live: true, n: 2, bad: true }]);
		expect(cleaned.telemetry?.compactions).toBe(1);
		expect(cleaned.telemetry?.models).toEqual(["claude-opus-5", "gpt-6"]);
	});

	it("drops invalid face/subagents values and keeps failedTurn.kind open text within bounds", () => {
		const cleaned = cleanAgent(
			makeAgent({
				face: 25,
				subagents: -1,
				failedTurn: { turn: 1, kind: "custom-kind" },
				telemetry: { compactions: -1, models: ["ok", ""], recent: [{ kind: "edit", at: -1 }] },
			}),
		);
		expect(cleaned.face).toBeUndefined();
		expect(cleaned.subagents).toBeUndefined();
		expect(cleaned.failedTurn).toEqual({ turn: 1, kind: "custom-kind" });
		expect(cleaned.telemetry?.compactions).toBeUndefined();
		expect(cleaned.telemetry?.models).toEqual(["ok"]);
		expect(cleaned.telemetry?.recent).toBeUndefined();
	});
});

describe("agentStructuralEqual live comparison", () => {
	it("ignores usage/context ticks but detects recent, compactions, models, subagents and face changes", () => {
		const base = cleanAgent(makeAgent({ agentId: "ag-1", telemetry, subagents: 1, face: 2 }));
		const usageTick = cleanAgent(
			makeAgent({
				agentId: "ag-1",
				subagents: 1,
				face: 2,
				telemetry: {
					...telemetry,
					tokensPerSec: 99,
					sparkline: [1, 2, 3],
					usage: { input: 99, output: 5, thinking: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 104 },
					contextBreakdown: {
						window: 200_000,
						systemPrompt: 1,
						toolDefinitions: 1,
						userMessages: 1,
						assistantText: 1,
						toolCalls: 1,
						toolResults: 1,
						thinking: 1,
					},
				},
				contextUsage: { tokens: 100, contextWindow: 200_000, percent: 1 },
				updatedAt: now + 10,
			}),
		);
		expect(agentStructuralEqual(base, usageTick)).toBe(true);

		const liveStep = cleanAgent(
			makeAgent({
				agentId: "ag-1",
				subagents: 1,
				face: 2,
				telemetry: { ...telemetry, recent: [{ kind: "edit", what: "AgentRail.tsx", at: now, live: true, n: 2 }] },
			}),
		);
		expect(agentStructuralEqual(base, liveStep)).toBe(false);
		const finished = cleanAgent(
			makeAgent({ agentId: "ag-1", subagents: 1, face: 2, telemetry: { ...telemetry, recent: [{ kind: "edit", what: "AgentRail.tsx", at: now }] } }),
		);
		expect(agentStructuralEqual(base, finished)).toBe(false);
		expect(agentStructuralEqual(base, cleanAgent(makeAgent({ agentId: "ag-1", subagents: 1, face: 2, telemetry: { ...telemetry, compactions: 2 } })))).toBe(false);
		expect(agentStructuralEqual(base, cleanAgent(makeAgent({ agentId: "ag-1", subagents: 1, face: 2, telemetry: { ...telemetry, models: ["gpt-6"] } })))).toBe(false);
		expect(agentStructuralEqual(base, cleanAgent(makeAgent({ agentId: "ag-1", subagents: 2, face: 2, telemetry })))).toBe(false);
		expect(agentStructuralEqual(base, cleanAgent(makeAgent({ agentId: "ag-1", subagents: 1, face: 3, telemetry })))).toBe(false);
	});
});

describe("NodesClient getAgentTelemetry and subscribeAgentTelemetry", () => {
	it("reads and subscribes locally for unattached agents without RPCs, and propagates live changes without root redraws on usage ticks", async () => {
		const ag1 = makeAgent({ agentId: "ag-1", telemetry: undefined });
		const ag2 = makeAgent({ agentId: "ag-2", name: "Unattached", telemetry: undefined });
		const harness = await connectFakeClient({ agents: [ag1, ag2], capabilities: ["terminal", "files", "agent"] });
		cleanups.push(() => harness.client.dispose());
		const { client, fake } = harness;

		expect(client.getAgentTelemetry("node-1", "ag-2")).toBeUndefined();
		const listener = vi.fn();
		const unsubscribe = client.subscribeAgentTelemetry("node-1", "ag-2", listener);
		cleanups.push(unsubscribe);

		const receivedBefore = fake.received.length;
		client.getAgentTelemetry("node-1", "ag-2");
		client.getAgentTelemetry("node-1", "ag-1");
		expect(fake.received.length).toBe(receivedBefore);
		expect(fake.received.slice(receivedBefore).some((m) => m.type === "agent.attach" || m.type === "agent.list")).toBe(false);
		expect(fake.received.some((m) => m.type === "agent.attach")).toBe(false);

		// First live telemetry appears: root snapshot and telemetry subscribers update once.
		await fake.send({ type: "agent.status", agent: { ...ag2, telemetry } });
		await settle();
		expect(listener).toHaveBeenCalledTimes(1);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.usage?.totalTokens).toBe(15);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.recent).toEqual(telemetry.recent);

		// Usage-only tick: getter sees latest telemetry, no root rebuild, no live telemetry notification.
		const rootBefore = client.getSnapshot();
		await fake.send({
			type: "agent.status",
			agent: { ...ag2, telemetry: { ...telemetry, tokensPerSec: 99, usage: { ...telemetry.usage, output: 9 } } },
		});
		await settle();
		expect(client.getSnapshot()).toBe(rootBefore);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.usage?.output).toBe(9);

		// Live step change: root snapshot propagates and telemetry subscribers are notified.
		const liveTelemetry = {
			...telemetry,
			recent: [{ kind: "run", what: "pnpm lint", at: now + 100, live: true }],
		};
		await fake.send({ type: "agent.status", agent: { ...ag2, telemetry: liveTelemetry } });
		await settle();
		expect(client.getSnapshot()).not.toBe(rootBefore);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.recent).toEqual(liveTelemetry.recent);

		// Compactions/models and subagents also propagate.
		const liveAgain = {
			...liveTelemetry,
			compactions: 2,
			models: ["gpt-6", "claude-opus-5"],
		};
		await fake.send({ type: "agent.status", agent: { ...ag2, telemetry: liveAgain, subagents: 2, face: 9 } });
		await settle();
		expect(listener).toHaveBeenCalledTimes(3);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.compactions).toBe(2);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.models).toEqual(["gpt-6", "claude-opus-5"]);
		const agent = client.getSnapshot().nodes[0]?.agents?.find((item) => item.agentId === "ag-2");
		expect(agent?.subagents).toBe(2);
		expect(agent?.face).toBe(9);

		// Another usage-only tick after live changes still skips root rebuild and notifications.
		const rootAfterLive = client.getSnapshot();
		await fake.send({
			type: "agent.status",
			agent: { ...ag2, subagents: 2, face: 9, telemetry: { ...liveAgain, tokensPerSec: 42, usage: { ...liveAgain.usage, output: 9 } } },
		});
		await settle();
		expect(client.getSnapshot()).toBe(rootAfterLive);
		expect(listener).toHaveBeenCalledTimes(3);
		expect(client.getAgentTelemetry("node-1", "ag-2")?.tokensPerSec).toBe(42);
	});

	it("notifies telemetry subscribers on session rotation while stream output is buffered", async () => {
		const ag1 = makeAgent({ agentId: "ag-1", sessionId: "sess-old" });
		let currentSessionId = "sess-old";
		const harness = await connectFakeClient({
			agents: [ag1],
			capabilities: ["terminal", "files", "agent"],
			onMessage: (msg, node) => {
				if (msg.type === "agent.attach") {
					reply(node, msg.id, {
						sessionId: currentSessionId,
						generation: 1,
						leafId: null,
						entries: [],
						hasMoreBefore: false,
						resync: false,
						runState: "idle",
						pendingRequests: [],
					});
					return true;
				}
				return false;
			},
		});
		cleanups.push(() => harness.client.dispose());
		const { client, fake } = harness;
		await client.attachAgent("node-1", "ag-1");
		await settle();
		const listener = vi.fn();
		const unsubscribe = client.subscribeAgentTelemetry("node-1", "ag-1", listener);
		cleanups.push(unsubscribe);

		await fake.send({
			type: "agent.event",
			agentId: "ag-1",
			generation: 1,
			seq: 1,
			event: { type: "message_update", agentId: "ag-1", messageId: "m1", contentIndex: 0, kind: "text_delta", delta: "hello" },
		});
		await settle();
		const rotated = {
			...ag1,
			sessionId: "sess-new",
			leafId: null,
			telemetry: { recent: [{ kind: "edit", what: "a.ts", at: now, live: true }], models: ["m1"] },
		};
		currentSessionId = "sess-new";
		await fake.send({ type: "agent.status", agent: rotated });
		await settle();
		expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-1")?.sessionId).toBe("sess-new");
		expect(listener).toHaveBeenCalledTimes(1);
		expect(client.getAgentTelemetry("node-1", "ag-1")?.recent?.[0]).toMatchObject({ kind: "edit", what: "a.ts", live: true });
	});
});
