import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentThreadState } from "../src/nodes/client";
import type { AgentAttachEntry, AgentCommand, AgentInfo, AgentUIResponse, PendingAgentUIRequest } from "../src/nodes/contract";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { agentRawSection } from "../src/nodes/workspace/inbox";
import { agentMark } from "../src/nodes/workspace/status";
import { gitCheckout } from "./support/checkouts";
import { nodeCrypto, settle } from "./support/fakeNode";
import { makeAgent as baseAgent, makeThread as baseThread, DEFAULT_HOME, makeAgentEntry, reply, replyError } from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const HOME = DEFAULT_HOME;
const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({ agentId: "ag-1", sessionId: "sess-1", rootSessionId: "sess-1", name: "Researcher", runState: "running", ...overrides });
const makeThread = (overrides: Partial<AgentThreadState> = {}) =>
	baseThread({ agentId: "ag-1", sessionId: "sess-1", runState: "running", ...overrides });
const makeEntry = (id: string, role: "user" | "assistant", text: string): AgentAttachEntry =>
	makeAgentEntry(id, role, text, { timestamp: "2026-12-01T10:00:00Z" });

const threadView = (
	agent: Partial<AgentInfo> = {},
	thread: Partial<AgentThreadState> = {},
	extra: Partial<ComponentProps<typeof AgentThreadView>> = {},
) => (
	<AgentThreadView
		node="n1"
		nodeName="mac"
		home={HOME}
		agent={makeAgent(agent)}
		thread={makeThread(thread)}
		connected
		onAttach={() => {}}
		onDetach={() => {}}
		onCommand={async () => {}}
		onRespond={async () => {}}
		onStop={async () => {}}
		{...extra}
	/>
);

const waitForEl = <T extends Element = HTMLElement>(sel: string) =>
	waitFor(() => {
		const el = document.querySelector<T>(sel);
		if (!el) throw new Error(`${sel} missing`);
		return el;
	});

describe("RFC-004 Agent inbox & status mapping", () => {
	it("maps AgentRunState and exited states to sections and pane marks", () => {
		const sections: Array<[Partial<AgentInfo>, boolean | undefined, string]> = [
			[{ runState: "waiting_approval" }, undefined, "needs"],
			[{ runState: "interrupted" }, undefined, "failed"],
			[{ runState: "hibernated", exited: { code: 1, signal: null } }, undefined, "failed"],
			[{ runState: "hibernated", exited: { code: null, signal: "SIGKILL" } }, undefined, "failed"],
			[{ runState: "hibernated", exited: { code: 0, signal: null } }, undefined, "quiet"],
			[{ runState: "running" }, undefined, "working"],
			[{ runState: "idle" }, undefined, "quiet"],
			[{ runState: "idle" }, true, "done"],
		];
		for (const [ov, unread, expected] of sections) expect(agentRawSection(makeAgent(ov), unread ? "finished" : undefined)).toBe(expected);

		const marks: Array<[Partial<AgentInfo>, string]> = [
			[{ runState: "waiting_approval" }, "waiting"],
			[{ runState: "interrupted" }, "error"],
			[{ runState: "running" }, "working"],
			[{ runState: "hibernated", exited: { code: 1, signal: null } }, "error"],
			[{ runState: "hibernated", exited: { code: 0, signal: null } }, "exited"],
			[{ runState: "idle" }, "idle"],
		];
		for (const [ov, expected] of marks) expect(agentMark(makeAgent(ov))).toBe(expected);
	});
});

