import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	AgentAttachEntry,
	AgentCommand,
	NodeMessage,
	OrchestrationStateSnapshot,
	StopTaskTarget,
} from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { FloatingHighlightsCard } from "../src/nodes/workspace/FloatingHighlightsCard";
import { ModeStatusPill } from "../src/nodes/workspace/ModeStatusPill";
import { OrchestrationInspector } from "../src/nodes/workspace/OrchestrationInspector";
import { parseOrchestrationView } from "../src/nodes/workspace/orchestration";
import { nodeCrypto, settle } from "./support/fakeNode";
import { firstRender } from "./support/render";
import {
	connectFakeClient,
	DEFAULT_HOME,
	jsonResponse,
	makeAgent as baseAgent,
	makeAgentEntry,
	makeThread as baseThread,
} from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

let activeCleanup: (() => Promise<void>) | undefined;

beforeEach(() => {
	localStorage.clear();
});

afterEach(async () => {
	await activeCleanup?.();
	activeCleanup = undefined;
	cleanup();
	localStorage.clear();
	vi.restoreAllMocks();
});

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const noop = () => {};
const asyncNoop = async () => {};

function sampleSnapshot(overrides: Partial<OrchestrationStateSnapshot> = {}): OrchestrationStateSnapshot {
	return {
		version: 1,
		sessionId: "sess-orch-1",
		updatedAt: 1_765_200_000_000,
		swarmActive: true,
		board: {
			version: 1,
			sessionId: "sess-orch-1",
			updatedAt: 1_765_200_000_000,
			cards: [
				{ id: "c-done", title: "Wire protocol schema", status: "done", agent: "contract", workerId: "w-done", updatedAt: 100 },
				{ id: "c-todo", title: "Add Playwright checks", status: "todo", updatedAt: 200 },
				{ id: "c-doing", title: "Refactor top strip", status: "doing", agent: "shell-ui", workerId: "w-doing", updatedAt: 300 },
				{
					id: "c-blocked",
					title: "Rebase auth middleware",
					status: "blocked",
					agent: "auth-fix",
					workerId: "w-conflict",
					note: "Merge conflict in src/auth/jwt.ts",
					updatedAt: 400,
				},
			],
		},
		workers: [
			{
				id: "w-conflict",
				kind: "swarm",
				role: "auth-fix",
				description: "Rebase auth middleware",
				status: "running",
				cardId: "c-blocked",
				model: "anthropic/claude-sonnet-4-5",
				activeTool: "bash: git diff --check",
				output: "Waiting for conflict resolution on jwt.ts",
				worktree: {
					path: "/repo/.pika/worktrees/auth-fix",
					branch: "pika/auth-fix",
					status: "conflict",
					diffStat: "2 files changed, 34 insertions(+), 12 deletions(-)",
					conflictFiles: ["src/auth/jwt.ts", "src/auth/middleware.ts"],
				},
			},
			{
				id: "w-doing",
				kind: "swarm",
				role: "shell-ui",
				description: "Refactor top strip",
				status: "running",
				cardId: "c-doing",
				model: "anthropic/claude-sonnet-4-5",
				activeTool: "edit: Chrome.tsx",
				output: "Updating WorkspaceTopStrip alert badge",
				worktree: {
					path: "/repo/.pika/worktrees/shell-ui",
					branch: "pika/shell-ui",
					status: "active",
					diffStat: "3 files changed, 48 insertions(+)",
				},
			},
			{
				id: "w-done",
				kind: "swarm",
				role: "contract",
				description: "Wire protocol schema",
				status: "done",
				cardId: "c-done",
				output: "Merged cleanly.",
				worktree: {
					path: "/repo/.pika/worktrees/contract",
					branch: "pika/contract",
					status: "merged",
				},
			},
			{
				id: "w-herder-step",
				kind: "herder",
				role: "step-worker",
				description: "Run migrations",
				status: "running",
				runId: "run-9",
				stepId: "s-2",
				output: "Applying 004_orch.sql",
			},
			{
				id: "w-council-adv",
				kind: "council",
				role: "security",
				description: "Security Advisor",
				status: "running",
				councilId: "cn-1",
				model: "openai/o3",
			},
			{
				id: "w-root",
				kind: "agent",
				role: "explorer",
				description: "Audit token usage",
				status: "running",
				model: "anthropic/claude-haiku-3-5",
				activeTool: "grep: --shadow-",
				output: "Scanning styles.css",
			},
			{
				id: "w-child",
				kind: "agent",
				role: "verifier",
				description: "Verify CSS tokens",
				status: "running",
				parentId: "w-root",
				output: "Checking integer font sizes",
			},
			{
				id: "w-grandchild",
				kind: "agent",
				role: "linter",
				description: "Check dark contrast",
				status: "queued",
				parentId: "w-child",
			},
		],
		herderRuns: [
			{
				runId: "run-9",
				title: "Schema rollout",
				status: "launching",
				running: true,
				launchActive: true,
				completedSteps: 1,
				totalSteps: 2,
				steps: [
					{ stepId: "s-1", label: "Prepare SQL", status: "done", running: false, role: "planner", worktreeBranch: "herder/s1" },
					{
						stepId: "s-2",
						label: "Run migrations",
						status: "running",
						running: true,
						role: "worker",
						workerId: "w-herder-step",
						worktreeBranch: "herder/s2",
					},
				],
			},
		],
		councils: [
			{
				councilId: "cn-1",
				title: "Auth Architecture",
				status: "running",
				running: true,
				phase: "deliberation",
				advisors: [
					{
						advisorId: "adv-1",
						label: "Security Advisor",
						role: "security",
						model: "openai/o3",
						status: "running",
						running: true,
						workerId: "w-council-adv",
					},
				],
			},
		],
		...overrides,
	};
}

