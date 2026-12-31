import { readFileSync } from "node:fs";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AppToastProvider } from "../src/components/ui";
import { ApiContext, PikaApi } from "../src/lib/api";
import type { AgentAttachEntry, AgentProcessControlResult, OrchestrationStateSnapshot } from "../src/nodes/contract";
import {
	FloatingHighlightsCard,
	type FloatingHighlightsCardProps,
	type FloatingHighlightsProcessControlClient,
} from "../src/nodes/workspace/FloatingHighlightsCard";
import { canOpenProcessUrlExternally, safeProcessUrl } from "../src/nodes/workspace/InspectorDrilldown";
import { installMatchMedia } from "./support/media";
import { connectFakeClient, makeAgent, makeNodeView, makeTerminal, reply } from "./support/workspace";
import { nodeCrypto } from "./support/fakeNode";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
});

const noop = () => {};
const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const now = () => Date.now();

function snapshot(overrides: Partial<OrchestrationStateSnapshot> = {}): OrchestrationStateSnapshot {
	return {
		version: 1,
		sessionId: "sess-insp",
		updatedAt: now(),
		swarmActive: true,
		board: { version: 1, sessionId: "sess-insp", updatedAt: now(), cards: [] },
		workers: [],
		herderRuns: [],
		councils: [],
		...overrides,
	};
}

function processClient(
	overrides: {
		capability?: boolean;
		control?: (params: { agentId: string; processId: string; action: "stop" | "restart" | "logs"; tailBytes?: number }) => Promise<AgentProcessControlResult> | AgentProcessControlResult;
	} = {},
) {
	const calls: Array<{ agentId: string; processId: string; action: "stop" | "restart" | "logs"; tailBytes?: number }> = [];
	const client: FloatingHighlightsProcessControlClient = {
		hasCapability: (_node, capability) => capability === "process-control" && (overrides.capability ?? true),
		controlAgentProcess: async (_node, params) => {
			calls.push(params);
			if (overrides.control) return await overrides.control(params);
			if (params.action === "logs") {
				return {
					ok: true,
					logs: "ready on http://localhost:5173\nwatching files",
					truncated: false,
					nextCursor: 0,
				};
			}
			return {
				ok: true,
				process: {
					id: params.processId,
					name: params.processId === "proc-web" ? "web" : "typecheck",
					command: "pnpm dev",
					cwd: "/home/dev/repo",
					owner: "sess-insp",
					status: params.action === "stop" ? "stopped" : "running",
					kind: "service",
					urls: ["http://localhost:5173"],
					startedAt: now() - 60_000,
					restarts: 1,
					pid: 50123,
				},
			};
		},
	};
	return { client, calls };
}

const liveProcesses = () => [
	{
		id: "proc-web",
		name: "web",
		command: "pnpm --filter @pika/web dev",
		cwd: "/home/dev/repo",
		owner: "sess-insp",
		status: "ready",
		kind: "service",
		urls: ["http://localhost:5173"],
		startedAt: now() - 8 * 60_000,
		pid: 50123,
		restarts: 0,
	},
	{
		id: "proc-typecheck",
		name: "typecheck",
		command: "pnpm exec tsc --noEmit",
		cwd: "/home/dev/repo",
		owner: "sess-insp",
		status: "running",
		kind: "task",
		urls: [],
		startedAt: now() - 42_000,
		pid: 50201,
		restarts: 0,
	},
];

function cardProps(extra: Partial<FloatingHighlightsCardProps> = {}): FloatingHighlightsCardProps {
	return {
		open: true,
		onClose: noop,
		nodeId: "mac",
		nodeName: "MacBook",
		agentId: "ag-insp",
		agentSessionId: "sess-insp",
		connected: true,
		...extra,
	};
}