describe("RFC-004 AgentThreadView: paged DAG, oversized entry_read, host_exit, native cards & live panels", () => {
	afterEach(() => vi.restoreAllMocks());

	it("renders paged DAG entries, loads earlier entries, and expands >256 KiB oversized entry stubs via agent.entry_read", async () => {
		const loadMore = vi.fn(async () => {});
		const readEntry = vi.fn(async () => "Full reassembled 300 KiB entry payload");
		const entries: AgentAttachEntry[] = [
			makeEntry("e-1", "user", "Check the build logs"),
			{ type: "message", id: "e-big", parentId: "e-1", oversized: true, byteLength: 310_000, preview: "Truncated log preview..." },
		];
		const { rerender } = render(
			threadView(
				{ runState: "idle" },
				{ entries, hasMoreBefore: true, runState: "idle" },
				{ onLoadMore: loadMore, onReadEntry: readEntry },
			),
		);

		expect(screen.getByText("Check the build logs")).toBeTruthy();
		fireEvent.click(document.querySelector("[data-agent-load-more]")!);
		await waitFor(() => expect(loadMore).toHaveBeenCalledWith("ag-1", "e-1"));

		expect(document.querySelector("[data-oversized-entry='e-big']")).not.toBeNull();
		fireEvent.click(document.querySelector("[data-load-oversized='e-big']")!);
		await waitFor(() => expect(readEntry).toHaveBeenCalledWith("ag-1", "e-big"));
		rerender(
			threadView(
				{ runState: "idle" },
				{ entries, hasMoreBefore: true, runState: "idle", loadedEntries: { "e-big": "Full reassembled 300 KiB entry payload" } },
				{ onLoadMore: loadMore, onReadEntry: readEntry },
			),
		);
		expect(await screen.findByText("Full reassembled 300 KiB entry payload")).toBeTruthy();
	});

	it("shows user prompt immediately at 0ms with waking/thinking status, deduplicates on persisted echo, rolls back on error, and skips slash commands", async () => {
		let resolveFirst: (() => void) | undefined;
		let rejectSecond: ((err: Error) => void) | undefined;
		let callCount = 0;
		const onCommand = vi.fn(() => {
			callCount += 1;
			if (callCount === 1)
				return new Promise<void>((res) => {
					resolveFirst = res;
				});
			if (callCount === 2)
				return new Promise<void>((_res, rej) => {
					rejectSecond = rej;
				});
			return Promise.resolve();
		});

		const { rerender } = render(threadView({ runState: "hibernated" }, { runState: "hibernated", entries: [] }, { onCommand }));
		expect(document.querySelector("[data-agent-empty]")).not.toBeNull();

		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(textarea, { target: { value: "Explain this codebase" } });
		fireEvent.keyDown(textarea, { key: "Enter" });

		const optimistic = document.querySelector("[data-agent-optimistic-prompt]");
		expect(optimistic?.textContent).toContain("Explain this codebase");
		expect(document.querySelector("[data-agent-empty]")).toBeNull();
		expect(document.querySelector("[data-agent-pending-status]")?.textContent).toContain("Waking agent…");
		expect(onCommand).toHaveBeenCalledWith("ag-1", { type: "prompt", message: "Explain this codebase" });

		await act(async () => {
			resolveFirst?.();
		});
		rerender(
			threadView(
				{ runState: "running" },
				{ runState: "running", entries: [makeEntry("u-1", "user", "Explain this codebase")] },
				{ onCommand },
			),
		);
		expect(document.querySelectorAll("[data-agent-user-prompt]")).toHaveLength(1);
		expect(document.querySelector("[data-agent-optimistic-prompt]")).toBeNull();
		expect(document.querySelector("[data-agent-pending-status]")).toBeNull();

		rerender(
			threadView({ runState: "idle" }, { runState: "idle", entries: [makeEntry("u-1", "user", "Explain this codebase")] }, { onCommand }),
		);
		fireEvent.change(textarea, { target: { value: "Will fail" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(document.querySelector("[data-agent-optimistic-prompt]")?.textContent).toContain("Will fail");
		expect(document.querySelector("[data-agent-pending-status]")?.textContent).toContain("Thinking…");

		await act(async () => {
			rejectSecond?.(new Error("RPC offline"));
		});
		await waitFor(() => {
			expect(document.querySelector("[data-agent-optimistic-prompt]")).toBeNull();
			expect(document.querySelector("[data-agent-command-error]")?.textContent).toContain("RPC offline");
		});

		fireEvent.change(textarea, { target: { value: "/compact" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(document.querySelector("[data-agent-optimistic-prompt]")).toBeNull();
		expect(onCommand).toHaveBeenLastCalledWith("ag-1", { type: "prompt", message: "/compact" });
	});

	it("renders 680px chat-measure 15px reading prose while preserving compact 13px sidebar density", () => {
		const entries = [
			makeEntry("e-u1", "user", "Compare typography"),
			makeEntry("e-a1", "assistant", "Pika uses clean reading typography."),
		];
		const { rerender } = render(threadView({ runState: "idle" }, { runState: "idle", entries }));
		expect(document.querySelector<HTMLElement>("[data-agent-stream] > div")!.className).toContain("max-w-chat");
		const fullAssistant = document.querySelector<HTMLElement>("[data-agent-assistant]")!;
		// 15px on lines of 26px, by the name of the scale.
		expect(fullAssistant.className).toContain("text-read");
		expect(fullAssistant.className).not.toMatch(/leading-|text-\[/);

		rerender(threadView({ runState: "idle" }, { runState: "idle", entries }, { compact: true }));
		const compactAssistant = document.querySelector<HTMLElement>("[data-agent-assistant]")!;
		// 13px on lines of 22px, by the name of the scale.
		expect(compactAssistant.className).toContain("text-talk");
		expect(compactAssistant.className).not.toMatch(/leading-|text-\[/);
	});

	it("shows host_exit interrupted recovery banner with explicit Continue (never auto-replaying)", async () => {
		const onCommand = vi.fn(async () => {});
		render(
			threadView(
				{ runState: "interrupted" },
				{ runState: "interrupted", hostExit: { code: 137, signal: "SIGKILL", lostRun: true } },
				{ onCommand },
			),
		);
		const banner = document.querySelector("[data-agent-interrupted]")!;
		expect(banner.textContent).toContain("SIGKILL");
		expect(onCommand).not.toHaveBeenCalled();

		fireEvent.click(document.querySelector("[data-agent-continue]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledWith("ag-1", expect.objectContaining({ type: "prompt" })));
	});

	it("says that a restart cut the agent off, when and at what, and goes on only with Continue", async () => {
		const onCommand = vi.fn(async () => {});
		const at = new Date(2026, 11, 1, 14, 32).getTime();
		const { rerender } = render(
			threadView(
				{ runState: "interrupted", interruptedByRestart: { at, doing: "Waiting for your approval: Proceed?" } },
				{ runState: "interrupted" },
				{ onCommand },
			),
		);
		const banner = document.querySelector("[data-agent-interrupted]")!;
		expect(banner.textContent).toContain("Interrupted by a restart");
		expect(banner.textContent).toContain(
			"Stopped Dec 1, 2026, 02:32 PM. Last step: Waiting for your approval: Proceed? A tool call that was open is not run again by itself.",
		);
		expect(banner.textContent).not.toContain("exited unexpectedly");
		expect(onCommand).not.toHaveBeenCalled();
		fireEvent.click(document.querySelector("[data-agent-continue]")!);
		await waitFor(() => expect(onCommand).toHaveBeenCalledWith("ag-1", { type: "prompt", message: "Continue" }));

		// An older node sends no more than the state.
		rerender(threadView({ runState: "interrupted" }, { runState: "interrupted" }, { onCommand }));
		expect(document.querySelector("[data-agent-interrupted]")!.textContent).toContain("Agent worker exited unexpectedly (interrupted)");
		expect(document.querySelector("[data-agent-continue]")).not.toBeNull();
	});

	it("renders native React cards for diff_review, findings_picker, and herder_review and sends structured responses via agent.respond", async () => {
		const responses: Array<{ agentId: string; requestId: string; response: AgentUIResponse }> = [];
		const requests: PendingAgentUIRequest[] = [
			{
				id: "req-diff",
				method: "diff_review",
				title: "Review Auth Patch",
				createdAt: 1,
				payload: {
					path: "src/auth.ts",
					before: "const ok = true;",
					after: "const ok = verifyToken();",
					diff: "@@ -1 +1 @@\n-const ok = true;\n+const ok = verifyToken();",
				},
			},
			{
				id: "req-findings",
				method: "findings_picker",
				title: "Select Findings to Fix",
				createdAt: 2,
				payload: {
					findings: [
						{ id: "f1", title: "SQL injection", summary: "Parameterize SQL query", risk: "high" },
						{ id: "f2", title: "Unused var", summary: "Remove dead binding", risk: "low" },
					],
				},
			},
			{
				id: "req-herder",
				method: "herder_review",
				title: "Approve Herder Run",
				createdAt: 3,
				payload: { summary: "3 tasks completed cleanly", kind: "delivery" },
			},
		];
		render(
			threadView(
				{ runState: "waiting_approval", pendingRequests: requests },
				{ runState: "waiting_approval" },
				{
					onRespond: async (agentId, requestId, response) => {
						responses.push({ agentId, requestId, response });
					},
				},
			),
		);

		const diffCard = document.querySelector<HTMLElement>("[data-agent-approval='req-diff']")!;
		expect(diffCard.textContent).toContain("src/auth.ts");
		fireEvent.click(diffCard.querySelector("[data-diff-approve]")!);

		const findingsCard = document.querySelector<HTMLElement>("[data-agent-approval='req-findings']")!;
		fireEvent.click(findingsCard.querySelector("[data-finding-checkbox='f1']")!);
		fireEvent.click(findingsCard.querySelector("[data-findings-submit]")!);

		const herderCard = document.querySelector<HTMLElement>("[data-agent-approval='req-herder']")!;
		fireEvent.click(herderCard.querySelector("[data-herder-approve]")!);

		await waitFor(() => expect(responses).toHaveLength(3));
		expect(responses).toEqual([
			{ agentId: "ag-1", requestId: "req-diff", response: expect.objectContaining({ choice: "approve" }) },
			{ agentId: "ag-1", requestId: "req-findings", response: expect.objectContaining({ selected: ["f2"] }) },
			{ agentId: "ag-1", requestId: "req-herder", response: expect.objectContaining({ choice: "approve" }) },
		]);
	});

	it("renders live Subagents, Herder progress, and Processes inside docked Inspector rail and keeps Changes single-homed without a composer diff bar", () => {
		const changesProps = { changedFileItems: [{ path: "src/app.ts", insertions: 10, deletions: 2 }] };
		const { rerender } = render(
			threadView(
				{ runState: "running" },
				{
					orchestrationState: {
						version: 1,
						sessionId: "sess-1",
						updatedAt: 1,
						swarmActive: false,
						board: { version: 1, sessionId: "sess-1", updatedAt: 1, cards: [] },
						workers: [{ id: "sub-1", kind: "agent", role: "verifier", status: "running", description: "Running tests" }],
						herderRuns: [
							{
								runId: "run-7",
								title: "run-7",
								status: "running",
								running: true,
								launchActive: false,
								completedSteps: 2,
								totalSteps: 5,
								steps: [],
							},
						],
						councils: [],
					},
					processes: [{ id: "proc-1", command: "pnpm test", status: "running", pid: 4242 }],
				},
				{ ...changesProps, highlightsOpen: true },
			),
		);

		expect(document.querySelector("[data-agent-live-panels]")).toBeNull();
		const card = document.querySelector("[data-floating-highlights]")!;
		expect(card.querySelector('[data-highlights-section="overview"]')).toBeNull();
		for (const text of ["Subagents", "Running tests", "Processes", "run-7", "pnpm test"])
			expect(card.textContent).toContain(text);
		// Changes stays collapsed on the overview and opens its file list in-card.
		expect(card.querySelector('[data-highlights-file="src/app.ts"]')).toBeNull();
		fireEvent.click(card.querySelector<HTMLButtonElement>('[data-highlights-summary="changes"]')!);
		expect(card.querySelector('[data-highlights-file="src/app.ts"]')).not.toBeNull();
		expect(document.querySelector("[data-composer-review-changes]")).toBeNull();
		expect(document.querySelector("[data-composer-diff-bar]")).toBeNull();

		rerender(threadView({ runState: "running" }, {}, { ...changesProps, highlightsOpen: false }));
		expect(document.querySelector("[data-floating-highlights]")).toBeNull();
		expect(document.querySelector("[data-composer-review-changes]")).toBeNull();
		expect(document.querySelector("[data-composer-diff-bar]")).toBeNull();
	});

	it("supports agent.command types via composer and session controls", async () => {
		const commands: AgentCommand[] = [];
		render(
			threadView(
				{ runState: "idle" },
				{ entries: [makeEntry("e-1", "user", "hi")], runState: "idle" },
				{
					onCommand: async (_id, cmd) => {
						commands.push(cmd);
					},
				},
			),
		);

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!, { target: { value: "Hello agent" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(commands).toContainEqual({ type: "prompt", message: "Hello agent" }));

		fireEvent.click(document.querySelector("[data-agent-overflow-menu]")!);
		fireEvent.click(await waitForEl("[data-agent-compact]"));
		fireEvent.click(document.querySelector("[data-agent-overflow-menu]")!);
		fireEvent.click(await waitForEl("[data-agent-new-session]"));
		fireEvent.click(document.querySelector("[data-thinking-picker]")!);
		fireEvent.click(await waitForEl("[data-thinking-option='high']"));

		await waitFor(() => {
			expect(commands).toContainEqual({ type: "compact" });
			expect(commands).toContainEqual({ type: "new_session", parentSession: "sess-1" });
			expect(commands).toContainEqual({ type: "set_thinking_level", level: "high" });
		});
	});

	it("omits internal header bar when hideHeader is true while keeping data-agent-status on container", () => {
		render(threadView({ runState: "idle" }, { runState: "idle" }, { hideHeader: true, onOpenBrowser: () => {}, onOpenShell: () => {} }));
		const threadEl = document.querySelector("[data-agent-thread='ag-1']")!;
		expect(threadEl.getAttribute("data-agent-status")).toBe("idle");
		for (const sel of ["header", "[data-open-browser-tab]", "[data-open-shell-tab]", "[data-agent-overflow-menu]"]) {
			expect(threadEl.querySelector(sel)).toBeNull();
		}
	});

	it("renders empty prompt hint when entries contain only invisible metadata and updates model capsule optimistically", async () => {
		let rejectCmd: ((err: Error) => void) | undefined;
		const onCommand = vi.fn(
			() =>
				new Promise<void>((_res, rej) => {
					rejectCmd = rej;
				}),
		);
		const providers = [
			{
				providerId: "anthropic",
				name: "Anthropic",
				configured: true,
				models: [
					{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, contextWindow: 200_000 },
					{ id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: true, contextWindow: 200_000 },
				],
			},
		];
		const metaEntries: AgentAttachEntry[] = [
			{ id: "m1", parentId: null, type: "model_change", provider: "anthropic", modelId: "claude-sonnet-5-5" },
			{ id: "c1", parentId: "m1", type: "custom", customType: "pi-extensions.timing", data: { ms: 10 } },
		];
		const { rerender } = render(
			threadView(
				{ runState: "idle", provider: "anthropic", model: "claude-sonnet-5-5" },
				{ runState: "idle", entries: metaEntries },
				{ providers, onCommand },
			),
		);
		expect(document.querySelector("[data-agent-empty]")).not.toBeNull();

		const trigger = document.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Claude Sonnet 5.5");
		fireEvent.click(trigger);
		fireEvent.click(await waitForEl("[data-model-row='anthropic/claude-opus-5-5']"));
		expect(onCommand).toHaveBeenCalledWith("ag-1", { type: "set_model", provider: "anthropic", modelId: "claude-opus-5-5" });

		rerender(
			threadView(
				{ runState: "idle", provider: "anthropic", model: "claude-opus-5-5" },
				{ runState: "idle" },
				{
					providers,
					onCommand,
					mutationMeta: { pendingLanes: new Set(["agent:ag-1:model"]), stoppingTasks: new Map(), inFlightRequestIds: new Set() },
				},
			),
		);
		expect(trigger.textContent).toContain("Claude Opus 5.5");
		expect(trigger.getAttribute("data-model-switching")).toBe("true");

		await act(async () => {
			rejectCmd!(new Error("model unavailable"));
		});
		rerender(
			threadView({ runState: "idle", provider: "anthropic", model: "claude-sonnet-5-5" }, { runState: "idle" }, { providers, onCommand }),
		);
		await waitFor(() => expect(trigger.getAttribute("data-model-switching")).toBeNull());
		expect(trigger.textContent).toContain("Claude Sonnet 5.5");
		expect(document.querySelector("[data-agent-command-error]")?.textContent).toContain("model unavailable");
	});
});

describe("RFC-004 Workspace integration: resume origin_unavailable & owner-first delete", () => {
	it("surfaces origin_unavailable cleanly on ?resume= deep link with E2E Request.id", async () => {
		const { client, view } = await mountWorkspacePage({
			capabilities: ["terminal", "files", "agent"],
			initialPath: "/workspace/n1?resume=sess-missing-42",
			onMessage: (msg, node) => {
				if (msg.type === "agent.resume") {
					replyError(node, msg.id, "origin_unavailable", "Session file missing on disk");
					return true;
				}
			},
		});
		await waitFor(() => expect(screen.getByText(/Origin unavailable/i)).toBeTruthy());
		expect(document.querySelector("[data-error-request-id]")).not.toBeNull();
		view.unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("performs owner-first DELETE /api/v1/sessions/:id before sending agent.delete", async () => {
		const repo = gitCheckout("c1", `${HOME}/repo`);
		const agent = makeAgent({
			agentId: "ag-del",
			sessionId: "sess-del",
			name: "To Delete",
			checkoutId: repo.id,
			worktreePath: `${HOME}/repo`,
		});
		const order: string[] = [];

		const { client, view } = await mountWorkspacePage({
			checkouts: [repo],
			agents: [agent],
			capabilities: ["terminal", "files", "agent"],
			initialPath: "/workspace/n1/agent:ag-del",
			onMessage: (msg, node) => {
				if (msg.type === "agent.delete") {
					order.push("agent.delete");
					reply(node, msg.id, { deleted: true });
					return true;
				}
			},
			fetchOverride: (url, init) => {
				if (url.includes("/api/v1/sessions/sess-del") && init?.method === "DELETE") {
					order.push("http.delete");
					return new Response(null, { status: 204 });
				}
				return undefined;
			},
		});

		const overflowBtn = await waitForEl<HTMLButtonElement>("[data-workspace-bar] [data-agent-overflow-menu]");
		const threadEl = document.querySelector("[data-agent-thread='ag-del']")!;
		expect(threadEl.getAttribute("data-agent-status")).toBe("running");
		expect(threadEl.querySelector("header")).toBeNull();
		expect(document.querySelector("[data-workspace-header]")).toBeNull();
		expect(document.querySelector("[data-tab-strip]")).toBeNull();
		expect(document.querySelector("[data-workspace-bar] [data-agent-header-status='running']")?.textContent).toContain("Working");

		fireEvent.click(overflowBtn);
		const delBtn = await waitForEl("[data-agent-delete]");
		expect(document.querySelector("[data-open-browser-tab]")).not.toBeNull();
		expect(document.querySelector("[data-open-shell-tab]")).not.toBeNull();
		fireEvent.click(delBtn);
		fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete session" }));

		await waitFor(() => expect(order).toEqual(["http.delete", "agent.delete"]));
		view.unmount();
		client.dispose();
		await act(() => settle(10));
	});
});