describe("Orchestration normalizer (parseOrchestrationView)", () => {
	it("links Swarm cards to workers, sorts by priority, nests standalone workers excluding attached ones, and computes alert/activity flags", () => {
		const view = parseOrchestrationView(sampleSnapshot());
		expect(view.swarmActive).toBe(true);
		expect(view.cards.map((c) => c.id)).toEqual(["c-blocked", "c-doing", "c-todo", "c-done"]);
		expect(view.cards[0]?.worker?.id).toBe("w-conflict");
		expect(view.cards[0]?.worker?.worktree?.status).toBe("conflict");
		expect(view.cards[1]?.worker?.activeTool).toBe("edit: Chrome.tsx");

		// Standalone workers exclude w-conflict/w-doing/w-done (Swarm cards), w-herder-step (Herder), and w-council-adv (Council)
		expect(view.standaloneWorkers.map((w) => [w.id, w.depth])).toEqual([
			["w-root", 0],
			["w-child", 1],
			["w-grandchild", 2],
		]);

		expect(view.herderRuns[0]?.steps[1]?.worktreeBranch).toBe("herder/s2");
		expect(view.herderRuns[0]?.steps[1]?.worker?.id).toBe("w-herder-step");
		expect(view.councils[0]?.advisors[0]?.worker?.id).toBe("w-council-adv");

		expect(view.summary.blockedCards).toBe(1);
		expect(view.summary.doingCards).toBe(1);
		expect(view.summary.todoCards).toBe(1);
		expect(view.summary.doneCards).toBe(1);
		expect(view.summary.settledCards).toBe(1);
		expect(view.summary.conflictWorkers).toBe(1);
		expect(view.summary.hasAlert).toBe(true);
		expect(view.summary.hasActivity).toBe(true);
	});

	it("raises hasAlert on worktree conflict even when no Swarm card is blocked", () => {
		const snap = sampleSnapshot({
			board: { version: 1, sessionId: "sess-orch-1", updatedAt: 1, cards: [] },
			workers: [
				{
					id: "w-solo",
					kind: "agent",
					role: "merger",
					description: "Merge branch",
					status: "running",
					worktree: { path: "/tmp/wt", branch: "fix/a", status: "conflict", conflictFiles: ["a.ts"] },
				},
			],
			herderRuns: [],
			councils: [],
		});
		const view = parseOrchestrationView(snap);
		expect(view.summary.blockedCards).toBe(0);
		expect(view.summary.conflictWorkers).toBe(1);
		expect(view.summary.hasAlert).toBe(true);
		expect(view.summary.hasActivity).toBe(true);
	});
});

