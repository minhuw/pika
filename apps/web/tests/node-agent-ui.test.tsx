import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NodesClient, type AgentThreadState } from "../src/nodes/client";
import type { AgentAttachEntry, AgentCommand, AgentInfo, AgentUIResponse, ClientMessage, NodeMessage, PendingAgentUIRequest } from "../src/nodes/contract";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { agentMark } from "../src/nodes/workspace/status";
import { agentRawSection } from "../src/nodes/workspace/inbox";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const HOME = "/home/me";

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-1",
		sessionId: "sess-1",
		rootSessionId: "sess-1",
		name: "Researcher",
		cwd: `${HOME}/repo`,
		runState: "running",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeThread(overrides: Partial<AgentThreadState> = {}): AgentThreadState {
	return {
		agentId: "ag-1",
		attached: true,
		sessionId: "sess-1",
		leafId: null,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		generation: 1,
		runState: "running",
		streamingMessages: [],
		bashExecutions: [],
		herderRuns: {},
		processes: [],
		loadedEntries: {},
		notices: [],
		...overrides,
	};
}

function makeEntry(id: string, role: "user" | "assistant", text: string): AgentAttachEntry {
	return {
		type: "message",
		id,
		timestamp: "2026-12-01T10:00:00Z",
		message: {
			role,
			content: [{ type: "text", text }],
		},
	};
}

describe("RFC-004 Agent inbox & status mapping", () => {
	it("maps AgentRunState and exited states to sections and pane marks", () => {
		expect(agentRawSection(makeAgent({ runState: "waiting_approval" }))).toBe("needs");
		expect(agentRawSection(makeAgent({ runState: "interrupted" }))).toBe("failed");
		expect(agentRawSection(makeAgent({ runState: "hibernated", exited: { code: 1, signal: null } }))).toBe("failed");
		expect(agentRawSection(makeAgent({ runState: "hibernated", exited: { code: null, signal: "SIGKILL" } }))).toBe("failed");
		expect(agentRawSection(makeAgent({ runState: "hibernated", exited: { code: 0, signal: null } }))).toBe("quiet");
		expect(agentRawSection(makeAgent({ runState: "running" }))).toBe("working");
		expect(agentRawSection(makeAgent({ runState: "idle" }))).toBe("quiet");
		expect(agentRawSection(makeAgent({ runState: "idle" }), true)).toBe("done");

		expect(agentMark(makeAgent({ runState: "waiting_approval" }))).toBe("waiting");
		expect(agentMark(makeAgent({ runState: "interrupted" }))).toBe("error");
		expect(agentMark(makeAgent({ runState: "running" }))).toBe("working");
		expect(agentMark(makeAgent({ runState: "hibernated", exited: { code: 1, signal: null } }))).toBe("error");
		expect(agentMark(makeAgent({ runState: "hibernated", exited: { code: 0, signal: null } }))).toBe("exited");
		expect(agentMark(makeAgent({ runState: "idle" }))).toBe("idle");
	});
});

