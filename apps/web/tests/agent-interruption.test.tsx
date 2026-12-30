import { act, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PikaApi } from "../src/lib/api";
import { AgentReads } from "../src/nodes/agentReads";
import { type PaneAlert, PaneAlerts, paneCounts } from "../src/nodes/alerts";
import type { NodesSnapshot } from "../src/nodes/client";
import type { AgentInfo } from "../src/nodes/contract";
import { agentRawSection, attentionText, InboxTracker, inboxBadge, layoutInbox, nextNeeding } from "../src/nodes/workspace/inbox";
import { agentMark, sectionMark } from "../src/nodes/workspace/status";
import { usePaneAlerts } from "../src/pages/workspace/useNodeWorkspaceHooks";
import { nodeCrypto, settle } from "./support/fakeNode";
import { makeAgent, makeNodeView, reply } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

const cut = (id: string, at = 100, restart?: { id: string; agents: number }, over: Partial<AgentInfo> = {}) =>
	makeAgent(id, {
		name: id,
		runState: "interrupted",
		interruptedByRestart: { at, doing: "Running bash", ...(restart ? { restart } : {}) },
		...over,
	});
const many = (count: number, id = "r1", at = 100) =>
	Array.from({ length: count }, (_, i) => cut(`a${i + 1}`, at + i, { id, agents: count }));
const view = (agents: AgentInfo[]) => makeNodeView("n1", agents, { name: "studio" });
const HIDDEN = { shown: new Set<string>() };
const says = (alerts: readonly PaneAlert[]) => alerts.map((alert) => [alert.title, alert.body]);
/** The agents become known one after the other, as pushes and pages bring them. */
const oneByOne = (alerts: PaneAlerts, agents: AgentInfo[]) =>
	agents.flatMap((_, i) => alerts.update([view(agents.slice(0, i + 1))], HIDDEN));

describe("the alert of a restart", () => {
	it("is one for each of up to three agents", () => {
		const told = oneByOne(new PaneAlerts(), many(3));
		expect(says(told)).toEqual(["a1", "a2", "a3"].map((name) => [name, "Interrupted by a restart on studio: Running bash"]));
	});

	it("is a single one from four on, also when they arrive one after the other, and not again after a reload", () => {
		for (const count of [4, 7]) {
			localStorage.clear();
			expect(says(oneByOne(new PaneAlerts(), many(count)))).toEqual([
				["studio", `${count} agents were interrupted by a restart on studio`],
			]);
			expect(oneByOne(new PaneAlerts(), many(count))).toEqual([]);
		}
	});

	it("counts each restart by itself", () => {
		const alerts = new PaneAlerts();
		oneByOne(alerts, many(4));
		expect(says(oneByOne(alerts, many(5, "r2", 200)))).toEqual([["studio", "5 agents were interrupted by a restart on studio"]]);
		// Two agents of a third restart among the others of the second.
		const mixed = [...many(5, "r2", 200).slice(2), cut("a1", 300, { id: "r3", agents: 2 }), cut("a2", 301, { id: "r3", agents: 2 })];
		expect(alerts.update([view(mixed)], HIDDEN).map((alert) => alert.title)).toEqual(["a1", "a2"]);
	});

	it("does not come again when another agent woke one meanwhile, and waits for the permission", () => {
		const alerts = new PaneAlerts();
		oneByOne(alerts, [cut("a1")]);
		expect(alerts.update([view([makeAgent("a1", { runState: "running" })])], HIDDEN)).toEqual([]);
		expect(alerts.update([view([cut("a1")])], HIDDEN)).toEqual([]);
		expect(alerts.update([view(many(4))], { ...HIDDEN, canAlert: false })).toEqual([]);
		expect(alerts.update([view(many(4))], HIDDEN)).toHaveLength(1);
	});

	it("leads to the page of the machine", () => {
		const shown: { title: string; tag?: string; onclick?: () => void }[] = [];
		class FakeNotification {
			static permission = "granted";
			tag?: string;
			onclick?: () => void;
			constructor(
				readonly title: string,
				options?: NotificationOptions,
			) {
				this.tag = options?.tag;
				shown.push(this);
			}
			close() {}
		}
		vi.stubGlobal("Notification", FakeNotification);
		const open = vi.fn();
		const snapshot = { status: "open", nodes: [view(many(4))] } as unknown as NodesSnapshot;
		const reads = new AgentReads({ origin: "", base: "/" } as PikaApi, "", false);
		renderHook(() => usePaneAlerts(snapshot, open, 0, reads, reads.getSnapshot()));
		expect(shown).toHaveLength(1);
		expect(shown[0]!.tag).toBe("pika-node:restart:n1:r1");
		shown[0]!.onclick!();
		expect(open).toHaveBeenCalledWith("/workspace/n1?machine=1");
	});
});