describe("NodesClient + AgentStreamStore orchestration_state & hibernated replay", () => {
	it("applies live orchestration_state events to both AgentStreamStore and AgentThreadState", async () => {
		const agent = baseAgent({ agentId: "ag-live", sessionId: "sess-orch-1", rootSessionId: "sess-orch-1", runState: "running" });
		const { fake, client } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["agent"],
			agents: [agent],
			checkouts: [],
			attachEntries: [makeAgentEntry("u-1", "user", "Coordinate refactor")],
		});

		client.attachAgent("n1", "ag-live");
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-live")?.attached).toBe(true));

		const snap = sampleSnapshot();
		await act(async () => {
			await fake.send({
				type: "agent.event",
				agentId: "ag-live",
				generation: agent.generation,
				seq: 1,
				event: { type: "orchestration_state", agentId: "ag-live", snapshot: snap },
			} as NodeMessage);
			await settle(10);
		});

		const streamSnap = client.getAgentStreamSnapshot("n1", "ag-live");
		const thread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-live");
		expect(streamSnap.orchestrationState?.swarmActive).toBe(true);
		expect(streamSnap.orchestrationState?.workers).toHaveLength(snap.workers.length);
		expect(thread?.orchestrationState?.board?.cards).toHaveLength(4);
		expect(thread?.swarmBoard?.cards).toHaveLength(4);

		client.dispose();
		await act(() => settle(10));
	});

	it("hydrates baseline orchestrationState on hibernated attach from persisted swarm + swarm-board entries and preserves live workers on entry_appended", async () => {
		const agent = baseAgent({ agentId: "ag-hib", sessionId: "sess-hib", rootSessionId: "sess-hib", runState: "hibernated" });
		const persistedEntries: AgentAttachEntry[] = [
			makeAgentEntry("u-1", "user", "Start swarm"),
			{
				id: "sw-base",
				parentId: "u-1",
				timestamp: "2026-12-08T01:00:00Z",
				type: "custom",
				customType: "swarm",
				data: { base: true },
			},
			{
				id: "sw-off",
				parentId: "sw-base",
				timestamp: "2026-12-08T01:01:00Z",
				type: "custom",
				customType: "swarm",
				data: { active: false },
			},
			{
				id: "sw-on",
				parentId: "sw-off",
				timestamp: "2026-12-08T01:02:00Z",
				type: "custom",
				customType: "swarm",
				data: { active: true },
			},
			{
				id: "sb-1",
				parentId: "sw-on",
				timestamp: "2026-12-08T01:03:00Z",
				type: "custom",
				customType: "swarm-board",
				data: {
					version: 1,
					sessionId: "sess-hib",
					updatedAt: 1_765_100_000_000,
					cards: [{ id: "c-hib", title: "Persisted task", status: "blocked", note: "Needs review", updatedAt: 100 }],
				},
			},
		];

		const { fake, client } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["agent"],
			agents: [agent],
			checkouts: [],
			attachEntries: persistedEntries,
		});

		client.attachAgent("n1", "ag-hib");
		await waitFor(() => {
			const thread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-hib");
			expect(thread?.orchestrationState?.swarmActive).toBe(true);
			expect(thread?.orchestrationState?.board?.cards[0]?.id).toBe("c-hib");
		});
		expect(client.getAgentStreamSnapshot("n1", "ag-hib").orchestrationState?.swarmActive).toBe(true);

		// Live orchestration_state followed by entry_appended swarm toggle must NOT clobber live workers.
		await act(async () => {
			await fake.send({
				type: "agent.event",
				agentId: "ag-hib",
				generation: agent.generation,
				seq: 1,
				event: {
					type: "orchestration_state",
					agentId: "ag-hib",
					snapshot: {
						version: 1,
						sessionId: "sess-hib",
						updatedAt: 1_765_100_001_000,
						swarmActive: true,
						board: {
							version: 1,
							sessionId: "sess-hib",
							updatedAt: 1_765_100_001_000,
							cards: [{ id: "c-hib", title: "Persisted task", status: "blocked", updatedAt: 100 }],
						},
						workers: [{ id: "w-live", kind: "agent", role: "worker", description: "Keep alive", status: "running" }],
						herderRuns: [],
						councils: [],
					},
				},
			} as NodeMessage);
			await fake.send({
				type: "agent.event",
				agentId: "ag-hib",
				generation: agent.generation,
				seq: 2,
				event: {
					type: "entry_appended",
					agentId: "ag-hib",
					entry: {
						id: "sw-off-2",
						parentId: "sb-1",
						timestamp: "2026-12-08T01:04:00Z",
						type: "custom",
						customType: "swarm",
						data: { active: false },
					},
				},
			} as NodeMessage);
			await settle(10);
		});

		const patched = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-hib")?.orchestrationState;
		expect(patched?.swarmActive).toBe(false);
		expect(patched?.workers.map((w) => w.id)).toEqual(["w-live"]);

		client.dispose();
		await act(() => settle(10));
	});

	it("tracks optimistic selfdrive mutations for typed orchestration set_selfdrive RPC", async () => {
		const agent = baseAgent({ agentId: "ag-sd", sessionId: "sess-sd", rootSessionId: "sess-sd", runState: "idle", sessionModes: [] });
		const sent: AgentCommand[] = [];
		let resolveReply: (() => void) | undefined;
		const { fake, client } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["agent"],
			agents: [agent],
			checkouts: [],
			attachEntries: [],
			onMessage: (msg, node) => {
				if (msg.type === "agent.command") {
					sent.push(msg.command);
					resolveReply = () => {
						void node.send({ type: "reply", id: msg.id, result: { response: { command: "orchestration" } } });
					};
					return true;
				}
			},
		});

		const pending = client.commandAgent("n1", "ag-sd", { type: "orchestration", action: "set_selfdrive", enabled: true });
		expect(client.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === "ag-sd")?.sessionModes).toContain("selfdrive");
		await settle(10);
		resolveReply?.();
		await pending;
		expect(sent).toContainEqual({ type: "orchestration", action: "set_selfdrive", enabled: true });
		await fake.send({ type: "agent.status", agent: { ...agent, sessionModes: ["selfdrive"] } });
		await settle(10);
		expect(client.getSnapshot().nodes[0]?.agents?.find((a) => a.agentId === "ag-sd")?.sessionModes).toContain("selfdrive");
		expect(client.getAgentMutationMeta("n1", "ag-sd").pendingLanes.size).toBe(0);

		client.dispose();
		await act(() => settle(10));
	});
});