describe("RFC-004 AgentThreadView: paged DAG, oversized entry_read, host_exit, native cards & live panels", () => {
	afterEach(() => vi.restoreAllMocks());

	it("renders paged DAG entries, loads earlier entries, and expands >256 KiB oversized entry stubs via agent.entry_read", async () => {
		const loadMore = vi.fn(async () => {});
		const readEntry = vi.fn(async () => "Full reassembled 300 KiB entry payload");
		const entries: AgentAttachEntry[] = [
			makeEntry("e-1", "user", "Check the build logs"),
			{
				type: "message",
				id: "e-big",
				parentId: "e-1",
				oversized: true,
				byteLength: 310_000,
				preview: "Truncated log preview...",
			},
		];
		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ entries, hasMoreBefore: true, runState: "idle" })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onLoadMore={loadMore}
				onReadEntry={readEntry}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		expect(screen.getByText("Check the build logs")).toBeTruthy();
		fireEvent.click(document.querySelector("[data-agent-load-more]")!);
		await waitFor(() => expect(loadMore).toHaveBeenCalledWith("ag-1", "e-1"));

		expect(document.querySelector("[data-oversized-entry='e-big']")).not.toBeNull();
		fireEvent.click(document.querySelector("[data-load-oversized='e-big']")!);
		await waitFor(() => expect(readEntry).toHaveBeenCalledWith("ag-1", "e-big"));
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({
					entries,
					hasMoreBefore: true,
					runState: "idle",
					loadedEntries: { "e-big": "Full reassembled 300 KiB entry payload" },
				})}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onLoadMore={loadMore}
				onReadEntry={readEntry}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(await screen.findByText("Full reassembled 300 KiB entry payload")).toBeTruthy();
	});

	it("shows user prompt immediately at 0ms with waking/thinking status, deduplicates on persisted echo, rolls back on error, and skips slash commands", async () => {
		let resolveFirst: (() => void) | undefined;
		let rejectSecond: ((err: Error) => void) | undefined;
		let callCount = 0;
		const onCommand = vi.fn((_agentId: string, _cmd: AgentCommand) => {
			callCount += 1;
			if (callCount === 1) {
				return new Promise<void>((resolve) => {
					resolveFirst = resolve;
				});
			}
			if (callCount === 2) {
				return new Promise<void>((_resolve, reject) => {
					rejectSecond = reject;
				});
			}
			return Promise.resolve();
		});

		const renderThread = (agentOverrides: Partial<AgentInfo>, threadOverrides: Partial<AgentThreadState>) => (
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent(agentOverrides)}
				thread={makeThread(threadOverrides)}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>
		);

		const { rerender } = render(renderThread({ runState: "hibernated" }, { runState: "hibernated", entries: [] }));
		expect(document.querySelector("[data-agent-empty]")).not.toBeNull();

		// 1. Submitting a prompt on a hibernated session renders immediately at 0ms before onCommand resolves.
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(textarea, { target: { value: "Explain this codebase" } });
		fireEvent.keyDown(textarea, { key: "Enter" });

		const optimistic = document.querySelector("[data-agent-optimistic-prompt]");
		expect(optimistic).not.toBeNull();
		expect(optimistic?.textContent).toContain("Explain this codebase");
		expect(document.querySelector("[data-agent-empty]")).toBeNull();
		expect(document.querySelector("[data-agent-pending-status]")?.textContent).toContain("Waking agent…");
		expect(onCommand).toHaveBeenCalledWith("ag-1", { type: "prompt", message: "Explain this codebase" });

		// 2. When the persisted user entry arrives, the optimistic bubble deduplicates seamlessly (single bubble in DOM).
		await act(async () => {
			resolveFirst?.();
		});
		rerender(
			renderThread(
				{ runState: "running" },
				{ runState: "running", entries: [makeEntry("u-1", "user", "Explain this codebase")] },
			),
		);
		expect(document.querySelectorAll("[data-agent-user-prompt]")).toHaveLength(1);
		expect(document.querySelector("[data-agent-optimistic-prompt]")).toBeNull();
		expect(document.querySelector("[data-agent-pending-status]")).toBeNull();

		// 3. On idle session, failure rolls back the optimistic prompt and surfaces commandError.
		rerender(
			renderThread(
				{ runState: "idle" },
				{ runState: "idle", entries: [makeEntry("u-1", "user", "Explain this codebase")] },
			),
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

		// 4. Slash commands do NOT render a fake user chat bubble.
		fireEvent.change(textarea, { target: { value: "/compact" } });
		fireEvent.keyDown(textarea, { key: "Enter" });
		expect(document.querySelector("[data-agent-optimistic-prompt]")).toBeNull();
		expect(onCommand).toHaveBeenLastCalledWith("ag-1", { type: "prompt", message: "/compact" });
	});

	it("renders full-width 15px reading prose aligned to 780px while preserving compact 13.5px sidebar density", () => {
		const entries: AgentAttachEntry[] = [
			makeEntry("e-u1", "user", "Compare typography"),
			makeEntry("e-a1", "assistant", "Pika uses clean reading typography."),
		];
		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ runState: "idle", entries })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const fullColumn = document.querySelector<HTMLElement>("[data-agent-stream] > div")!;
		expect(fullColumn.className).toContain("max-w-[780px]");
		const fullAssistant = document.querySelector<HTMLElement>("[data-agent-assistant]")!;
		expect(fullAssistant.className).toContain("text-[14px]");
		expect(fullAssistant.className).toContain("leading-[1.58]");

		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ runState: "idle", entries })}
				connected
				compact
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const compactAssistant = document.querySelector<HTMLElement>("[data-agent-assistant]")!;
		expect(compactAssistant.className).toContain("text-[13px]");
		expect(compactAssistant.className).toContain("leading-[1.52]");
	});

	it("shows host_exit interrupted recovery banner with explicit Continue (never auto-replaying)", async () => {
		const onCommand = vi.fn(async () => {});
		render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "interrupted" })}
				thread={makeThread({
					runState: "interrupted",
					hostExit: { code: 137, signal: "SIGKILL", lostRun: true },
				})}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const banner = document.querySelector("[data-agent-interrupted]")!;
		expect(banner).not.toBeNull();
		expect(banner.textContent).toContain("SIGKILL");
		// Never auto-replayed on mount!
		expect(onCommand).not.toHaveBeenCalled();

		fireEvent.click(document.querySelector("[data-agent-continue]")!);
		await waitFor(() =>
			expect(onCommand).toHaveBeenCalledWith("ag-1", expect.objectContaining({ type: "prompt" })),
		);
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
				payload: {
					summary: "3 tasks completed cleanly",
					kind: "delivery",
				},
			},
		];

		render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "waiting_approval", pendingRequests: requests })}
				thread={makeThread({ runState: "waiting_approval" })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async (agentId, requestId, response) => {
					responses.push({ agentId, requestId, response });
				}}
				onStop={async () => {}}
			/>,
		);

		// 1. diff_review card
		const diffCard = document.querySelector("[data-agent-approval='req-diff']") as HTMLElement;
		expect(diffCard).not.toBeNull();
		expect(diffCard.textContent).toContain("src/auth.ts");
		fireEvent.click(diffCard.querySelector("[data-diff-approve]")!);

		// 2. findings_picker card
		const findingsCard = document.querySelector("[data-agent-approval='req-findings']") as HTMLElement;
		expect(findingsCard).not.toBeNull();
		fireEvent.click(findingsCard.querySelector("[data-finding-checkbox='f1']")!);
		fireEvent.click(findingsCard.querySelector("[data-findings-submit]")!);

		// 3. herder_review card
		const herderCard = document.querySelector("[data-agent-approval='req-herder']") as HTMLElement;
		expect(herderCard).not.toBeNull();
		fireEvent.click(herderCard.querySelector("[data-herder-approve]")!);

		await waitFor(() => expect(responses).toHaveLength(3));
		expect(responses[0]).toEqual({
			agentId: "ag-1",
			requestId: "req-diff",
			response: expect.objectContaining({ choice: "approve" }),
		});
		expect(responses[1]).toEqual({
			agentId: "ag-1",
			requestId: "req-findings",
			response: expect.objectContaining({ selected: ["f2"] }),
		});
		expect(responses[2]).toEqual({
			agentId: "ag-1",
			requestId: "req-herder",
			response: expect.objectContaining({ choice: "approve" }),
		});
	});

	it("renders live Subagents, Herder progress, and Processes inside docked Inspector rail and avoids duplicating Changes bar", () => {
		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "running" })}
				thread={makeThread({
					subagentsTelemetry: { children: [{ sessionId: "sub-1", agentType: "verifier", status: "running", description: "Running tests" }] },
					herderRuns: { "run-7": { runId: "run-7", status: "running", completedSteps: 2, totalSteps: 5 } },
					processes: [{ id: "proc-1", command: "pnpm test", status: "running", pid: 4242 }],
				})}
				changedFiles={{ count: 1, added: 10, removed: 2 }}
				changedFileItems={[{ path: "src/app.ts", insertions: 10, deletions: 2 }]}
				highlightsOpen
				onReviewChanges={() => {}}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		expect(document.querySelector("[data-agent-live-panels]")).toBeNull();
		const card = document.querySelector("[data-floating-highlights]")!;
		expect(card).not.toBeNull();
		expect(card.querySelector('[data-highlights-section="overview"]')).toBeNull();
		expect(card.textContent).toContain("Subagents");
		expect(card.textContent).toContain("Running tests");
		expect(card.textContent).toContain("running");
		expect(card.textContent).toContain("Tasks");
		expect(card.textContent).toContain("run-7");
		expect(card.textContent).toContain("2/5");
		expect(card.textContent).toContain("pnpm test");
		expect(card.querySelector('[data-highlights-file="src/app.ts"]')).not.toBeNull();
		// When Inspector is open, ComposerDock does not duplicate ChangesReviewBar.
		expect(document.querySelector("[data-composer-review-changes]")).toBeNull();

		// When Inspector is closed (default), ChangesReviewBar appears in ComposerDock.
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "running" })}
				thread={makeThread({})}
				changedFiles={{ count: 1, added: 10, removed: 2 }}
				changedFileItems={[{ path: "src/app.ts", insertions: 10, deletions: 2 }]}
				highlightsOpen={false}
				onReviewChanges={() => {}}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(document.querySelector("[data-floating-highlights]")).toBeNull();
		expect(document.querySelector("[data-composer-review-changes]")).not.toBeNull();
	});

	it("supports agent.command types via composer and session controls", async () => {
		const commands: AgentCommand[] = [];
		render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ entries: [makeEntry("e-1", "user", "hi")], runState: "idle" })}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async (_id, cmd) => {
					commands.push(cmd);
				}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const input = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(input, { target: { value: "Hello agent" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);
		await waitFor(() => expect(commands).toContainEqual({ type: "prompt", message: "Hello agent" }));

		// Compact & New Session live inside the single header overflow menu (`⋯`).
		fireEvent.click(document.querySelector("[data-agent-overflow-menu]")!);
		fireEvent.click(await waitFor(() => {
			const item = document.querySelector("[data-agent-compact]");
			if (!item) throw new Error("compact menu item not open");
			return item;
		}));

		fireEvent.click(document.querySelector("[data-agent-overflow-menu]")!);
		fireEvent.click(await waitFor(() => {
			const item = document.querySelector("[data-agent-new-session]");
			if (!item) throw new Error("new session menu item not open");
			return item;
		}));

		// Thinking effort lives in ComposerDock's ThinkingEffortPicker.
		fireEvent.click(document.querySelector("[data-thinking-picker]")!);
		fireEvent.click(await waitFor(() => {
			const item = document.querySelector("[data-thinking-option='high']");
			if (!item) throw new Error("thinking menu item not open");
			return item;
		}));

		await waitFor(() => {
			expect(commands).toContainEqual({ type: "compact" });
			expect(commands).toContainEqual({ type: "new_session", parentSession: "sess-1" });
			expect(commands).toContainEqual({ type: "set_thinking_level", level: "high" });
		});
	});

	it("omits internal header bar when hideHeader is true while keeping data-agent-status on container", () => {
		render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle" })}
				thread={makeThread({ runState: "idle" })}
				connected
				hideHeader
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
				onOpenBrowser={() => {}}
				onOpenShell={() => {}}
			/>,
		);

		const threadEl = document.querySelector("[data-agent-thread='ag-1']")!;
		expect(threadEl).not.toBeNull();
		expect(threadEl.getAttribute("data-agent-status")).toBe("idle");
		expect(threadEl.querySelector("header")).toBeNull();
		expect(threadEl.querySelector("[data-open-browser-tab]")).toBeNull();
		expect(threadEl.querySelector("[data-open-shell-tab]")).toBeNull();
		expect(threadEl.querySelector("[data-agent-overflow-menu]")).toBeNull();
	});

	it("renders empty prompt hint when entries contain only invisible metadata and updates model capsule optimistically", async () => {
		let resolveCmd: (() => void) | undefined;
		let rejectCmd: ((err: Error) => void) | undefined;
		const onCommand = vi.fn(
			() =>
				new Promise<void>((res, rej) => {
					resolveCmd = res;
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
		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle", provider: "anthropic", model: "claude-sonnet-5-5" })}
				thread={makeThread({
					runState: "idle",
					entries: [
						{ id: "m1", parentId: null, type: "model_change", provider: "anthropic", modelId: "claude-sonnet-5-5" },
						{ id: "c1", parentId: "m1", type: "custom", customType: "pi-extensions.timing", data: { ms: 10 } },
					],
				})}
				providers={providers}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		// Non-visible metadata entries must not produce a blank transcript without the empty-state hint.
		expect(document.querySelector("[data-agent-empty]")).not.toBeNull();

		// Switching model dispatches set_model and reflects ledger-projected model + mutationMeta switching state.
		const trigger = document.querySelector<HTMLButtonElement>("[data-model-picker-trigger]")!;
		expect(trigger.textContent).toContain("Claude Sonnet 5.5");
		fireEvent.click(trigger);
		const opusOption = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-model-row='anthropic/claude-opus-5-5']");
			expect(el).not.toBeNull();
			return el!;
		});
		fireEvent.click(opusOption);

		expect(onCommand).toHaveBeenCalledWith("ag-1", {
			type: "set_model",
			provider: "anthropic",
			modelId: "claude-opus-5-5",
		});

		// Simulate NodesClient OptimisticLedger 0ms projection + pending lane metadata.
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle", provider: "anthropic", model: "claude-opus-5-5" })}
				thread={makeThread({ runState: "idle" })}
				mutationMeta={{
					pendingLanes: new Set(["agent:ag-1:model"]),
					stoppingTasks: new Map(),
					inFlightRequestIds: new Set(),
				}}
				providers={providers}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		expect(trigger.textContent).toContain("Claude Opus 5.5");
		expect(trigger.getAttribute("data-model-switching")).toBe("true");

		// Rejecting the RPC surfaces the error and ledger rollback restores the authoritative model.
		await act(async () => {
			rejectCmd!(new Error("model unavailable"));
		});
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				agent={makeAgent({ runState: "idle", provider: "anthropic", model: "claude-sonnet-5-5" })}
				thread={makeThread({ runState: "idle" })}
				providers={providers}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		await waitFor(() => expect(trigger.getAttribute("data-model-switching")).toBeNull());
		expect(trigger.textContent).toContain("Claude Sonnet 5.5");
		expect(document.querySelector("[data-agent-command-error]")?.textContent).toContain("model unavailable");
		void resolveCmd;
	});
});