describe("the place of an interrupted agent", () => {
	it("is Needs you with a red sign, and only after a restart", () => {
		expect(agentRawSection(cut("a"))).toBe("needs");
		expect(agentMark(cut("a"))).toBe("error");
		expect(sectionMark("needs", cut("a"), false)).toBe("error");
		expect(agentRawSection(makeAgent("a", { runState: "interrupted" }))).toBe("failed");
		// Another agent woke it, and it asks for something.
		const asks = cut("a", 1, undefined, { runState: "waiting_approval" });
		expect([agentRawSection(asks), agentMark(asks)]).toEqual(["needs", "waiting"]);
		expect(agentRawSection(cut("a", 1, undefined, { runState: "running" }))).toBe("working");
	});

	it("keeps an agent that waited for an approval in Needs you, since the restart, and counts it everywhere", () => {
		const request = { id: "r", method: "confirm" as const, title: "Run it?", message: "", createdAt: 40 };
		const tracker = new InboxTracker();
		const before = { key: "a", agent: makeAgent("a", { runState: "waiting_approval", pendingRequests: [request] }) };
		expect(tracker.observe([before], 60).placements.get("a")).toMatchObject({ section: "needs", since: 40 });
		const other = { key: "b", agent: makeAgent("b", { runState: "waiting_approval", pendingRequests: [{ ...request, createdAt: 90 }] }) };
		const after = { key: "a", agent: cut("a", 70) };
		const { placements } = tracker.observe([after, other], 1_000);
		expect(placements.get("a")).toMatchObject({ section: "needs", since: 70, stale: false });
		expect(attentionText(after.agent, placements.get("a")!, 1_000)).toBe("Interrupted by a restart · Running bash");
		const layout = layoutInbox([other, after], placements);
		expect(layout.needs).toEqual(["a", "b"]);
		expect(nextNeeding(layout, "b")).toBe("a");
		expect(inboxBadge(layout)).toEqual({ kind: "attention", count: 2 });
		expect(paneCounts([view([after.agent, other.agent, makeAgent("c", { runState: "interrupted" })])])).toEqual({ waiting: 2 });
	});
});

describe("Dismiss", () => {
	const mount = async (capabilities: string[], initialPath = "/workspace/n1/agent:a1") => {
		const agent = cut("a1", Date.now() - 1_000);
		return mountWorkspacePage({
			agents: [agent],
			capabilities,
			initialPath,
			onMessage: (msg, node) => {
				if ((msg.type as string) !== "agent.dismiss_interruption") return;
				const { interruptedByRestart: _gone, ...rest } = agent;
				reply(node, (msg as { id: string }).id, { agent: { ...rest, runState: "hibernated" } });
				return true;
			},
		});
	};
	const find = async (selector: string) => {
		await waitFor(() => expect(document.querySelector(selector)).not.toBeNull(), { timeout: 5_000 });
		return document.querySelector<HTMLElement>(selector)!;
	};
	const end = async ({ view: page, client }: Awaited<ReturnType<typeof mount>>) => {
		page.unmount();
		client.dispose();
		await act(() => settle(10));
	};

	it("ends the notice and sends no prompt", async () => {
		const page = await mount(["agent", "dismiss-interruption"]);
		fireEvent.click(await find("[data-agent-dismiss]"));
		await waitFor(() => expect(document.querySelector("[data-agent-interrupted]")).toBeNull());
		const sent = page.rpcCalls.map((call) => call.type as string);
		expect(sent.filter((type) => type === "agent.dismiss_interruption")).toHaveLength(1);
		expect(sent).not.toContain("agent.command");
		await end(page);
	});

	it("is not offered with an older node", async () => {
		const page = await mount(["agent"]);
		await find("[data-agent-continue]");
		expect(document.querySelector("[data-agent-dismiss]")).toBeNull();
		await end(page);
	});

	it("has the page of the machine behind the address that the alert opens", async () => {
		const page = await mount(["agent"], "/workspace/n1?machine=1");
		await find("[data-machine-agent-row='a1']");
		expect(document.querySelector("[data-testid='loc']")!.textContent).not.toContain("machine");
		await end(page);
	});
});