describe("Unified 4-section FloatingHighlightsCard, ModeStatusPill & WorkspaceTopBar", () => {
	it("renders exactly 4 sections (Orchestration, Chatrooms, Processes, Changes) with worktree badges and Clear button", () => {
		const onClearSwarm = vi.fn();
		const onSelect = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={noop}
				orchestrationState={sampleSnapshot()}
				chatrooms={[{ room: "ws-auth", unread: 1, peerCount: 2 }]}
				processes={[{ id: "proc-1", name: "pnpm dev", status: "running" }]}
				changedFiles={[{ path: "src/app.ts", insertions: 12, deletions: 3 }]}
				onClearSwarmSettled={onClearSwarm}
				onSelectDescendant={onSelect}
			/>,
		);

		const card = q("[data-floating-highlights]", container)!;
		const headings = [...card.querySelectorAll("h3")].map((h) => h.textContent);
		expect(headings).toEqual(["Orchestration", "Chatrooms", "Processes", "Changes"]);

		const orchSection = q('[data-highlights-section="orchestration"]', card)!;
		expect(q("[data-highlights-orchestration-summary]", orchSection)?.textContent).toContain("1 blocked");
		expect(q("[data-highlights-orchestration-summary]", orchSection)?.textContent).toContain("1 conflict");
		expect(q('[data-highlights-swarm-card="c-blocked"] [data-worker-worktree-status="conflict"]', orchSection)?.textContent).toBe("conflict");
		expect(q('[data-highlights-swarm-card="c-doing"] [data-worker-worktree-status="active"]', orchSection)?.textContent).toBe("worktree");
		expect(q('[data-highlights-swarm-card="c-done"] [data-worker-worktree-status="merged"]', orchSection)?.textContent).toBe("merged");

		// Clicking blocked card emits swarm_card selection with linked live worker
		fireEvent.click(within(q('[data-highlights-swarm-card="c-blocked"]', orchSection)!).getByRole("button", { name: /Rebase auth middleware/ }));
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "swarm_card" }));

		// Clicking Clear calls onClearSwarmSettled
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-clear-swarm]", orchSection)!);
		expect(onClearSwarm).toHaveBeenCalledTimes(1);
	});

	it("renders calm Swarm active empty note when swarmActive is true and no tasks or workers exist", () => {
		const { container } = render(
			<FloatingHighlightsCard
				open
				onClose={noop}
				orchestrationState={{
					version: 1,
					sessionId: "sess-empty",
					updatedAt: 1,
					swarmActive: true,
					board: { version: 1, sessionId: "sess-empty", updatedAt: 1, cards: [] },
					workers: [],
					herderRuns: [],
					councils: [],
				}}
			/>,
		);
		expect(q("[data-highlights-swarm-empty]", container)?.textContent).toContain("Swarm mode active — no tasks or workers yet.");
	});

	it("renders Swarm chip with conflict/blocked counters (zero middle dots) and dispatches typed set_swarm/set_selfdrive toggles", async () => {
		const onToggleSwarm = vi.fn();
		const onToggleSelfdrive = vi.fn();
		const onOpenHighlights = vi.fn();
		const { container, rerender } = render(
			<ModeStatusPill
				selfdrive={false}
				sessionModes={["swarm"]}
				orchestrationState={sampleSnapshot()}
				onToggleSelfdrive={onToggleSelfdrive}
				onToggleSwarm={onToggleSwarm}
				onOpenSwarmBoard={onOpenHighlights}
			/>,
		);

		const chip = q<HTMLButtonElement>("[data-swarm-chip]", container)!;
		expect(chip.dataset.swarmBlocked).toBe("1");
		expect(chip.dataset.swarmConflict).toBe("1");
		expect(chip.textContent).toContain("1 blocked");
		expect(chip.getAttribute("data-tip")).toContain("1 conflict");
		expect(chip.textContent).not.toContain("·");

		// When zero cards are blocked, chip promotes worktree conflicts directly into its visible counter
		rerender(
			<ModeStatusPill
				selfdrive={false}
				sessionModes={["swarm"]}
				orchestrationState={sampleSnapshot({
					board: { version: 1, sessionId: "sess-orch-1", updatedAt: 1, cards: [] },
				})}
				onToggleSelfdrive={onToggleSelfdrive}
				onToggleSwarm={onToggleSwarm}
				onOpenSwarmBoard={onOpenHighlights}
			/>,
		);
		expect(q<HTMLButtonElement>("[data-swarm-chip]", container)?.textContent).toContain("1 conflict");

		fireEvent.click(q<HTMLButtonElement>("[data-swarm-chip]", container)!);
		expect(onOpenHighlights).toHaveBeenCalledTimes(1);

		fireEvent.click(q<HTMLButtonElement>("[data-mode-pill]", container)!);
		fireEvent.click(
			await waitFor(() => {
				const el = q<HTMLButtonElement>("[data-mode-option='selfdrive']");
				if (!el) throw new Error("missing selfdrive option");
				return el;
			}),
		);
		expect(onToggleSelfdrive).toHaveBeenCalledWith(true);

		fireEvent.click(q<HTMLButtonElement>("[data-mode-pill]", container)!);
		fireEvent.click(
			await waitFor(() => {
				const el = q<HTMLButtonElement>("[data-mode-option='swarm']");
				if (!el) throw new Error("missing swarm option");
				return el;
			}),
		);
		expect(onToggleSwarm).toHaveBeenCalledWith(false);
	});

	it("raises amber alert dot in WorkspaceTopBar when live orchestration_state reports a worktree conflict", async () => {
		const repo = `${DEFAULT_HOME}/repo`;
		const agent = baseAgent({
			agentId: "ag-top",
			sessionId: "sess-top",
			rootSessionId: "sess-top",
			cwd: repo,
			worktreePath: repo,
			runState: "running",
		});
		const ctx = await mountWorkspacePage({
			nodeId: "n1",
			nodeName: "mac",
			home: DEFAULT_HOME,
			repoPath: repo,
			repoLetter: "c",
			repoOptions: { source: "configured" },
			capabilities: ["agent", "checkouts", "files", "git.status", "rtc"],
			agents: [agent],
			initialPath: "/workspace/n1/agent:ag-top",
			fetchOverride: (url) => {
				if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.4.0", revision: "abc", basePath: "/", features: ["nodes", "relay"] });
				if (url.includes("/api/v1/sessions")) return jsonResponse({ items: [], total: 0 });
				if (url.includes("/api/v1/relay/sessions")) return jsonResponse({ items: [] });
				if (url.includes("/api/v1/chatrooms")) return jsonResponse({ rooms: [] });
			},
		});
		activeCleanup = async () => {
			ctx.view.unmount();
			ctx.client.dispose();
			await act(() => settle(10));
		};
		await waitFor(() => expect(q("[data-agent-thread='ag-top']")).not.toBeNull(), firstRender);

		const conflictOnlySnap = sampleSnapshot({
			sessionId: "sess-top",
			board: { version: 1, sessionId: "sess-top", updatedAt: 1, cards: [] },
			workers: [
				{
					id: "w-c",
					kind: "agent",
					role: "merger",
					description: "Merge branch",
					status: "running",
					worktree: { path: "/tmp/w", branch: "fix/wt", status: "conflict", conflictFiles: ["src/index.ts"] },
				},
			],
			herderRuns: [],
			councils: [],
		});

		await act(async () => {
			await ctx.fake.send({
				type: "agent.event",
				agentId: "ag-top",
				generation: agent.generation,
				seq: 1,
				event: { type: "orchestration_state", agentId: "ag-top", snapshot: conflictOnlySnap },
			} as NodeMessage);
			await settle(20);
		});

		await waitFor(() => {
			const dot = q("[data-highlights-activity-dot]");
			expect(dot).not.toBeNull();
			expect(dot?.getAttribute("data-highlights-alert")).toBe("true");
		});
	});
});