describe("Inspector live resources: Subagents in AgentFace style", () => {
	it("renders live Subagents via AgentFace with model logos and live GPU rings, caps rows, and dedupes linked cards and workers", () => {
		const workers = [
			{ id: "w-verifier", kind: "agent", role: "verifier", description: "Verify inspector layout", status: "running", model: "claude-sonnet-5-5", activeTool: "edit", updatedAt: now() - 30_000 },
			{ id: "w-parser", kind: "agent", role: "parser", description: "Audit face rings", status: "blocked", model: "gpt-6.2-astra", updatedAt: now() - 60_000 },
			{ id: "w-failed", kind: "agent", role: "runner", description: "Run contrast check", status: "failed", model: "claude-opus-5-5", updatedAt: now() - 90_000 },
			{ id: "w-queued", kind: "agent", role: "queued", description: "Queued capture", status: "queued", model: "gemini-4-neon", updatedAt: now() - 10_000 },
			{ id: "w-extra", kind: "agent", role: "extra", description: "Extra live row", status: "running", model: "claude-sonnet-5-5", updatedAt: now() - 20_000 },
			{ id: "w-done", kind: "agent", role: "done", description: "Finished docs", status: "done", model: "claude-sonnet-5-5", finishedAt: now() - 120_000 },
		] as const;
		const onSelect = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({
						board: {
							version: 1,
							sessionId: "sess-insp",
							updatedAt: now(),
							cards: [
								{ id: "c-verifier", title: "Verify inspector layout", status: "doing", workerId: "w-verifier", updatedAt: now() - 30_000 },
								{ id: "c-parser", title: "Audit face rings", status: "blocked", workerId: "w-parser", updatedAt: now() - 60_000 },
							],
						},
						workers: [...workers],
					}),
					onSelectDescendant: onSelect,
				})}
			/>,
		);
		const card = q("[data-floating-highlights]", container)!;
		const section = q('[data-highlights-section="subagents"]', card)!;
		expect(section).not.toBeNull();
		expect(q("h3", section)?.textContent).toBe("Subagents");
		// Heading count is strictly live rows (5 live, 1 done); done rows toggle from the heading.
		expect(q('[data-highlights-toggle="subagents"] .tnum', section)?.textContent).toBe("5");
		const doneToggle = q<HTMLButtonElement>("[data-highlights-subagents-done]", section)!;
		expect(doneToggle.textContent).toContain("1 done");
		// Problems first: blocked then failed, then active; cap at 4 live rows.
		const rows = [...section.querySelectorAll<HTMLElement>("[data-inspector-subagent-row]")];
		expect(rows).toHaveLength(4);
		expect(rows.map((row) => row.getAttribute("data-inspector-subagent-row"))).toEqual([
			"worker:w-parser",
			"worker:w-failed",
			"worker:w-verifier",
			"worker:w-queued",
		]);
		// Linked cards + workers are deduplicated by workerId: each worker appears exactly once.
		expect(section.querySelectorAll("[data-highlights-subagent='w-verifier']")).toHaveLength(1);
		expect(section.querySelectorAll("[data-highlights-worker='w-verifier']")).toHaveLength(1);
		expect(section.querySelectorAll("[data-inspector-subagent-row='worker:w-verifier']")).toHaveLength(1);
		// Every row uses AgentFace with official model logo art and a live ring.
		for (const row of rows) {
			const face = q("[data-agent-face]", row)!;
			expect(face).not.toBeNull();
			expect(q(".agent-face-art[data-avatar-pack='model']", face)).not.toBeNull();
			expect(face.getAttribute("data-size")).toBe("24");
		}
		expect(q("[data-agent-face]", rows[0]!)?.getAttribute("data-ring")).toBe("stalled");
		expect(q("[data-agent-face]", rows[1]!)?.getAttribute("data-ring")).toBe("failed");
		expect(q("[data-agent-face]", rows[2]!)?.getAttribute("data-ring")).toBe("edit");
		expect(q("[data-agent-face]", rows[3]!)?.getAttribute("data-ring")).toBe("queued");
		// Ring-only rows: no redundant "blocked" / "now" / age text at rest; state lives in the accessible label.
		expect(rows[0]?.textContent?.trim()).toBe("Audit face rings");
		expect(rows[0]?.textContent).not.toContain("blocked");
		expect(rows[2]?.textContent).not.toContain("now");
		expect(q("[data-highlights-subagent-button]", rows[0]!)?.getAttribute("aria-label")).toContain("Blocked");
		expect(q("[data-agent-face]", rows[0]!)?.getAttribute("data-ring")).not.toBe("approve");
		// Quiet fold line counts ONLY hidden live rows; done rows stay behind the heading toggle.
		const more = q<HTMLButtonElement>("[data-highlights-subagents-more]", section)!;
		expect(more.textContent).toContain("1 more");
		expect(more.textContent).not.toContain("done");
		fireEvent.click(more);
		expect(section.querySelectorAll("[data-inspector-subagent-row]")).toHaveLength(5);
		expect(q("[data-highlights-subagents-more]", section)?.textContent).toBe("Fewer");
		expect(section.querySelector('[data-highlights-subagent="w-done"]')).toBeNull();
		fireEvent.click(doneToggle);
		expect(section.querySelector('[data-highlights-subagent="w-done"]')).not.toBeNull();
		expect(section.querySelectorAll("[data-inspector-subagent-row]")).toHaveLength(6);
		// Clicking a row opens the existing descendant detail (linked Swarm card + worker, or standalone worker).
		fireEvent.click(q("[data-highlights-subagent-button='worker:w-verifier']", section)!);
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "swarm_card", worker: expect.objectContaining({ id: "w-verifier" }) }));
		fireEvent.click(q("[data-highlights-subagent-button='worker:w-failed']", section)!);
		expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "worker", worker: expect.objectContaining({ id: "w-failed" }) }));
		expect(container.textContent).not.toMatch(/[⚡🛡💬⚠⊕⊞◔]/u);
	});

	it("shows a quiet collapsed summary row when only settled workers exist, and hides Subagents when empty", () => {
		const settled = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({
						workers: [
							{ id: "w-1", kind: "agent", role: "worker", description: "Done one", status: "done", updatedAt: now() - 120_000 },
							{ id: "w-2", kind: "agent", role: "worker", description: "Done two", status: "done", updatedAt: now() - 180_000 },
						],
					}),
				})}
			/>,
		);
		const collapsed = q('[data-highlights-section="subagents"]', settled.container)!;
		expect(q("h3", collapsed)).toBeNull();
		const summary = q("[data-highlights-subagents-summary]", collapsed)!;
		expect(summary.textContent).toContain("Subagents");
		expect(summary.textContent).toContain("2 done");
		expect(summary.textContent).not.toContain("·");
		expect(collapsed.querySelectorAll("[data-inspector-subagent-row]")).toHaveLength(0);
		fireEvent.click(summary);
		expect(collapsed.querySelectorAll("[data-inspector-subagent-row]")).toHaveLength(2);
		settled.unmount();

		const empty = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({ swarmActive: true, workers: [] }),
				})}
			/>,
		);
		expect(q('[data-highlights-section="subagents"]', empty.container)).toBeNull();
		expect(empty.container.textContent).not.toContain("Swarm mode active");
	});

	it("shows the passive K2 hover card popping left on hover with title, state, branch, tool, and model", () => {
		vi.useFakeTimers();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					nodeId: "mac",
					nodeName: "MacBook Pro",
					orchestrationState: snapshot({
						workers: [
							{
								id: "w-verifier",
								kind: "agent",
								role: "verifier",
								description: "Verify floating inspector layout",
								status: "running",
								model: "claude-sonnet-5-5",
								activeTool: "edit",
								worktree: { path: "/home/dev/repo-wt", branch: "minhuw/v012-inspector", status: "active" },
								updatedAt: Date.now() - 120_000,
							},
						],
					}),
				})}
			/>,
		);
		const row = q("[data-inspector-subagent-row='worker:w-verifier']", container)!;
		expect(row).not.toBeNull();
		expect(row.textContent).not.toContain("2m");
		expect(row.textContent).not.toContain("now");
		fireEvent.pointerOver(row, { pointerType: "mouse", buttons: 0 });
		act(() => vi.advanceTimersByTime(290));
		expect(q("[data-inspector-subagent-hover-card]")).toBeNull();
		act(() => vi.advanceTimersByTime(60));
		const hover = q("[data-inspector-subagent-hover-card]", document)!;
		expect(hover).not.toBeNull();
		expect(hover.textContent).toContain("Verify floating inspector layout");
		expect(hover.textContent).toContain("Editing");
		expect(hover.textContent).toContain("2m");
		expect(hover.textContent).toContain("minhuw/v012-inspector");
		expect(hover.textContent).toContain("Claude Sonnet 5.5");
		expect(q("[data-hover-model-logo]", hover)?.querySelector("svg")).not.toBeNull();
		// Passive: takes no pointer events or focus, and positions to the left of the row.
		expect(hover.getAttribute("data-passive")).toBe("");
		expect(hover.className).toContain("pointer-events-none");
		const positioner = hover.closest("[data-slot='preview-card-positioner']");
		expect(positioner?.getAttribute("data-side")).toBe("left");
		// Hovering does zero RPCs (no nodesClient passed at all).
		fireEvent.pointerLeave(row);
		act(() => vi.advanceTimersByTime(130));
		expect(q("[data-inspector-subagent-hover-card]")).toBeNull();
	});

	it("swaps the age for a Stop action on hover/focus and disables it on bot-controlled or disconnected agents", async () => {
		const onStopTask = vi.fn(async (target: { kind: string }) => ({
			stopped: true,
			scope: target.kind === "herder_launch" ? ("herder_launch" as const) : target.kind === "herder_run" ? ("herder_run" as const) : target.kind === "council" ? ("council" as const) : ("worker" as const),
		}));
		const worker = {
			id: "w-1",
			kind: "agent" as const,
			role: "verifier",
			description: "Verify layout",
			status: "running" as const,
			model: "claude-sonnet-5-5",
			updatedAt: now() - 180_000,
		};
		const first = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({ workers: [worker] }),
					onStopTask,
					botControlled: true,
				})}
			/>,
		);
		const stop = q<HTMLButtonElement>("[data-highlights-stop-worker='w-1']", first.container)!;
		expect(stop).not.toBeNull();
		expect(stop.getAttribute("aria-label")).toBe("Stop subagent");
		expect(stop.querySelector("svg")).not.toBeNull();
		expect(stop.disabled).toBe(true);
		expect(stop.getAttribute("data-tip")).toContain("Take over the agent");
		// Single clean tooltip: no duplicate title attribute on the Stop button.
		expect(stop.getAttribute("title")).toBeNull();
		fireEvent.click(stop);
		expect(onStopTask).not.toHaveBeenCalled();
		first.unmount();

		const second = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({ workers: [worker] }),
					onStopTask,
				})}
			/>,
		);
		const enabled = q<HTMLButtonElement>("[data-highlights-stop-worker='w-1']", second.container)!;
		expect(enabled.disabled).toBe(false);
		expect(enabled.getAttribute("title")).toBeNull();
		expect(enabled.getAttribute("data-tip")).toBeTruthy();
		fireEvent.click(enabled);
		await waitFor(() => expect(onStopTask).toHaveBeenCalledWith({ kind: "worker", workerId: "w-1" }));
	});

	it("stops Herder runs and Councils through the same Stop action", async () => {
		const onOrchestrationCommand = vi.fn(async () => {});
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({
						herderRuns: [
							{ runId: "run-1", title: "Release audit", status: "running", running: true, launchActive: false, completedSteps: 2, totalSteps: 4, steps: [] },
						],
						councils: [{ councilId: "council-1", title: "Design council", status: "running", running: true, advisors: [] }],
					}),
					onOrchestrationCommand,
				})}
			/>,
		);
		fireEvent.click(q("[data-highlights-stop-herder='run-1']", container)!);
		fireEvent.click(q("[data-highlights-stop-council='council-1']", container)!);
		await waitFor(() => {
			expect(onOrchestrationCommand).toHaveBeenCalledWith({ type: "orchestration", action: "herder_stop", runId: "run-1", scope: "run" });
			expect(onOrchestrationCommand).toHaveBeenCalledWith({ type: "orchestration", action: "council_stop", councilId: "council-1" });
		});
	});
});

type HTMLButtonElement = globalThis.HTMLButtonElement;