describe("RFC-004 Workspace integration: resume origin_unavailable & owner-first delete", () => {
	it("surfaces origin_unavailable cleanly on ?resume= deep link with E2E Request.id", async () => {
		const fake = await FakeNode.create("n1");
		const repo = gitCheckout("c1", `${HOME}/repo`);
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), home: HOME, capabilities: [...baseWelcome().capabilities, "agent", "checkouts"] });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (message: ClientMessage, node: FakeNode) => {
			if ("id" in message) {
				if (message.type === "term.list") return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
				if (message.type === "checkouts.list") return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
				if (message.type === "agent.list") return void node.send({ type: "reply", id: message.id, result: { agents: [] } } as NodeMessage);
				if (message.type === "agent.resume") {
					return void node.send({
						type: "reply",
						id: message.id,
						error: { code: "origin_unavailable", message: "Session file missing on disk" },
					} as NodeMessage);
				}
			}
			baseOnMessage(message, node);
		};

		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

		let client: NodesClient | undefined;
		const factory = (options: ConstructorParameters<typeof NodesClient>[0]) => {
			client = new NodesClient({ ...options, store, socket: { create: socketTo(fake) } });
			return client;
		};

		const fakeFetch = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/health")) return new Response(JSON.stringify({ ok: true, version: "0.3.0", basePath: "/", features: ["nodes"] }), { status: 200 });
			if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			fakeFetch,
			"/workspace/n1?resume=sess-missing-42",
		);

		await waitFor(() => expect(screen.getByText(/Origin unavailable/i)).toBeTruthy());
		expect(document.querySelector("[data-error-request-id]")).not.toBeNull();

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});

	it("performs owner-first DELETE /api/v1/sessions/:id before sending agent.delete", async () => {
		const fake = await FakeNode.create("n1");
		const repo = gitCheckout("c1", `${HOME}/repo`);
		const agent = makeAgent({ agentId: "ag-del", sessionId: "sess-del", name: "To Delete", cwd: `${HOME}/repo`, checkoutId: repo.id, worktreePath: `${HOME}/repo` });
		const order: string[] = [];
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), home: HOME, capabilities: [...baseWelcome().capabilities, "agent", "checkouts"] });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (message: ClientMessage, node: FakeNode) => {
			if ("id" in message) {
				if (message.type === "term.list") return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
				if (message.type === "checkouts.list") return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
				if (message.type === "agent.list") return void node.send({ type: "reply", id: message.id, result: { agents: [agent] } } as NodeMessage);
				if (message.type === "agent.attach") return void node.send({ type: "reply", id: message.id, result: { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "running" } } as NodeMessage);
				if (message.type === "agent.delete") {
					order.push("agent.delete");
					return void node.send({ type: "reply", id: message.id, result: { deleted: true } } as NodeMessage);
				}
			}
			baseOnMessage(message, node);
		};

		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

		let client: NodesClient | undefined;
		const factory = (options: ConstructorParameters<typeof NodesClient>[0]) => {
			client = new NodesClient({ ...options, store, socket: { create: socketTo(fake) } });
			return client;
		};

		const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (url.includes("/api/v1/sessions/sess-del") && init?.method === "DELETE") {
				order.push("http.delete");
				return new Response(null, { status: 204 });
			}
			if (url.includes("/api/health")) return new Response(JSON.stringify({ ok: true, version: "0.3.0", basePath: "/", features: ["nodes"] }), { status: 200 });
			if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			fakeFetch,
			"/workspace/n1/agent:ag-del",
		);

		const overflowBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-workspace-bar] [data-agent-overflow-menu]");
			if (!btn) throw new Error("not ready");
			return btn;
		});
		// Workspace v2 zero-chin agent-mode: zero WorkspaceHeader, zero TabStrip, zero internal thread header; status & overflow live in the borderless top strip.
		const threadEl = document.querySelector("[data-agent-thread='ag-del']")!;
		expect(threadEl).not.toBeNull();
		expect(threadEl.getAttribute("data-agent-status")).toBe("running");
		expect(threadEl.querySelector("header")).toBeNull();
		expect(document.querySelector("[data-workspace-header]")).toBeNull();
		expect(document.querySelector("[data-tab-strip]")).toBeNull();
		const headerBadge = document.querySelector("[data-workspace-bar] [data-agent-header-status='running']");
		expect(headerBadge?.textContent).toContain("Working");

		fireEvent.click(overflowBtn);
		const delBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLElement>("[data-agent-delete]");
			if (!btn) throw new Error("delete item not open");
			return btn;
		});
		expect(document.querySelector("[data-open-browser-tab]")).not.toBeNull();
		expect(document.querySelector("[data-open-shell-tab]")).not.toBeNull();
		fireEvent.click(delBtn);
		const dialog = await screen.findByRole("alertdialog");
		fireEvent.click(within(dialog).getByRole("button", { name: "Delete session" }));

		await waitFor(() => expect(order).toEqual(["http.delete", "agent.delete"]));

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});
});