describe("Interactive OrchestrationInspector (Worktree, Steer, Stop & Read-only scopes)", () => {
	it("shows Swarm card note, linked worker, conflicted worktree panel, preserves Steer draft across live updates, and dispatches worker_steer & Stop", async () => {
		const view = parseOrchestrationView(sampleSnapshot());
		const blockedCard = view.cards[0]!;
		const commands: AgentCommand[] = [];
		const onSteerWorker = vi.fn(async (workerId: string, message: string) => {
			commands.push({ type: "orchestration", action: "worker_steer", workerId, message });
		});
		const onStopTask = vi.fn(async (_target: StopTaskTarget) => ({ stopped: true, scope: "worker" as const }));

		const { container, rerender } = render(
			<OrchestrationInspector
				connected
				selection={{ kind: "swarm_card", card: blockedCard, worker: blockedCard.worker }}
				onClose={noop}
				onSteerWorker={onSteerWorker}
				onStopTask={onStopTask}
			/>,
		);

		const drawer = q("[data-orchestration-inspector]", container)!;
		expect(drawer.getAttribute("data-descendant-readonly")).toBe("false");
		expect(q("[data-orchestration-card-note]", drawer)?.textContent).toContain("Merge conflict in src/auth/jwt.ts");
		expect(q("[data-orchestration-linked-worker='w-conflict']", drawer)?.textContent).toContain("auth-fix");
		expect(q("[data-orchestration-active-tool]", drawer)?.textContent).toContain("bash: git diff --check");

		const worktree = q("[data-orchestration-worktree]", drawer)!;
		expect(q("[data-worktree-status-pill='conflict']", worktree)?.textContent).toBe("conflict");
		expect(q("[data-orchestration-worktree-diffstat]", worktree)?.textContent).toContain("2 files changed");
		expect(q("[data-orchestration-conflict-files]", worktree)?.textContent).toContain("src/auth/jwt.ts");
		expect(q("[data-orchestration-conflict-files]", worktree)?.textContent).toContain("src/auth/middleware.ts");

		// Type draft steer text, then rerender with updated live output: draft MUST NOT be wiped!
		const steerInput = q<HTMLInputElement>("[data-orchestration-steer-input]", drawer)!;
		fireEvent.change(steerInput, { target: { value: "Take ours on jwt.ts and rerun tests" } });
		expect(steerInput.value).toBe("Take ours on jwt.ts and rerun tests");

		const updatedSnap = sampleSnapshot();
		updatedSnap.workers[0] = { ...updatedSnap.workers[0]!, output: "New live output line 2" };
		const updatedView = parseOrchestrationView(updatedSnap);
		const updatedCard = updatedView.cards[0]!;
		rerender(
			<OrchestrationInspector
				connected
				selection={{ kind: "swarm_card", card: updatedCard, worker: updatedCard.worker }}
				onClose={noop}
				onSteerWorker={onSteerWorker}
				onStopTask={onStopTask}
			/>,
		);
		expect(q("[data-orchestration-output]", container)?.textContent).toContain("New live output line 2");
		expect(q<HTMLInputElement>("[data-orchestration-steer-input]", container)!.value).toBe("Take ours on jwt.ts and rerun tests");

		// Submit steer
		fireEvent.click(q<HTMLButtonElement>("[data-orchestration-steer-submit]", container)!);
		await waitFor(() =>
			expect(commands).toContainEqual({
				type: "orchestration",
				action: "worker_steer",
				workerId: "w-conflict",
				message: "Take ours on jwt.ts and rerun tests",
			}),
		);
		await waitFor(() => expect(q("[data-orchestration-steer-status]", container)?.textContent).toContain("Steering sent"));
		expect(q<HTMLInputElement>("[data-orchestration-steer-input]", container)!.value).toBe("");

		// Click Stop Worker
		fireEvent.click(q<HTMLButtonElement>("[data-stop-task='worker']", container)!);
		await waitFor(() => expect(onStopTask).toHaveBeenCalledWith({ kind: "worker", workerId: "w-conflict" }));
	});

	it("preserves steer draft on error and falls back to typed worker_stop orchestration command when onStopTask is omitted", async () => {
		const view = parseOrchestrationView(sampleSnapshot());
		const soloWorker = view.standaloneWorkers[0]!;
		const orchCommands: AgentCommand[] = [];
		const onSteerWorker = vi.fn(async () => {
			throw new Error("worker_busy");
		});
		const onOrchestrationCommand = vi.fn(async (cmd) => {
			orchCommands.push(cmd);
		});

		const { container } = render(
			<OrchestrationInspector
				connected
				selection={{ kind: "worker", worker: soloWorker }}
				onClose={noop}
				onSteerWorker={onSteerWorker}
				onOrchestrationCommand={onOrchestrationCommand}
			/>,
		);

		const input = q<HTMLInputElement>("[data-orchestration-steer-input]", container)!;
		fireEvent.change(input, { target: { value: "Focus on styles.css" } });
		fireEvent.submit(q("[data-orchestration-steer-form]", container)!);
		await waitFor(() => expect(q("[data-orchestration-steer-error]", container)?.textContent).toContain("worker_busy"));
		expect(input.value).toBe("Focus on styles.css");

		fireEvent.click(q<HTMLButtonElement>("[data-stop-task='worker']", container)!);
		await waitFor(() =>
			expect(orchCommands).toContainEqual({ type: "orchestration", action: "worker_stop", workerId: "w-root" }),
		);
	});

	it("wires AgentThreadView end-to-end: opening Swarm card drawer, steering worker, and dispatching typed set_swarm / board_clear RPCs", async () => {
		const commands: AgentCommand[] = [];
		const snap = sampleSnapshot();
		const thread = baseThread({ agentId: "ag-wire", sessionId: "sess-orch-1", runState: "running", orchestrationState: snap });
		const agent = baseAgent({ agentId: "ag-wire", sessionId: "sess-orch-1", rootSessionId: "sess-orch-1", runState: "running" });

		const { container } = render(
			<AgentThreadView
				node="mac"
				nodeName="mac"
				home={DEFAULT_HOME}
				agent={agent}
				thread={thread}
				connected
				highlightsOpen
				onAttach={noop}
				onDetach={noop}
				onCommand={async (_id, cmd) => {
					commands.push(cmd);
				}}
				onRespond={asyncNoop}
				onStop={asyncNoop}
			/>,
		);

		// Clear settled Swarm cards -> typed board_clear RPC
		fireEvent.click(q<HTMLButtonElement>("[data-highlights-clear-swarm]", container)!);
		await waitFor(() => expect(commands).toContainEqual({ type: "orchestration", action: "board_clear" }));

		// Open blocked Swarm card -> interactive OrchestrationInspector -> Steer linked worker
		const cardRow = q('[data-highlights-swarm-card="c-blocked"]', container)!;
		fireEvent.click(within(cardRow).getByRole("button", { name: /Rebase auth middleware/ }));
		const steerInput = await waitFor(() => {
			const el = q<HTMLInputElement>("[data-orchestration-steer-input]", container);
			if (!el) throw new Error("Steer input not rendered");
			return el;
		});
		fireEvent.change(steerInput, { target: { value: "Keep upstream header" } });
		fireEvent.click(q<HTMLButtonElement>("[data-orchestration-steer-submit]", container)!);
		await waitFor(() =>
			expect(commands).toContainEqual({
				type: "orchestration",
				action: "worker_steer",
				workerId: "w-conflict",
				message: "Keep upstream header",
			}),
		);

		// Toggle Swarm off via composer ModeStatusPill -> typed set_swarm RPC
		fireEvent.click(q<HTMLButtonElement>("[data-mode-pill]", container)!);
		fireEvent.click(
			await waitFor(() => {
				const el = q<HTMLButtonElement>("[data-mode-option='swarm']");
				if (!el) throw new Error("Swarm option not rendered");
				return el;
			}),
		);
		await waitFor(() => expect(commands).toContainEqual({ type: "orchestration", action: "set_swarm", enabled: false }));
	});
});