describe("Inspector live resources: Processes", () => {
	it("renders live Processes with blue status dots and a :5173 port chip, folds finished into a quiet disclosure, and shows unexpected exits in red", () => {
		const processes = [
			...liveProcesses(),
			{
				id: "proc-lint",
				name: "lint",
				command: "pnpm run lint",
				cwd: "/home/dev/repo",
				owner: "sess-insp",
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: now() - 180_000,
				endedAt: now() - 20_000,
				exitCode: 0,
				signal: null,
				pid: 50190,
				restarts: 0,
			},
			{
				id: "proc-build",
				name: "build",
				command: "pnpm build",
				cwd: "/home/dev/repo",
				owner: "sess-insp",
				status: "exited",
				kind: "task",
				urls: [],
				startedAt: now() - 240_000,
				endedAt: now() - 30_000,
				exitCode: 1,
				signal: null,
				pid: 50191,
				restarts: 0,
			},
		];
		const { client } = processClient();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes,
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		const section = q('[data-highlights-section="processes"]', container)!;
		expect(section).not.toBeNull();
		expect(q("h3", section)?.textContent).toBe("Processes");
		const webRow = q("[data-highlights-process='proc-web']", section)!;
		expect(webRow.textContent).toContain("web");
		const webPort = q("[data-highlights-process-port=':5173']", webRow)!;
		expect(webPort.textContent).toBe(":5173");
		expect(webPort.className).toContain("ml-1.5");
		expect(webPort.className).toContain("font-mono");
		expect(webPort.className).toContain("hover:underline");
		expect(webPort.className).not.toContain("bg-soft");
		const webDot = q("[data-slot='status-dot']", webRow)!;
		expect(webDot.className).toContain("bg-blue-glyph");
		expect(webDot.className).toContain("size-1.5");
		expect(webDot.className).not.toContain("running-dot");
		expect(webRow.textContent).toContain("8m");
		const webNameButton = q("[data-highlights-process='proc-web'] > button", webRow)!;
		expect(webNameButton.className).toContain("w-auto");
		expect(webNameButton.className).not.toContain("flex-1");
		const typecheckRow = q("[data-highlights-process='proc-typecheck']", section)!;
		expect(q("[data-slot='status-dot']", typecheckRow)?.className).toContain("bg-blue-glyph");
		// Unexpected non-zero exit stays visible with a red dot and "exit 1" (never a red age); finished exit 0 folds behind "1 finished".
		const buildRow = q("[data-highlights-process='proc-build']", section)!;
		expect(buildRow).not.toBeNull();
		expect(q("[data-slot='status-dot']", buildRow)?.className).toContain("bg-red-glyph");
		const buildMeta = [...buildRow.querySelectorAll("span")].find((el) => el.className.includes("text-right"))!;
		expect(buildMeta.textContent).toBe("exit 1");
		expect(buildMeta.className).toContain("text-red");
		expect(buildRow.textContent).not.toContain("4m");
		expect(q('[data-highlights-toggle="processes"] .tnum', section)?.textContent).toBe("3");
		expect(q("[data-highlights-process='proc-lint']", section)).toBeNull();
		const finished = q("[data-highlights-process-finished-toggle]", section)!;
		expect(finished.textContent).toContain("1 finished");
		expect(finished.closest(".group\\/head")).not.toBeNull();
		fireEvent.click(finished);
		expect(q("[data-highlights-process='proc-lint']", section)).not.toBeNull();
	});

	it("hides Processes entirely when only finished exit-0 processes exist", () => {
		const { client } = processClient();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes: [
						{
							id: "proc-lint",
							name: "lint",
							command: "pnpm run lint",
							cwd: "/home/dev/repo",
							owner: "sess-insp",
							status: "exited",
							kind: "task",
							urls: [],
							startedAt: now() - 180_000,
							endedAt: now() - 20_000,
							exitCode: 0,
							signal: null,
							pid: 50190,
							restarts: 0,
						},
					],
					nodesClient: client,
				})}
			/>,
		);
		expect(q('[data-highlights-section="processes"]', container)).toBeNull();
	});

	it("opens URL on the local node via localNodeIdentity and copies URL with a toast on remote nodes", async () => {
		const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
		const writeText = vi.fn(async () => {});
		const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		try {
			const { client } = processClient();
			const local = render(
				<FloatingHighlightsCard
					{...cardProps({
						processes: liveProcesses(),
						nodesClient: client,
						nodeView: makeNodeView("mac", [], { capabilities: ["process-control"], fingerprint: "fp-local" }),
						localNodeIdentity: { fingerprint: "fp-local" },
					})}
				/>,
			);
			fireEvent.click(q("[data-highlights-process-port=':5173']", local.container)!);
			expect(openSpy).toHaveBeenCalledWith("http://localhost:5173/", "_blank", "noopener,noreferrer");
			expect(writeText).not.toHaveBeenCalled();
			local.unmount();

			openSpy.mockClear();
			render(
				<AppToastProvider>
					<FloatingHighlightsCard
						{...cardProps({
							processes: liveProcesses(),
							nodesClient: client,
							nodeView: makeNodeView("mac", [], { capabilities: ["process-control"], fingerprint: "fp-remote" }),
							localNodeIdentity: { fingerprint: "fp-local" },
						})}
					/>
				</AppToastProvider>,
			);
			fireEvent.click(q("[data-highlights-process-port=':5173']")!);
			await waitFor(() => expect(writeText).toHaveBeenCalledWith("http://localhost:5173/"));
			await waitFor(() => expect(document.body.textContent).toContain("Copied http://localhost:5173/"));
			expect(openSpy).not.toHaveBeenCalled();
		} finally {
			if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
			else Reflect.deleteProperty(navigator, "clipboard");
		}
	});

	it("gates Restart, Stop, and the log-tail drilldown on the process-control capability", () => {
		const { client, calls } = processClient({ capability: false });
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: [] }),
				})}
			/>,
		);
		expect(q("[data-highlights-restart-process]", container)).toBeNull();
		expect(q("[data-highlights-stop-process]", container)).toBeNull();
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		expect(q("[data-inspector-process-view]", container)).toBeNull();
		expect(calls).toHaveLength(0);
	});

	it("opens the 360px Process Log Tail drilldown with status, PID, uptime, URLs, logs, Refresh, Restart, and Stop", async () => {
		const { client, calls } = processClient();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		const aside = q("[data-floating-highlights]", container)!;
		expect(aside.getAttribute("data-inspector-mode")).toBe("process");
		expect(aside.className.split(/\s+/)).toContain("w-[min(360px,calc(100%-24px))]");
		const view = q("[data-inspector-process-view='proc-web']", aside)!;
		expect(view).not.toBeNull();
		await waitFor(() => expect(calls.some((c) => c.action === "logs" && c.processId === "proc-web")).toBe(true));
		await waitFor(() => expect(q("[data-inspector-process-logs]", view)?.textContent).toContain("localhost:5173"));
		expect(view.textContent).toContain("ready");
		expect(view.textContent).toContain("PID 50123");
		expect(view.textContent).toContain("8m");
		expect(q("[data-inspector-process-url='http://localhost:5173/']", view)).not.toBeNull();

		// Refresh fetches a new log tail.
		const before = calls.length;
		fireEvent.click(q("[data-inspector-process-refresh]", view)!);
		await waitFor(() => expect(calls.length).toBeGreaterThan(before));
		expect(calls.at(-1)?.action).toBe("logs");

		// Restart and Stop act on the process and update the drilldown state.
		fireEvent.click(q("[data-inspector-process-restart]", view)!);
		await waitFor(() => expect(calls.some((c) => c.action === "restart")).toBe(true));
		await waitFor(() => expect(q("[data-inspector-process-status]", view)?.textContent).toBe("running"));
		fireEvent.click(q("[data-inspector-process-stop]", view)!);
		await waitFor(() => expect(calls.some((c) => c.action === "stop")).toBe(true));
		await waitFor(() => expect(q("[data-inspector-process-status]", view)?.textContent).toBe("stopped"));

		// Escape backs out one level to the overview; a second Escape closes the Inspector.
		fireEvent.keyDown(view, { key: "Escape" });
		expect(aside.getAttribute("data-inspector-mode")).toBe("overview");
		fireEvent.keyDown(aside, { key: "Escape" });
	});

	it("disables Restart and Stop while bot-controlled or in flight, and backs out of the process drilldown with Escape", async () => {
		let resolveLogs: ((value: AgentProcessControlResult) => void) | undefined;
		const { client } = processClient({
			control: (params) => {
				if (params.action === "logs") {
					return new Promise((resolve) => {
						resolveLogs = resolve;
					});
				}
				return {
					ok: true,
					process: {
						id: params.processId,
						name: "web",
						command: "pnpm dev",
						cwd: "/home/dev/repo",
						owner: "sess-insp",
						status: "running",
						kind: "service",
						urls: ["http://localhost:5173"],
						startedAt: now() - 60_000,
						restarts: 0,
						pid: 50123,
					},
				};
			},
		});
		const onClose = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					onClose,
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
					botControlled: true,
				})}
			/>,
		);
		const restart = q<HTMLButtonElement>("[data-highlights-restart-process='proc-web']", container)!;
		const stop = q<HTMLButtonElement>("[data-highlights-stop-process='proc-web']", container)!;
		expect(restart.disabled).toBe(true);
		expect(stop.disabled).toBe(true);
		expect(restart.getAttribute("data-tip")).toContain("Take over the agent");
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		const aside = q("[data-floating-highlights]", container)!;
		expect(aside.getAttribute("data-inspector-mode")).toBe("process");
		const view = q("[data-inspector-process-view='proc-web']", aside)!;
		// Logs are loading; Restart and Stop are disabled while in flight.
		expect(q<HTMLButtonElement>("[data-inspector-process-restart]", view)!.disabled).toBe(true);
		expect(q<HTMLButtonElement>("[data-inspector-process-refresh]", view)!.disabled).toBe(true);
		resolveLogs?.({ ok: true, logs: "boot", truncated: true, nextCursor: 0 });
		await waitFor(() => expect(q("[data-inspector-process-logs]", view)?.textContent).toBe("boot"));
		expect(view.textContent).toContain("Showing the tail of the log.");
		// Escape returns to overview first, then closes.
		fireEvent.keyDown(view, { key: "Escape" });
		expect(aside.getAttribute("data-inspector-mode")).toBe("overview");
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.keyDown(aside, { key: "Escape" });
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});

describe("Inspector live resources: Terminals, Changes, Chatrooms, Memory, and quiet states", () => {
	it("splits terminals by current worktree vs other worktrees, uses a blue dot for running, and drills into other worktrees with Escape", () => {
		const running = makeTerminal("t-live", { title: "zsh", cwd: "/home/dev/repo", createdAt: now() - 60_000 });
		const exitedFailed = makeTerminal("t-failed", { title: "cargo test", cwd: "/home/dev/repo", createdAt: now() - 300_000, exited: { code: 1, signal: null } });
		const other = makeTerminal("t-other", { title: "vite", cwd: "/home/dev/repo-wt", createdAt: now() - 120_000 });
		const onSelect = vi.fn();
		const onKill = vi.fn();
		const onRestart = vi.fn();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					terminals: [
						{ terminal: running, inCurrentWorktree: true, active: true },
						{ terminal: exitedFailed, inCurrentWorktree: true },
						{ terminal: other, inCurrentWorktree: false, worktreeLabel: "feat/terms" },
					],
					onSelectTerminal: onSelect,
					onKillTerminal: onKill,
					onRestartTerminal: onRestart,
				})}
			/>,
		);
		const section = q('[data-highlights-section="terminals"]', container)!;
		expect(q("[data-highlights-terminal='t-live']", section)).not.toBeNull();
		expect(q("[data-highlights-terminal='t-failed']", section)).not.toBeNull();
		expect(q("[data-highlights-terminal='t-other']", section)).toBeNull();
		const liveRow = q("[data-highlights-terminal='t-live']", section)!;
		expect(q(".bg-blue-glyph", liveRow)).not.toBeNull();
		expect(q(".bg-green-glyph", liveRow)).toBeNull();
		const failedRow = q("[data-highlights-terminal='t-failed']", section)!;
		expect(q(".bg-red-glyph", failedRow)).not.toBeNull();
		expect(q("[data-highlights-restart-terminal='t-failed']", section)).not.toBeNull();
		const otherRow = q("[data-highlights-other-worktrees]", section)!;
		expect(otherRow.textContent).toContain("1 in other worktrees");
		fireEvent.click(otherRow);
		const aside = q("[data-floating-highlights]", container)!;
		expect(aside.getAttribute("data-inspector-mode")).toBe("other-terminals");
		const view = q("[data-inspector-other-terminals-view]", aside)!;
		const otherTerminal = q("[data-highlights-terminal='t-other']", view)!;
		expect(otherTerminal).not.toBeNull();
		expect(otherTerminal.closest("li")?.parentElement?.tagName).toBe("UL");
		expect(otherTerminal.closest("li")?.parentElement?.className).toContain("list-none");
		expect(q("[data-terminal-worktree]", view)?.textContent).toContain("feat/terms");
		fireEvent.click(q("[data-highlights-terminal='t-other']", view)!);
		expect(onSelect).toHaveBeenCalledWith("t-other");
		fireEvent.keyDown(view, { key: "Escape" });
		expect(aside.getAttribute("data-inspector-mode")).toBe("overview");
		expect(q("[data-highlights-terminal='t-other']", container)).toBeNull();
	});

	it("collapses Changes to one row, shows +A −D only when worktreeDiffStat is complete, and opens the in-card file list with Code ↗", () => {
		const files = [
			{ path: "apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx", insertions: 12, deletions: 3 },
			{ path: "apps/web/src/styles.css", insertions: 8, deletions: 2 },
			{ path: "scripts/ui-showcase/capture.mjs", insertions: 16 },
		];
		const onSelectFile = vi.fn();
		const onOpenCode = vi.fn();
		const { container, rerender } = render(
			<FloatingHighlightsCard
				{...cardProps({
					changedFiles: files,
					worktreeDiffStat: { added: 36, removed: 10, files: 5 },
					onSelectChangedFile: onSelectFile,
					onOpenCodeChanges: onOpenCode,
				})}
			/>,
		);
		const card = q("[data-floating-highlights]", container)!;
		// Collapsed overview: no filenames rendered inline.
		expect(card.querySelectorAll("[data-highlights-file]")).toHaveLength(0);
		const row = q("[data-highlights-summary='changes']", card)!;
		expect(row.textContent).toContain("Changes");
		expect(row.textContent).toContain("3");
		expect(row.textContent).toContain("+36 −10");
		fireEvent.click(row);
		expect(card.getAttribute("data-inspector-mode")).toBe("changes");
		expect(card.className.split(/\s+/)).toContain("w-[min(360px,calc(100%-24px))]");
		const view = q("[data-inspector-changes-view]", card)!;
		expect(q("[data-inspector-changes-stat]", view)?.textContent).toContain("+36 −10");
		expect(view.querySelectorAll("[data-highlights-file]")).toHaveLength(3);
		const codeButton = q("[data-inspector-open-changes]", view)!;
		expect(codeButton.textContent).toContain("Code");
		fireEvent.click(codeButton);
		expect(onOpenCode).toHaveBeenCalledTimes(1);
		fireEvent.click(q("[data-highlights-file='apps/web/src/styles.css']", view)!);
		expect(onSelectFile).toHaveBeenCalledWith("apps/web/src/styles.css");
		fireEvent.keyDown(view, { key: "Escape" });
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");

		// Incomplete diff stat hides line totals; truncated lists show ONLY N+ (never partial +A −D in overview or header).
		rerender(
			<FloatingHighlightsCard
				{...cardProps({
					changedFiles: files,
					worktreeDiffStat: { files: 3 },
					changedFilesTruncated: true,
				})}
			/>,
		);
		const row2 = q("[data-highlights-summary='changes']", container)!;
		expect(row2.textContent).toContain("3+");
		expect(row2.textContent).not.toMatch(/\+\d+ −\d+/);
		// Even a complete diff stat is omitted when the file list itself is truncated.
		rerender(
			<FloatingHighlightsCard
				{...cardProps({
					changedFiles: files,
					worktreeDiffStat: { added: 36, removed: 10, files: 3 },
					changedFilesTruncated: true,
				})}
			/>,
		);
		const row3 = q("[data-highlights-summary='changes']", container)!;
		expect(row3.textContent).toContain("3+");
		expect(row3.textContent).not.toContain("+36 −10");
		fireEvent.click(row3);
		const truncatedView = q("[data-inspector-changes-view]", container)!;
		expect(truncatedView.textContent).toContain("3+");
		expect(q("[data-inspector-changes-stat]", truncatedView)).toBeNull();
		expect(truncatedView.textContent).not.toContain("+36 −10");
	});

	it("counts only joined Chatroom members and hides Chatrooms when none are joined, with in-card list → room drilldown", async () => {
		const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/relay/rooms")) {
				return jsonResponse({
					items: [
						{
							name: "member-room",
							kind: "workspace",
							updatedAt: "2026-12-24T09:10:00Z",
							members: [
								{ sessionId: "sess-insp", handle: "me", online: true, state: "idle" },
								{ sessionId: "s-peer", handle: "Milo", online: true, state: "idle" },
							],
							lastMessage: { id: "rm-1", room: "member-room", from: { kind: "session", sessionId: "s-peer", handle: "Milo" }, text: "Ready", at: "2026-12-24T09:10:00Z" },
						},
						{
							name: "other-room",
							kind: "workspace",
							updatedAt: "2026-12-24T09:05:00Z",
							members: [{ sessionId: "s-other", handle: "Other", online: true, state: "idle" }],
							lastMessage: { id: "rm-2", room: "other-room", from: { kind: "session", sessionId: "s-other", handle: "Other" }, text: "Noise", at: "2026-12-24T09:05:00Z" },
						},
					],
				});
			}
			if (url.includes("/api/v1/memory")) return jsonResponse({ scopes: [] });
			if (url.includes("/api/v1/relay/rooms/member-room")) {
				return jsonResponse({
					room: { name: "member-room", representative: "sess-insp", members: [{ sessionId: "sess-insp", name: "me", online: true, state: "idle" }] },
					messages: [],
				});
			}
			return jsonResponse({ items: [] });
		});
		const api = new PikaApi("", fakeFetch as unknown as typeof fetch);
		const onSelectChatroom = vi.fn();
		const rendered = render(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard
					{...cardProps({
						agentSessionId: "sess-insp",
						onSelectChatroom,
					})}
				/>
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(q("[data-highlights-summary='chatrooms']", rendered.container)).not.toBeNull());
		const row = q("[data-highlights-summary='chatrooms']", rendered.container)!;
		expect(row.textContent).toContain("Chatrooms");
		expect(row.textContent).toContain("1");
		fireEvent.click(row);
		const card = q("[data-floating-highlights]", rendered.container)!;
		expect(card.getAttribute("data-inspector-mode")).toBe("chatrooms");
		const view = q("[data-inspector-chatrooms-view]", card)!;
		expect(q("[data-highlights-chatroom='member-room']", view)).not.toBeNull();
		expect(q("[data-highlights-chatroom='other-room']", view)).toBeNull();
		fireEvent.click(q("[data-highlights-chatroom='member-room']", view)!);
		expect(card.getAttribute("data-inspector-mode")).toBe("room");
		fireEvent.keyDown(card, { key: "Escape" });
		expect(card.getAttribute("data-inspector-mode")).toBe("chatrooms");
		fireEvent.keyDown(card, { key: "Escape" });
		expect(card.getAttribute("data-inspector-mode")).toBe("overview");
		rendered.unmount();

		// Non-member rooms only → Chatrooms row is hidden completely.
		const emptyFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/relay/rooms")) {
				return jsonResponse({
					items: [
						{
							name: "other-room",
							kind: "workspace",
							updatedAt: "2026-12-24T09:05:00Z",
							members: [{ sessionId: "s-other", handle: "Other", online: true, state: "idle" }],
						},
					],
				});
			}
			if (url.includes("/api/v1/memory")) return jsonResponse({ scopes: [] });
			return jsonResponse({ items: [] });
		});
		const emptyApi = new PikaApi("", emptyFetch as unknown as typeof fetch);
		const empty = render(
			<ApiContext.Provider value={emptyApi}>
				<FloatingHighlightsCard {...cardProps({ agentSessionId: "sess-insp", onSelectChatroom })} />
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(emptyFetch).toHaveBeenCalled());
		expect(q("[data-highlights-summary='chatrooms']", empty.container)).toBeNull();
		expect(q('[data-highlights-section="chatrooms"]', empty.container)).toBeNull();
	});

	it("shows Memory only for notes this session read or saved, with session-only count and no account fallback", async () => {
		const entries: AgentAttachEntry[] = [
			{
				type: "message",
				id: "e1",
				parentId: null,
				timestamp: "2026-12-24T09:15:00.000Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "memory_read",
					content: [{ type: "text", text: "ok" }],
					details: { noteIds: ["n-session"] },
					isError: false,
					timestamp: Date.parse("2026-12-24T09:15:00.000Z"),
				},
			} as unknown as AgentAttachEntry,
		];
		const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith("/api/v1/memory")) {
				return jsonResponse({
					scopes: [{ key: "project:pika", kind: "project", label: "pika", noteCount: 2, updatedAt: "2026-12-24T09:00:00Z" }],
				});
			}
			if (url.includes("scopeKey=project%3Apika")) {
				return jsonResponse({
					notes: [
						{
							id: "n-session",
							scope: { key: "project:pika", kind: "project", label: "pika" },
							category: "project",
							tier: "pinned",
							title: "Session note",
							hook: "Read by this session",
							body: "Body",
							provenance: "agent",
							createdAt: "2026-12-24T08:00:00Z",
							updatedAt: "2026-12-24T08:00:00Z",
							lastUsedAt: null,
						},
						{
							id: "n-account",
							scope: { key: "project:pika", kind: "project", label: "pika" },
							category: "project",
							tier: "pinned",
							title: "Account note",
							hook: "Never read here",
							body: "Body",
							provenance: "dream",
							createdAt: "2026-12-24T08:00:00Z",
							updatedAt: "2026-12-24T08:00:00Z",
							lastUsedAt: "2026-12-24T09:05:00Z",
						},
					],
				});
			}
			return jsonResponse({ items: [] });
		});
		const api = new PikaApi("", fakeFetch as unknown as typeof fetch);
		const { container, rerender } = render(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard {...cardProps({ entries, projectKey: "project:pika", projectName: "pika" })} />
			</ApiContext.Provider>,
		);
		await waitFor(() => expect(q("[data-highlights-summary='memory']", container)).not.toBeNull());
		const row = q("[data-highlights-summary='memory']", container)!;
		expect(row.textContent).toContain("Memory");
		expect(row.textContent).toContain("1");
		expect(row.textContent).not.toContain("2");
		fireEvent.click(row);
		const card = q("[data-floating-highlights]", container)!;
		expect(card.getAttribute("data-inspector-mode")).toBe("memory");
		expect(q("[data-inspector-memory-view]", card)).not.toBeNull();
		rerender(
			<ApiContext.Provider value={api}>
				<FloatingHighlightsCard {...cardProps({ entries: [], projectKey: "project:pika", projectName: "pika" })} />
			</ApiContext.Provider>,
		);
		expect(q("[data-highlights-summary='memory']", container)).toBeNull();
		// Injected memories without a session action never show Memory either.
		const injected = render(
			<FloatingHighlightsCard
				{...cardProps({
					memories: [
						{
							id: "m-1",
							title: "Account note",
							hook: "Not session",
							body: "",
							scopeKey: "project:pika",
							scopeKind: "project",
							scopeLabel: "pika",
							category: "project",
							tier: "pinned",
							updatedAt: "2026-12-24T09:00:00Z",
							referredAt: 1,
						},
					],
				})}
			/>,
		);
		expect(q("[data-highlights-summary='memory']", injected.container)).toBeNull();
	});

	it("renders only a quiet + Terminal row when nothing is active, shrinks to ~75px for Changes + Terminal, and opens Board", () => {
		const onNewTerminal = vi.fn();
		const empty = render(<FloatingHighlightsCard {...cardProps({ onNewTerminal })} />);
		const emptyCard = q("[data-floating-highlights]", empty.container)!;
		expect(q("[data-highlights-empty]", emptyCard)).toBeNull();
		expect(emptyCard.textContent).not.toContain("Nothing active");
		expect(q("svg[aria-hidden='true']", emptyCard)).not.toBeNull(); // only the plus icon, no illustration hero
		const add = q<HTMLButtonElement>("[data-highlights-terminal-add]", emptyCard)!;
		expect(add.textContent).toContain("Terminal");
		fireEvent.click(add);
		expect(onNewTerminal).toHaveBeenCalledTimes(1);
		empty.unmount();

		const onOpenBoard = vi.fn();
		const quiet = render(
			<FloatingHighlightsCard
				{...cardProps({
					changedFiles: [{ path: "src/a.ts" }, { path: "src/b.ts" }, { path: "src/c.ts" }],
					worktreeDiffStat: { added: 14, removed: 2, files: 3 },
					orchestrationState: snapshot({
						board: {
							version: 1,
							sessionId: "sess-insp",
							updatedAt: now(),
							cards: [
								{ id: "c1", title: "One", status: "done" },
								{ id: "c2", title: "Two", status: "doing" },
							],
						},
					}),
					onOpenBoard,
					onNewTerminal,
				})}
			/>,
		);
		const card = q("[data-floating-highlights]", quiet.container)!;
		expect(q('[data-highlights-summary="changes"]', card)?.textContent).toContain("Changes");
		expect(q('[data-highlights-summary="changes"]', card)?.textContent).toContain("3");
		expect(q('[data-highlights-summary="changes"]', card)?.textContent).toContain("+14 −2");
		expect(q("[data-highlights-summary='board']", card)?.textContent).toContain("Board");
		expect(q("[data-highlights-summary='board']", card)?.textContent).toContain("1/2");
		fireEvent.click(q("[data-highlights-summary='board']", card)!);
		expect(onOpenBoard).toHaveBeenCalledTimes(1);
		// No terminal section, so the bottom + Terminal row remains.
		expect(q("[data-highlights-terminal-add]", card)).not.toBeNull();
	});
});

describe("Inspector Option C hierarchy, polish, and blind-review regressions", () => {
	it("uses Option C hairline dividers, outer Level-0 icon axis, indented Level-1 children, solid 6px dots, and no Clear button", () => {
		const { container, rerender } = render(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({
						board: {
							version: 1,
							sessionId: "sess-insp",
							updatedAt: now(),
							cards: [
								{ id: "c-done", title: "Done card", status: "done", workerId: "w-done", updatedAt: now() - 180_000 },
								{ id: "c-live", title: "Live card", status: "doing", workerId: "w-live", updatedAt: now() - 30_000 },
							],
						},
						workers: [
							{ id: "w-live", kind: "agent", role: "verifier", description: "Verify layout", status: "running", model: "claude-sonnet-5-5", updatedAt: now() - 30_000 },
							{ id: "w-done", kind: "agent", role: "done", description: "Done subagent", status: "done", model: "gpt-6.2-astra", updatedAt: now() - 180_000 },
						],
					}),
					processes: [
						...liveProcesses(),
						{
							id: "proc-lint",
							name: "lint",
							command: "pnpm run lint",
							cwd: "/home/dev/repo",
							owner: "sess-insp",
							status: "exited",
							kind: "task",
							urls: [],
							startedAt: now() - 180_000,
							endedAt: now() - 20_000,
							exitCode: 0,
							signal: null,
							pid: 50190,
							restarts: 0,
						},
					],
					terminals: [
						{ terminal: makeTerminal("t-live", { title: "zsh", cwd: "/home/dev/repo", createdAt: now() - 60_000 }), inCurrentWorktree: true },
						{ terminal: makeTerminal("t-other", { title: "vite", cwd: "/home/dev/repo-wt", createdAt: now() - 120_000 }), inCurrentWorktree: false, worktreeLabel: "feat/terms" },
					],
					changedFiles: [{ path: "src/a.ts", insertions: 4, deletions: 1 }],
					worktreeDiffStat: { added: 4, removed: 1, files: 1 },
					chatrooms: [{ room: "room-1", unread: 0, peerCount: 1 }],
					memories: [
						{
							id: "m-1",
							title: "Session note",
							hook: "Read here",
							body: "",
							scopeKey: "project:pika",
							scopeKind: "project",
							scopeLabel: "pika",
							category: "project",
							tier: "pinned",
							updatedAt: "2026-12-24T09:00:00Z",
							referredAt: 1,
							sessionAction: "read",
						},
					],
					nodesClient: processClient().client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		const card = q("[data-floating-highlights]", container)!;
		const containerDiv = q<HTMLElement>("[data-highlights-block='subagents']", card)!.parentElement!;
		expect(containerDiv.className).toContain("flex-col");
		expect(containerDiv.className).toContain("gap-1.5");
		expect(containerDiv.className).toContain("overflow-y-auto");
		expect(containerDiv.className).toContain("p-1.5");
		// 4 present blocks (Subagents, Processes, Terminals, Summary Stack) -> 3 dividers, never leading/trailing/consecutive.
		const dividers = [...card.querySelectorAll("[data-highlights-divider]")];
		expect(dividers).toHaveLength(3);
		for (const divider of dividers) {
			expect(divider.className).toContain("mx-1.5");
			expect(divider.className).toContain("my-0.5");
			expect(divider.className).toContain("h-px");
			expect(divider.className).toContain("bg-menu-line");
			expect(divider.className).not.toContain("bg-line");
			expect(divider.getAttribute("aria-hidden")).toBe("true");
		}
		const blocks = [...card.querySelectorAll("[data-highlights-block]")].map((el) => el.getAttribute("data-highlights-block"));
		expect(blocks).toEqual(["subagents", "processes", "terminals", "summary"]);
		const direct = [...card.children];
		expect(direct[0]?.hasAttribute("data-highlights-divider")).toBe(false);
		expect(direct.at(-1)?.hasAttribute("data-highlights-divider")).toBe(false);
		for (let i = 1; i < direct.length; i += 1) {
			expect(direct[i]?.hasAttribute("data-highlights-divider") && direct[i - 1]?.hasAttribute("data-highlights-divider")).toBe(false);
		}

		// Section headers share the outer Level-0 axis: size-4 icon slot, ink title, muted count, fold chevron, and indented pl-4 panel.
		const sections = [...card.querySelectorAll<HTMLElement>("[data-highlights-section]")];
		expect(sections.map((section) => q("h3", section)?.textContent)).toEqual(["Subagents", "Processes", "Terminals"]);
		for (const section of sections) {
			const head = section.querySelector<HTMLElement>(".group\\/head")!;
			expect(head).not.toBeNull();
			for (const cls of ["flex", "h-11", "items-center", "gap-2", "px-2", "sm:h-6"]) expect(head.className).toContain(cls);
			const trigger = section.querySelector<HTMLElement>("[data-highlights-toggle]")!;
			const iconSlot = trigger.firstElementChild as HTMLElement;
			expect(iconSlot.className).toContain("size-4");
			expect(iconSlot.querySelector("svg")).not.toBeNull();
			const h3 = q("h3", trigger)!;
			expect(h3.className).toContain("text-ink");
			expect(h3.className).toContain("text-meta");
			const count = q(".tnum", trigger)!;
			expect(count.className).toContain("text-muted");
			expect(count.className).toContain("font-normal");
			expect(trigger.lastElementChild?.tagName.toLowerCase()).toBe("svg");
			const panel = q<HTMLElement>(".pl-4", section)!;
			expect(panel).not.toBeNull();
			expect(panel.className).toContain("flex-col");
			expect(panel.className).toContain("gap-0.5");
		}
		// Heading counts follow the strict live/visible group rule.
		expect(q('[data-highlights-toggle="subagents"] .tnum', card)?.textContent).toBe("1");
		expect(q('[data-highlights-toggle="processes"] .tnum', card)?.textContent).toBe("2");
		expect(q('[data-highlights-toggle="terminals"] .tnum', card)?.textContent).toBe("1");
		// Settled toggles live in the heading right side, not inside the indented panel.
		const doneToggle = q<HTMLButtonElement>("[data-highlights-subagents-done]", card)!;
		expect(doneToggle.closest(".group\\/head")).not.toBeNull();
		expect(doneToggle.textContent).toContain("1 done");
		const finishedToggle = q<HTMLButtonElement>("[data-highlights-process-finished-toggle]", card)!;
		expect(finishedToggle.closest(".group\\/head")).not.toBeNull();
		expect(finishedToggle.textContent).toContain("1 finished");

		// Subagent row: h-7, ring-only (no right text), transparent halo rule is in agent-face.css.
		const subagentRow = q<HTMLElement>("[data-inspector-subagent-row='worker:w-live']", card)!;
		expect(subagentRow.tagName).toBe("LI");
		expect(subagentRow.parentElement?.tagName).toBe("UL");
		expect(subagentRow.parentElement?.className).toContain("list-none");
		const subagentButton = q<HTMLElement>("[data-highlights-subagent-button='worker:w-live']", subagentRow)!;
		expect(subagentButton.className).toContain("h-7");
		expect(subagentButton.className).toContain("hover:bg-hover");
		expect(subagentButton.className).not.toContain("bg-menu-hi");
		expect(subagentRow.textContent?.trim()).toBe("Live card");
		const faceCss = readFileSync("src/components/agent-face.css", "utf8");
		expect(faceCss).toContain("[data-inspector-subagent-row] .agent-face");
		expect(faceCss).toContain("--face-ground: transparent;");
		expect(q('[data-highlights-subagent="w-done"]', card)).toBeNull();
		fireEvent.click(doneToggle);
		const doneRow = q<HTMLElement>('[data-highlights-subagent="w-done"]', card)!;
		expect(doneRow.parentElement?.tagName).toBe("UL");
		expect(doneRow.parentElement?.className).toContain("list-none");
		expect(q("span.truncate", doneRow)?.className).toContain("text-muted");
		expect(q("span.truncate", doneRow)?.className).toContain("group-hover/row:text-ink");

		// Process and terminal rows: solid 6px StatusDot, plain mono port, indented inside their panel.
		const processRow = q<HTMLElement>("[data-highlights-process='proc-web']", card)!;
		expect(processRow.tagName).toBe("LI");
		expect(processRow.parentElement?.tagName).toBe("UL");
		expect(processRow.parentElement?.className).toContain("list-none");
		expect(processRow.closest(".pl-4")).not.toBeNull();
		expect(processRow.className).toContain("hover:bg-hover");
		expect(processRow.className).not.toContain("bg-menu-hi");
		const processDot = q("[data-slot='status-dot']", processRow)!;
		expect(processDot.className).toContain("size-1.5");
		expect(processDot.className).not.toContain("running-dot");
		const procStop = q<HTMLButtonElement>("[data-highlights-stop-process='proc-web']", processRow)!;
		expect(procStop.getAttribute("title")).toBeNull();
		expect(procStop.getAttribute("data-tip")).toBeTruthy();
		const port = q<HTMLElement>("[data-highlights-process-port=':5173']", processRow)!;
		expect(port.className).toContain("ml-1.5");
		expect(port.className).toContain("h-6");
		expect(port.className).toContain("rounded-xs");
		expect(port.className).toContain("px-1");
		expect(port.className).toContain("font-mono");
		expect(port.className).toContain("text-meta");
		expect(port.className).toContain("text-muted");
		expect(port.className).toContain("hover:text-ink");
		expect(port.className).toContain("hover:underline");
		expect(port.className).not.toContain("bg-soft");
		const terminalRow = q<HTMLElement>("[data-highlights-terminal='t-live']", card)!;
		const terminalLi = terminalRow.closest("li")!;
		expect(terminalLi.tagName).toBe("LI");
		expect(terminalLi.parentElement?.tagName).toBe("UL");
		expect(terminalLi.parentElement?.className).toContain("list-none");
		expect(terminalRow.closest(".pl-4")).not.toBeNull();
		const terminalDot = q("[data-slot='status-dot']", terminalRow)!;
		expect(terminalDot.className).toContain("bg-blue-glyph");
		expect(terminalDot.className).toContain("size-1.5");
		expect(terminalDot.className).not.toContain("running-dot");
		const otherRow = q<HTMLElement>("[data-highlights-other-worktrees]", card)!;
		expect(otherRow.querySelector(".lucide-folder-git-2")).toBeNull();

		// Bottom summary stack sits on the same outer axis with uniform 28px rows and gap-0.5.
		const summaryRows = [...card.querySelectorAll<HTMLElement>("[data-highlights-summary]")];
		expect(summaryRows.map((row) => row.getAttribute("data-highlights-summary"))).toEqual([
			"board",
			"changes",
			"chatrooms",
			"memory",
		]);
		for (const row of summaryRows) {
			expect(row.className).toContain("h-7");
			expect(row.className).toContain("px-2");
			expect(row.className).toContain("gap-2");
			expect(row.className).toContain("hover:bg-hover");
			expect(row.firstElementChild?.className).toContain("size-4");
		}
		const summaryStack = summaryRows[0]!.parentElement!;
		expect(summaryStack.className).toContain("flex-col");
		expect(summaryStack.className).toContain("gap-0.5");

		// Clear was removed from the floating Inspector entirely (Board keeps it).
		expect(q("[data-highlights-clear-swarm]", card)).toBeNull();
		expect([...card.querySelectorAll("button")].some((btn) => btn.textContent?.trim() === "Clear")).toBe(false);

		// Closing the card resets the expanded done rows.
		rerender(<FloatingHighlightsCard open={false} onClose={noop} />);
		rerender(
			<FloatingHighlightsCard
				{...cardProps({
					orchestrationState: snapshot({
						workers: [
							{ id: "w-live", kind: "agent", role: "verifier", description: "Verify layout", status: "running", model: "claude-sonnet-5-5", updatedAt: now() - 30_000 },
							{ id: "w-done", kind: "agent", role: "done", description: "Done subagent", status: "done", model: "gpt-6.2-astra", updatedAt: now() - 180_000 },
						],
					}),
				})}
			/>,
		);
		expect(q('[data-highlights-subagent="w-done"]', container)).toBeNull();
	});

	it("Sheet Escape pops exactly one level (room -> chatrooms -> overview -> close)", async () => {
		const restore = installMatchMedia((query) => query.includes("max-width: 639px"));
		try {
			const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url.includes("/api/v1/relay/rooms/room-1")) {
					return jsonResponse({
						room: {
							name: "room-1",
							representative: "sess-insp",
							members: [{ sessionId: "sess-insp", name: "me", online: true, state: "idle" }],
						},
						messages: [],
					});
				}
				if (url.includes("/api/v1/relay/rooms")) return jsonResponse({ items: [] });
				if (url.includes("/api/v1/memory")) return jsonResponse({ scopes: [] });
				return jsonResponse({ items: [] });
			});
			const api = new PikaApi("", fakeFetch as unknown as typeof fetch);
			const onClose = vi.fn();
			render(
				<ApiContext.Provider value={api}>
					<FloatingHighlightsCard
						{...cardProps({
							onClose,
							chatrooms: [{ room: "room-1", unread: 0, peerCount: 1 }],
						})}
					/>
				</ApiContext.Provider>,
			);
			const sheet = () => q<HTMLElement>('[data-slot="sheet-content"]')!;
			expect(sheet()).not.toBeNull();
			expect(sheet().getAttribute("data-inspector-mode")).toBe("overview");
			fireEvent.click(q("[data-highlights-summary='chatrooms']", sheet())!);
			expect(sheet().getAttribute("data-inspector-mode")).toBe("chatrooms");
			fireEvent.click(q("[data-highlights-chatroom='room-1']", sheet())!);
			expect(sheet().getAttribute("data-inspector-mode")).toBe("room");

			// One Escape must go room -> chatrooms, never double-pop to overview/closed.
			fireEvent.keyDown(sheet(), { key: "Escape" });
			expect(sheet()).not.toBeNull();
			expect(sheet().getAttribute("data-inspector-mode")).toBe("chatrooms");
			fireEvent.keyDown(sheet(), { key: "Escape" });
			expect(sheet().getAttribute("data-inspector-mode")).toBe("overview");
			fireEvent.keyDown(sheet(), { key: "Escape" });
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			restore();
		}
	});

	it("scopes pending process log fetches by agent/process and ignores process entry while disconnected", async () => {
		const resolvers: Array<(value: AgentProcessControlResult) => void> = [];
		const { client, calls } = processClient({
			control: (params) => {
				if (params.action === "logs") {
					return new Promise((resolve) => {
						resolvers.push(resolve);
					});
				}
				return {
					ok: true,
					process: {
						id: params.processId,
						name: "web",
						command: "pnpm dev",
						cwd: "/home/dev/repo",
						owner: "sess-insp",
						status: "running",
						kind: "service",
						urls: ["http://localhost:5173"],
						startedAt: now() - 60_000,
						restarts: 0,
						pid: 50123,
					},
				};
			},
		});
		const view = () => (
			<FloatingHighlightsCard
				{...cardProps({
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>
		);
		const { container, rerender } = render(
			<FloatingHighlightsCard
				{...cardProps({
					agentId: "ag-a",
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(calls).toHaveLength(1));
		expect(calls[0]).toMatchObject({ agentId: "ag-a", processId: "proc-web", action: "logs" });

		// Switching agents resets drilldown state and starts a fresh scoped log fetch.
		rerender(
			<FloatingHighlightsCard
				{...cardProps({
					agentId: "ag-b",
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		expect(q("[data-inspector-process-view]", container)).toBeNull();
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(calls).toHaveLength(2));
		expect(calls[1]).toMatchObject({ agentId: "ag-b", processId: "proc-web", action: "logs" });

		await act(async () => resolvers[1]?.({ ok: true, logs: "fresh logs", truncated: false, nextCursor: 0 }));
		await waitFor(() => expect(q("[data-inspector-process-logs]", container)?.textContent).toBe("fresh logs"));
		// A late response from the previous agent/process must be dropped.
		await act(async () => resolvers[0]?.({ ok: true, logs: "stale logs", truncated: false, nextCursor: 0 }));
		expect(q("[data-inspector-process-logs]", container)?.textContent).toBe("fresh logs");
		void view;

		// Disconnected process rows do not open the log drilldown or issue RPCs.
		const disconnected = render(
			<FloatingHighlightsCard
				{...cardProps({
					connected: false,
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		const before = calls.length;
		fireEvent.click(q("[data-highlights-process='proc-web']", disconnected.container)!);
		expect(q("[data-inspector-process-view]", disconnected.container)).toBeNull();
		expect(calls).toHaveLength(before);
	});

	it("strictly validates process URLs as http(s) only, rejecting javascript:, file:, data:, and credential URLs", async () => {
		expect(safeProcessUrl("http://localhost:5173")).toBe("http://localhost:5173/");
		expect(safeProcessUrl("http://localhost:5173\n")).toBe("http://localhost:5173/");
		expect(safeProcessUrl("https://example.com/preview")).toBe("https://example.com/preview");
		for (const bad of [
			"javascript:alert(1)",
			"file:///etc/passwd",
			"data:text/html,hi",
			"http://user:pass@localhost:5173",
			"not a url",
			"",
		]) {
			expect(safeProcessUrl(bad), bad).toBeUndefined();
		}
		const { client } = processClient();
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes: [
						{
							...liveProcesses()[0],
							urls: ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "http://localhost:5173"],
						},
					],
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		const ports = [...container.querySelectorAll("[data-highlights-process-port]")];
		expect(ports).toHaveLength(1);
		expect(ports[0]?.textContent).toBe(":5173");
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(q("[data-inspector-process-view]", container)).not.toBeNull());
		await waitFor(() => expect(q("[data-inspector-process-url]", container)).not.toBeNull());
		const urls = [...container.querySelectorAll("[data-inspector-process-url]")].map((el) =>
			el.getAttribute("data-inspector-process-url"),
		);
		expect(urls).toEqual(["http://localhost:5173/"]);
	});

	it("shows starting/stopping metadata and keeps read-only process logs available on Bot-controlled agents", async () => {
		const { client, calls } = processClient();
		const processes = [
			{ ...liveProcesses()[0], id: "proc-start", name: "start", status: "starting", urls: [] },
			{ ...liveProcesses()[1], id: "proc-stop", name: "stop", status: "stopping", urls: [] },
		];
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes,
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
					botControlled: true,
				})}
			/>,
		);
		expect(q("[data-highlights-process='proc-start']", container)?.textContent).toContain("starting");
		expect(q("[data-highlights-process='proc-stop']", container)?.textContent).toContain("stopping");
		const stopBtn = q<HTMLButtonElement>("[data-highlights-stop-process='proc-start']", container)!;
		const restartBtn = q<HTMLButtonElement>("[data-highlights-restart-process='proc-start']", container)!;
		expect(stopBtn.disabled).toBe(true);
		expect(restartBtn.disabled).toBe(true);
		// Read-only logs remain available on Bot-controlled agents.
		fireEvent.click(q("[data-highlights-process='proc-start']", container)!);
		await waitFor(() => expect(calls.some((c) => c.action === "logs" && c.processId === "proc-start")).toBe(true));
		await waitFor(() => expect(q("[data-inspector-process-view='proc-start']", container)).not.toBeNull());
		// Drilldown Stop/Restart remain disabled and single-tooltip (no duplicate title).
		const drillStop = q<HTMLButtonElement>("[data-inspector-process-stop]", container)!;
		const drillRestart = q<HTMLButtonElement>("[data-inspector-process-restart]", container)!;
		expect(drillStop.disabled).toBe(true);
		expect(drillRestart.disabled).toBe(true);
		expect(drillStop.getAttribute("title")).toBeNull();
		expect(drillStop.getAttribute("data-tip")).toContain("Take over the agent");
	});
});

describe("Inspector P1 polish and Astra re-verification fixes", () => {
	it("offers Open only for desktop-allowed URLs and Copy for other valid http URLs", async () => {
		expect(canOpenProcessUrlExternally("https://example.com/preview")).toBe(true);
		expect(canOpenProcessUrlExternally("http://localhost:5173")).toBe(true);
		expect(canOpenProcessUrlExternally("http://127.0.0.1:5173")).toBe(true);
		expect(canOpenProcessUrlExternally("http://[::1]:5173")).toBe(true);
		for (const blocked of [
			"http://localhost",
			"http://localhost:80",
			"http://0.0.0.0:5173",
			"http://192.168.1.5:5173",
			"javascript:alert(1)",
			"file:///etc/passwd",
		]) {
			expect(canOpenProcessUrlExternally(blocked), blocked).toBe(false);
		}
		const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
		const writeText = vi.fn(async () => {});
		const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
		Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
		try {
			const { client } = processClient();
			const { container } = render(
				<FloatingHighlightsCard
					{...cardProps({
						processes: [
							{
								...liveProcesses()[0],
								urls: ["http://192.168.1.5:5173", "https://preview.example.com/app"],
							},
						],
						nodesClient: client,
						nodeView: makeNodeView("mac", [], { capabilities: ["process-control"], fingerprint: "fp-local" }),
						localNodeIdentity: { fingerprint: "fp-local" },
					})}
				/>,
			);
			const port = q<HTMLElement>("[data-highlights-process-port=':5173']", container)!;
			expect(port.getAttribute("data-tip")).toContain("Copy");
			fireEvent.click(port);
			await waitFor(() => expect(writeText).toHaveBeenCalledWith("http://192.168.1.5:5173/"));
			expect(openSpy).not.toHaveBeenCalled();

			fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
			await waitFor(() => expect(q("[data-inspector-process-url]", container)).not.toBeNull());
			const lanChip = q<HTMLElement>("[data-inspector-process-url='http://192.168.1.5:5173/']", container)!;
			expect(lanChip.getAttribute("data-inspector-process-url-action")).toBe("copy");
			expect(lanChip.getAttribute("data-tip")).toContain("Copy");
			const httpsChip = q<HTMLElement>("[data-inspector-process-url='https://preview.example.com/app']", container)!;
			expect(httpsChip.getAttribute("data-inspector-process-url-action")).toBe("open");
			expect(httpsChip.getAttribute("data-tip")).toContain("Open");
			fireEvent.click(httpsChip);
			expect(openSpy).toHaveBeenCalledWith("https://preview.example.com/app", "_blank", "noopener,noreferrer");
			fireEvent.click(lanChip);
			await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
			expect(writeText).toHaveBeenLastCalledWith("http://192.168.1.5:5173/");
		} finally {
			if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor);
			else Reflect.deleteProperty(navigator, "clipboard");
		}
	});

	it("allows opening and refreshing Logs while Stop or Restart is in flight", async () => {
		let resolveStop: ((value: AgentProcessControlResult) => void) | undefined;
		let logCalls = 0;
		const { client, calls } = processClient({
			control: (params) => {
				if (params.action === "logs") {
					logCalls += 1;
					return { ok: true, logs: `log-${logCalls}`, truncated: false, nextCursor: 0 };
				}
				if (params.action === "stop") {
					return new Promise((resolve) => {
						resolveStop = resolve;
					});
				}
				return {
					ok: true,
					process: {
						id: params.processId,
						name: "web",
						command: "pnpm dev",
						cwd: "/home/dev/repo",
						owner: "sess-insp",
						status: "running",
						kind: "service",
						urls: ["http://localhost:5173"],
						startedAt: now() - 60_000,
						restarts: 0,
						pid: 50123,
					},
				};
			},
		});
		const { container } = render(
			<FloatingHighlightsCard
				{...cardProps({
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>,
		);
		fireEvent.click(q("[data-highlights-stop-process='proc-web']", container)!);
		await waitFor(() => expect(calls.some((c) => c.action === "stop")).toBe(true));
		expect(q<HTMLButtonElement>("[data-highlights-stop-process='proc-web']", container)!.disabled).toBe(true);

		// Opening the process row while Stop is pending must still fetch logs.
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(calls.some((c) => c.action === "logs")).toBe(true));
		await waitFor(() => expect(q("[data-inspector-process-logs]", container)?.textContent).toContain("log-1"));

		// Refreshing Logs while Stop is still pending must also run.
		fireEvent.click(q("[data-inspector-process-refresh]", container)!);
		await waitFor(() => expect(calls.filter((c) => c.action === "logs")).toHaveLength(2));
		await waitFor(() => expect(q("[data-inspector-process-logs]", container)?.textContent).toContain("log-2"));

		await act(async () =>
			resolveStop?.({
				ok: true,
				process: {
					id: "proc-web",
					name: "web",
					command: "pnpm dev",
					cwd: "/home/dev/repo",
					owner: "sess-insp",
					status: "stopped",
					kind: "service",
					urls: ["http://localhost:5173"],
					startedAt: now() - 60_000,
					restarts: 0,
					pid: 50123,
				},
			}),
		);
		await waitFor(() => expect(q("[data-inspector-process-status]", container)?.textContent).toBe("stopped"));
	});

	it("keeps fetchSeq monotonic across same-card A -> B -> A switches", async () => {
		const resolvers: Array<(value: AgentProcessControlResult) => void> = [];
		const { client, calls } = processClient({
			control: (params) => {
				if (params.action === "logs") {
					return new Promise((resolve) => {
						resolvers.push(resolve);
					});
				}
				return { ok: true };
			},
		});
		const renderFor = (agentId: string) => (
			<FloatingHighlightsCard
				{...cardProps({
					agentId,
					processes: liveProcesses(),
					nodesClient: client,
					nodeView: makeNodeView("mac", [], { capabilities: ["process-control"] }),
				})}
			/>
		);
		const { container, rerender } = render(renderFor("ag-a"));
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(calls).toHaveLength(1));
		rerender(renderFor("ag-b"));
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(calls).toHaveLength(2));
		rerender(renderFor("ag-a"));
		fireEvent.click(q("[data-highlights-process='proc-web']", container)!);
		await waitFor(() => expect(calls).toHaveLength(3));
		// Resolve the new A request, then the stale original A request; only the new one may render.
		await act(async () => resolvers[2]?.({ ok: true, logs: "fresh-a", truncated: false, nextCursor: 0 }));
		await waitFor(() => expect(q("[data-inspector-process-logs]", container)?.textContent).toBe("fresh-a"));
		await act(async () => resolvers[0]?.({ ok: true, logs: "stale-a", truncated: false, nextCursor: 0 }));
		expect(q("[data-inspector-process-logs]", container)?.textContent).toBe("fresh-a");
	});

	it("dismisses a Subagent hover card with Escape inside the Sheet without closing the Sheet", () => {
		const restore = installMatchMedia((query) => query.includes("max-width: 639px"));
		vi.useFakeTimers();
		try {
			const onClose = vi.fn();
			render(
				<FloatingHighlightsCard
					{...cardProps({
						onClose,
						orchestrationState: snapshot({
							workers: [
								{
									id: "w-1",
									kind: "agent",
									role: "verifier",
									description: "Verify layout",
									status: "running",
									model: "claude-sonnet-5-5",
									updatedAt: Date.now() - 60_000,
								},
							],
						}),
					})}
				/>,
			);
			const sheet = q<HTMLElement>('[data-slot="sheet-content"]')!;
			const row = q<HTMLElement>("[data-inspector-subagent-row='worker:w-1']", sheet)!;
			fireEvent.pointerOver(row, { pointerType: "mouse", buttons: 0 });
			act(() => vi.advanceTimersByTime(330));
			expect(q("[data-inspector-subagent-hover-card]")).not.toBeNull();
			fireEvent.keyDown(sheet, { key: "Escape" });
			expect(q("[data-inspector-subagent-hover-card]")).toBeNull();
			expect(q('[data-slot="sheet-content"]')).not.toBeNull();
			expect(onClose).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			restore();
		}
	});
});

describe("NodesClient.controlAgentProcess capability gating", () => {
	it("never sends agent.process to an older node without process-control and sends it when advertised", async () => {
		const agent = makeAgent("ag-proc", { sessionId: "sess-proc" });
		const old = await connectFakeClient({ agents: [agent], capabilities: ["agent"] });
		await expect(
			old.client.controlAgentProcess("node-1", { agentId: "ag-proc", processId: "proc-web", action: "logs" }),
		).rejects.toMatchObject({ code: "unsupported" });
		expect(old.rpcCalls.some((m) => m.type === "agent.process")).toBe(false);
		old.client.dispose();

		const calls: Array<Record<string, unknown>> = [];
		const next = await connectFakeClient({
			agents: [agent],
			capabilities: ["agent", "process-control"],
			onMessage: (msg, node) => {
				if (msg.type === "agent.process") {
					calls.push(msg as unknown as Record<string, unknown>);
					reply(node, msg.id, { ok: true, logs: "tail", truncated: false, nextCursor: 0 });
					return true;
				}
				return false;
			},
		});
		expect(next.client.hasCapability("node-1", "process-control")).toBe(true);
		const result = await next.client.controlAgentProcess("node-1", {
			agentId: "ag-proc",
			processId: "proc-web",
			action: "logs",
			tailBytes: 1024,
		});
		expect(result).toMatchObject({ ok: true, logs: "tail" });
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({ type: "agent.process", agentId: "ag-proc", processId: "proc-web", action: "logs", tailBytes: 1024 });
		next.client.dispose();
	});
});
