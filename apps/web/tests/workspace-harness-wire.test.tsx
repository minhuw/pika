import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Route, Routes, useLocation } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodesClient, type AgentThreadState } from "../src/nodes/client";
import type {
	AgentAttachEntry,
	AgentCommand,
	AgentInfo,
	AgentModelProviderCatalog,
	ClientMessage,
	NodeMessage,
} from "../src/nodes/contract";
import type { NodeFiles } from "../src/nodes/files";
import { EditorStore } from "../src/nodes/editor";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import type { TerminalSlots } from "../src/nodes/panes/slot-contract";
import { AgentSpawnDialog } from "../src/nodes/workspace/AgentSpawnDialog";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { activate, addTab, agentTab, createWorkspace, draftTab, fileTab, replaceTab, splitTab, storeWorkspace } from "../src/nodes/workspace/model";
import { loadModelPreferences, MODEL_PREFS_STORAGE_KEY } from "../src/nodes/workspace/modelPreferences";
import { WorkspaceView, type AgentThreadActions, type WorkspaceActions } from "../src/nodes/workspace/WorkspaceView";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
	localStorage.clear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

const HOME = "/home/me";

const SAMPLE_CATALOG: AgentModelProviderCatalog[] = [
	{
		providerId: "anthropic",
		name: "Anthropic",
		configured: true,
		models: [
			{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, contextWindow: 200_000 },
			{ id: "claude-haiku-3-5", name: "Claude 3.5 Haiku", reasoning: false, contextWindow: 200_000 },
		],
	},
	{
		providerId: "openai",
		name: "OpenAI",
		configured: false,
		models: [{ id: "gpt-5", name: "GPT-5", reasoning: true, contextWindow: 400_000 }],
	},
];

function makeAgent(overrides: Partial<AgentInfo> = {}): AgentInfo {
	return {
		agentId: "ag-wire-1",
		sessionId: "sess-wire-1",
		rootSessionId: "sess-wire-1",
		name: "Wire Agent",
		cwd: `${HOME}/repo`,
		runState: "idle",
		archived: false,
		pinned: false,
		generation: 1,
		leafId: null,
		pendingRequests: [],
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		pid: 8123,
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeThread(overrides: Partial<AgentThreadState> = {}): AgentThreadState {
	return {
		agentId: "ag-wire-1",
		attached: true,
		sessionId: "sess-wire-1",
		leafId: null,
		entries: [],
		hasMoreBefore: false,
		resync: false,
		generation: 1,
		runState: "idle",
		streamingMessages: [],
		bashExecutions: [],
		herderRuns: {},
		processes: [],
		loadedEntries: {},
		notices: [],
		...overrides,
	};
}

describe("DraftTab transient model invariants", () => {
	it("drops draft tabs on persist and replaces a draft in place without collapsing split groups", () => {
		let ws = createWorkspace("g1");
		const existing = agentTab("ag-existing");
		const draft = draftTab(`${HOME}/repo`, "draft:1");
		ws = addTab(ws, existing);
		ws = addTab(ws, draft);
		ws = splitTab(ws, draft.id, "g1", "right", "g2");

		// Persist drops transient draft tabs while preserving persistent agent tabs.
		const stored = storeWorkspace(ws);
		expect(stored.tabs.map((tab) => tab.id)).toEqual([existing.id]);

		// Replacing the lone draft in g2 keeps g2 alive with the new agent tab active.
		const replaced = replaceTab(ws, draft.id, agentTab("ag-created"));
		expect(Object.keys(replaced.groups).sort()).toEqual(["g1", "g2"]);
		expect(replaced.groups.g2?.tabOrder).toEqual(["agent:ag-created"]);
		expect(replaced.groups.g2?.activeTabId).toBe("agent:ag-created");
		expect(replaced.tabs[draft.id]).toBeUndefined();
		expect(replaced.closed).toEqual([]);
	});
});

describe("NodesClient GUI Harness 101 protocol wiring", () => {
	it("fetches agent.models, preserves contextUsage & sessionModes, and stores availableCommands from agent.attach", async () => {
		const fake = await FakeNode.create("n1");
		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({ ...baseWelcome(), home: HOME, capabilities: [...baseWelcome().capabilities, "agent"] });
		const baseOnMessage = fake.onMessage;
		fake.onMessage = (message: ClientMessage, node: FakeNode) => {
			if ("id" in message) {
				if (message.type === "term.list") return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
				if (message.type === "agent.list") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							agents: [
								makeAgent({
									contextUsage: { tokens: 160_000, contextWindow: 200_000, percent: 80 },
									sessionModes: ["selfdrive", "plan\u001b[31m"],
								}),
							],
						},
					} as NodeMessage);
				}
				if (message.type === "agent.models") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							providers: SAMPLE_CATALOG,
						},
					} as NodeMessage);
				}
				if (message.type === "agent.attach") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							entries: [],
							hasMoreBefore: false,
							resync: false,
							generation: 1,
							runState: "idle",
							availableCommands: [
								{ name: "selfdrive", description: "Toggle autonomous mode", source: "extension" },
								{ name: "review", description: "Audit changes", source: "skill" },
							],
						},
					} as NodeMessage);
				}
			}
			baseOnMessage(message, node);
		};

		const store = new MemoryKeyStore();
		const id = await clientIdentity(store);
		fake.allowed.add(id.fingerprint);
		await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: "mac", pinnedAt: 1 });

		const client = new NodesClient({ socketUrl: "ws://pika.test/x", store, label: "Test", socket: { create: socketTo(fake) } });
		client.start();
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentsListed).toBe(true));

		const agent = client.getSnapshot().nodes[0]?.agents?.[0];
		expect(agent?.contextUsage).toEqual({ tokens: 160_000, contextWindow: 200_000, percent: 80 });
		expect(agent?.sessionModes).toEqual(["selfdrive", "plan"]);

		const models = await client.agentModels("n1");
		expect(models.providers).toHaveLength(2);
		expect(models.providers[0]?.providerId).toBe("anthropic");
		expect(models.providers[0]?.models[0]?.id).toBe("claude-sonnet-4-5");

		const thread = await client.attachAgent("n1", "ag-wire-1");
		expect(thread.availableCommands).toEqual([
			{ name: "selfdrive", description: "Toggle autonomous mode", source: "extension" },
			{ name: "review", description: "Audit changes", source: "skill" },
		]);

		client.dispose();
		await act(() => settle(10));
	});
});

describe("Wired AgentThreadView: header, worklog, and unified ComposerDock", () => {
	it("renders decluttered header overflow menu, live-to-settled collapsible worklog, sticky model/thinking, selfdrive, context compact, changes review, and lazy @file + / autocomplete", async () => {
		const commands: AgentCommand[] = [];
		const onReviewChanges = vi.fn();
		const onConnectProvider = vi.fn();
		const fakeFiles = {
			request: vi.fn(async (method: string) => {
				if (method === "fs.list") {
					return { paths: ["src/app.ts", "src/auth.ts", "README.md"], truncated: false, source: "git" };
				}
				throw new Error(`unexpected ${method}`);
			}),
		} as unknown as NodeFiles;

		const entries: AgentAttachEntry[] = [
			{ type: "message", id: "u-1", message: { role: "user", content: [{ type: "text", text: "Fix login bug" }] } },
			{
				type: "message",
				id: "a-1",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Inspecting auth handler" },
						{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/auth.ts" } },
					],
				},
			},
			{
				type: "message",
				id: "tr-1",
				message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", isError: false, content: [{ type: "text", text: "export const ok = true;" }] },
			},
			{
				type: "message",
				id: "a-2",
				message: { role: "assistant", content: [{ type: "text", text: "Fixed the login validation check." }] },
			},
		];

		const { rerender } = render(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				clientRole="admin"
				providers={SAMPLE_CATALOG}
				files={fakeFiles}
				changedFiles={{ count: 3 }}
				onReviewChanges={onReviewChanges}
				onConnectProvider={onConnectProvider}
				agent={makeAgent({
					runState: "running",
					contextUsage: { tokens: 162_000, contextWindow: 200_000, percent: 81 },
					sessionModes: ["selfdrive"],
				})}
				thread={makeThread({
					runState: "running",
					entries: entries.slice(0, 3),
					availableCommands: [
						{ name: "selfdrive", description: "Toggle autonomous mode", source: "extension" },
						{ name: "review", description: "Review local diff", source: "skill" },
					],
				})}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async (_id, cmd) => {
					commands.push(cmd);
				}}
				onRespond={async () => {}}
				onStop={async () => {}}
				onArchive={async () => {}}
				onDelete={() => {}}
				onOpenBrowser={() => {}}
				onOpenShell={() => {}}
			/>,
		);

		// Old header model bar & raw thinking select are completely gone.
		expect(document.querySelector("[data-agent-thinking-select]")).toBeNull();
		expect(document.querySelector("[data-agent-model-form]")).toBeNull();

		// Overflow menu houses Compact, New Session, Archive, Stop process, Delete, and quiet pid metadata.
		fireEvent.click(document.querySelector("[data-agent-overflow-menu]")!);
		const menu = await waitFor(() => {
			const el = document.querySelector("[data-agent-overflow-content]");
			if (!el) throw new Error("overflow menu not open");
			return el;
		});
		expect(menu.querySelector("[data-agent-compact]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-new-session]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-archive]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-stop]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-delete]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-cwd]")?.textContent).toBe("~/repo");
		expect(menu.querySelector("[data-agent-pid]")?.textContent).toContain("8123");
		// Close overflow menu.
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

		// Worklog folds by default while running (calm 1-line summary, zero middle-dot slop).
		const liveWorklog = document.querySelector("[data-worklog-group]")!;
		expect(liveWorklog.getAttribute("data-worklog-live")).toBe("true");
		expect(liveWorklog.getAttribute("data-worklog-expanded")).toBe("false");
		expect(liveWorklog.textContent).toContain("Thought");
		expect(liveWorklog.textContent).toContain("1 tool");
		expect(liveWorklog.textContent).not.toContain("·");

		// Transition to settled idle turn -> worklog auto-collapses to `Worked · 2 steps` and prose renders cleanly.
		rerender(
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				clientRole="admin"
				providers={SAMPLE_CATALOG}
				files={fakeFiles}
				changedFiles={{ count: 3 }}
				onReviewChanges={onReviewChanges}
				onConnectProvider={onConnectProvider}
				agent={makeAgent({
					runState: "idle",
					contextUsage: { tokens: 162_000, contextWindow: 200_000, percent: 81 },
					sessionModes: ["selfdrive"],
				})}
				thread={makeThread({
					runState: "idle",
					entries,
					availableCommands: [
						{ name: "selfdrive", description: "Toggle autonomous mode", source: "extension" },
						{ name: "review", description: "Review local diff", source: "skill" },
					],
				})}
				connected
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async (_id, cmd) => {
					commands.push(cmd);
				}}
				onRespond={async () => {}}
				onStop={async () => {}}
				onArchive={async () => {}}
				onDelete={() => {}}
				onOpenBrowser={() => {}}
				onOpenShell={() => {}}
			/>,
		);

		const settledWorklog = document.querySelector("[data-worklog-group]")!;
		expect(settledWorklog.getAttribute("data-worklog-live")).toBe("false");
		expect(settledWorklog.getAttribute("data-worklog-expanded")).toBe("false");
		expect(settledWorklog.textContent).toContain("Thought");
		expect(settledWorklog.textContent).toContain("1 tool");
		expect(settledWorklog.textContent).not.toContain("·");
		expect(screen.getByText("Fixed the login validation check.")).toBeTruthy();

		// Above-composer ChangesReviewBar opens the Changes sidebar.
		const reviewBtn = document.querySelector<HTMLButtonElement>("[data-composer-review-changes]")!;
		expect(document.querySelector("[data-composer-diff-bar]")?.textContent).toContain("3 files changed");
		fireEvent.click(reviewBtn);
		expect(onReviewChanges).toHaveBeenCalledTimes(1);

		// ModelPickerPopover selects a model, dispatches set_model, and persists sticky localStorage preference.
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const haikuRow = await waitFor(() => {
			const row = document.querySelector("[data-model-row='anthropic/claude-haiku-3-5']");
			if (!row) throw new Error("model row not open");
			return row;
		});
		fireEvent.click(haikuRow);
		await waitFor(() =>
			expect(commands).toContainEqual({ type: "set_model", provider: "anthropic", modelId: "claude-haiku-3-5" }),
		);
		expect(loadModelPreferences().lastModel).toEqual({ provider: "anthropic", modelId: "claude-haiku-3-5" });

		// ThinkingEffortPicker dispatches set_thinking_level and persists sticky preference.
		fireEvent.click(document.querySelector("[data-thinking-picker]")!);
		const highOpt = await waitFor(() => {
			const opt = document.querySelector("[data-thinking-option='high']");
			if (!opt) throw new Error("thinking option not open");
			return opt;
		});
		fireEvent.click(highOpt);
		await waitFor(() => expect(commands).toContainEqual({ type: "set_thinking_level", level: "high" }));
		expect(loadModelPreferences().lastThinking).toBe("high");

		// ModeStatusPill opens menu and toggling from selfdrive -> interactive sends /selfdrive prompt.
		fireEvent.click(document.querySelector("[data-mode-pill]")!);
		const interactiveOpt = await waitFor(() => {
			const opt = document.querySelector("[data-mode-option='interactive']");
			if (!opt) throw new Error("mode menu option not open");
			return opt;
		});
		fireEvent.click(interactiveOpt);
		await waitFor(() => expect(commands).toContainEqual({ type: "prompt", message: "/selfdrive" }));

		// ContextUsageMeter (>75%) offers 1-click Compact button.
		const contextMeter = document.querySelector<HTMLButtonElement>("[data-context-usage-meter]")!;
		expect(contextMeter.textContent).toContain("81%");
		fireEvent.click(contextMeter);
		await waitFor(() => expect(commands).toContainEqual({ type: "compact" }));

		// Lazy fs.list feeds @file autocomplete.
		await waitFor(() => expect(fakeFiles.request).toHaveBeenCalledWith("fs.list", { root: `${HOME}/repo` }));
		const textarea = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(textarea, { target: { value: "Check @auth", selectionStart: 11 } });
		const filePopup = await waitFor(() => {
			const el = document.querySelector("[data-composer-autocomplete='file']");
			if (!el) throw new Error("file autocomplete not open");
			return el;
		});
		expect(filePopup.textContent).toContain("auth.ts");

		// Slash command autocomplete reads thread.availableCommands.
		fireEvent.change(textarea, { target: { value: "/rev", selectionStart: 4 } });
		const slashPopup = await waitFor(() => {
			const el = document.querySelector("[data-composer-autocomplete='slash']");
			if (!el) throw new Error("slash autocomplete not open");
			return el;
		});
		expect(slashPopup.textContent).toContain("/review");
	});
});

describe("WorkspaceView zero-toolbar agent tab strip", () => {
	it("renders compact Browser, Shell, and overflow actions inside TabStrip and hides AgentThreadView's internal header", async () => {
		const commands: AgentCommand[] = [];
		const openBrowser = vi.fn();
		const openShell = vi.fn();
		const onArchive = vi.fn(async () => {});
		const onDelete = vi.fn();
		const onStop = vi.fn(async () => {});

		let ws = createWorkspace("g1");
		ws = addTab(ws, fileTab("/home/me/repo/README.md"));
		ws = addTab(ws, agentTab("ag-wire-1"));

		const agent = makeAgent({ runState: "running" });
		const thread = makeThread({ runState: "running" });
		const slots: TerminalSlots = {
			attach: () => {},
			resizeEnd: () => {},
			command: () => false,
			offersFit: () => false,
		};
		const wsActions: WorkspaceActions = {
			activate: vi.fn(),
			focusGroup: vi.fn(),
			close: vi.fn(),
			closeOthers: vi.fn(),
			setPinned: vi.fn(),
			move: vi.fn(),
			split: vi.fn(),
			setRatio: vi.fn(),
			setPanes: vi.fn(),
			focusPane: vi.fn(),
			splitPane: vi.fn(),
			closePane: vi.fn(),
			newTerminal: vi.fn(),
			promote: vi.fn(),
			resizeEnd: vi.fn(),
		};
		const agentActions: AgentThreadActions = {
			attach: vi.fn(),
			detach: vi.fn(),
			command: async (_id, cmd) => {
				commands.push(cmd);
			},
			respond: async () => {},
			stop: onStop,
			archive: onArchive,
			deleteSession: onDelete,
			openBrowser,
			openShell,
		};

		const renderView = (nextWs: typeof ws) => (
			<WorkspaceView
				node="n1"
				nodeName="mac"
				home={HOME}
				ws={nextWs}
				terminals={new Map()}
				agents={new Map([[agent.agentId, agent]])}
				agentThreads={new Map([[agent.agentId, thread]])}
				agentConnected
				agentActions={agentActions}
				editors={new EditorStore()}
				editorSnapshot={{ tabs: [] }}
				editorKeys={[]}
				slots={slots}
				theme="dark"
				diffInline={false}
				onDiffInline={() => {}}
				actions={wsActions}
				onLayout={() => {}}
			/>
		);

		const page = render(renderView(ws));
		const strip = document.querySelector<HTMLElement>("[data-tab-strip='g1']")!;
		const agentStripActions = strip.querySelector<HTMLElement>("[data-agent-actions='agent:ag-wire-1']");
		expect(agentStripActions).not.toBeNull();

		// Embedded AgentThreadView omits its internal 3rd header bar while keeping data-agent-status on the container.
		const threadEl = document.querySelector<HTMLElement>("[data-agent-thread='ag-wire-1']")!;
		expect(threadEl).not.toBeNull();
		expect(threadEl.getAttribute("data-agent-status")).toBe("running");
		expect(threadEl.querySelector("header")).toBeNull();

		// Compact icon buttons live in TabStrip before the group's "+".
		const browserBtn = agentStripActions!.querySelector<HTMLButtonElement>("[data-open-browser-tab]")!;
		const shellBtn = agentStripActions!.querySelector<HTMLButtonElement>("[data-open-shell-tab]")!;
		const overflowBtn = agentStripActions!.querySelector<HTMLButtonElement>("[data-agent-overflow-menu]")!;
		expect(browserBtn.getAttribute("aria-label")).toBe("Open BrowserTab");
		expect(shellBtn.getAttribute("aria-label")).toBe("Open auxiliary ShellTab");
		expect(overflowBtn.getAttribute("aria-label")).toBe("Thread actions");
		expect(strip.querySelector("[data-group-new-terminal='g1']")).not.toBeNull();

		fireEvent.click(browserBtn);
		fireEvent.click(shellBtn);
		expect(openBrowser).toHaveBeenCalledWith("ag-wire-1");
		expect(openShell).toHaveBeenCalledTimes(1);

		// Overflow menu in TabStrip offers Compact, New Session, Archive, Stop process, Delete, cwd, and pid.
		fireEvent.click(overflowBtn);
		const menu = await waitFor(() => {
			const el = document.querySelector("[data-agent-overflow-content]");
			if (!el) throw new Error("overflow menu not open");
			return el;
		});
		expect(menu.querySelector("[data-agent-cwd]")?.textContent).toBe("~/repo");
		expect(menu.querySelector("[data-agent-pid]")?.textContent).toContain("8123");
		expect(menu.querySelector("[data-agent-new-session]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-archive]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-stop]")).not.toBeNull();
		expect(menu.querySelector("[data-agent-delete]")).not.toBeNull();

		fireEvent.click(menu.querySelector("[data-agent-compact]")!);
		await waitFor(() => expect(commands).toContainEqual({ type: "compact" }));

		// Switching to a file tab removes AgentActions from TabStrip.
		page.rerender(renderView(activate(ws, "file:/home/me/repo/README.md")));
		expect(strip.querySelector("[data-agent-actions]")).toBeNull();
		expect(strip.querySelector("[data-group-new-terminal='g1']")).not.toBeNull();
	});
});

describe("Upgraded AgentSpawnDialog", () => {
	it("uses ModelPickerPopover and ThinkingEffortPicker and submits chosen provider/model/thinking", async () => {
		const onSpawn = vi.fn(async () => {});
		render(
			<AgentSpawnDialog
				nodeName="mac"
				defaultCwd={`${HOME}/repo`}
				home={HOME}
				providers={SAMPLE_CATALOG}
				canManageProviders
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);

		fireEvent.change(document.querySelector("[data-spawn-name]")!, { target: { value: "Audit Worker" } });
		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		fireEvent.click(await waitFor(() => {
			const row = document.querySelector("[data-model-row='anthropic/claude-sonnet-4-5']");
			if (!row) throw new Error("model row missing");
			return row;
		}));

		fireEvent.click(document.querySelector("[data-thinking-picker]")!);
		fireEvent.click(await waitFor(() => {
			const opt = document.querySelector("[data-thinking-option='xhigh']");
			if (!opt) throw new Error("thinking option missing");
			return opt;
		}));

		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() =>
			expect(onSpawn).toHaveBeenCalledWith({
				cwd: `${HOME}/repo`,
				name: "Audit Worker",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				thinking: "xhigh",
			}),
		);
	});
});

describe("WorkspacePage integration: zero-modal Draft Thread & inline Providers modal", () => {
	it("opens zero-modal DraftThreadView, creates isolated worktree, spawns agent, sends /selfdrive then prompt, and refreshes models on provider login", async () => {
		const fake = await FakeNode.create("n1");
		const repo = gitCheckout("a", `${HOME}/repo`);
		const newWorktreePath = `${HOME}/worktrees/repo-feat-auth`;
		const rpcCalls: Array<{ type: string; msg: ClientMessage }> = [];
		let catalogCalls = 0;
		let openAiConfigured = false;
		let spawnedAgent: AgentInfo | undefined;

		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({
			...baseWelcome(),
			home: HOME,
			role: "admin",
			capabilities: [...baseWelcome().capabilities, "agent", "checkouts"],
		});

		const baseOnMessage = fake.onMessage;
		fake.onMessage = (message: ClientMessage, node: FakeNode) => {
			rpcCalls.push({ type: message.type, msg: message });
			if ("id" in message) {
				if (message.type === "term.list") return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
				if (message.type === "checkouts.list") return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
				if (message.type === "agent.list") {
					return void node.send({ type: "reply", id: message.id, result: { agents: spawnedAgent ? [spawnedAgent] : [] } } as NodeMessage);
				}
				if (message.type === "agent.models") {
					catalogCalls++;
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							providers: SAMPLE_CATALOG.map((provider) =>
								provider.providerId === "openai" ? { ...provider, configured: openAiConfigured } : provider,
							),
						},
					} as NodeMessage);
				}
				if (message.type === "models.status") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							providers: [
								{ providerId: "anthropic", name: "Anthropic", configured: true, authTypes: ["api_key"] },
								{ providerId: "openai", name: "OpenAI", configured: openAiConfigured, authTypes: ["api_key"] },
							],
						},
					} as NodeMessage);
				}
				if (message.type === "models.login_start") {
					openAiConfigured = true;
					void node.send({
						type: "reply",
						id: message.id,
						result: { loginId: "login-1", providerId: message.providerId, authType: message.authType },
					} as NodeMessage);
					void node.send({
						type: "models.login_event",
						loginId: "login-1",
						event: { type: "complete", providerId: message.providerId, authType: message.authType },
					} as NodeMessage);
					return;
				}
				if (message.type === "fs.list") {
					return void node.send({ type: "reply", id: message.id, result: { paths: ["src/index.ts"], truncated: false, source: "git" } } as NodeMessage);
				}
				if (message.type === "git.status") {
					return void node.send({ type: "reply", id: message.id, result: { top: `${HOME}/repo`, entries: [], truncated: false } } as NodeMessage);
				}
				if (message.type === "worktree.create") {
					const updatedCheckout = {
						...repo,
						worktrees: [
							...repo.worktrees,
							{ path: newWorktreePath, branch: message.name, head: "abc1234", isMain: false, prunable: false, locked: false, detached: false },
						],
					};
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							checkout: updatedCheckout,
							worktree: updatedCheckout.worktrees[1],
						},
					} as NodeMessage);
				}
				if (message.type === "agent.spawn") {
					spawnedAgent = makeAgent({
						agentId: "ag-draft-1",
						sessionId: "sess-draft-1",
						rootSessionId: "sess-draft-1",
						name: "Isolated Auth",
						cwd: message.cwd,
						checkoutId: repo.id,
						worktreePath: message.cwd,
						provider: message.provider ?? "anthropic",
						model: message.model ?? "claude-sonnet-4-5",
						thinking: message.thinking ?? "medium",
						runState: "running",
					});
					void node.send({ type: "reply", id: message.id, result: { agent: spawnedAgent } } as NodeMessage);
					void node.send({ type: "agent.created", agent: spawnedAgent } as NodeMessage);
					return;
				}
				if (message.type === "agent.attach") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							entries: [],
							hasMoreBefore: false,
							resync: false,
							generation: 1,
							runState: "running",
							availableCommands: [{ name: "selfdrive", description: "Toggle selfdrive", source: "extension" }],
						},
					} as NodeMessage);
				}
				if (message.type === "agent.command") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: { response: { command: message.command.type } },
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
			"/workspace/n1",
		);

		// Wait for node ready & initial agent.models load.
		await waitFor(() => expect(catalogCalls).toBeGreaterThanOrEqual(1));
		const newAgentBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]");
			if (!btn) throw new Error("new agent button not ready");
			return btn;
		});

		// Clicking New Agent opens zero-modal DraftThreadView (NOT AgentSpawnDialog).
		fireEvent.click(newAgentBtn);
		const draftEl = await waitFor(() => {
			const el = document.querySelector("[data-draft-thread]");
			if (!el) throw new Error("draft thread not open");
			return el;
		});
		expect(document.querySelector("[data-agent-spawn-dialog]")).toBeNull();

		// Open ModelPickerPopover -> click "Connect provider…" -> opens ClientSettingsView on Models & Providers with Direct Providers expanded.
		fireEvent.click(draftEl.querySelector("[data-model-picker-trigger]")!);
		const connectBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-model-connect-provider]");
			if (!btn) throw new Error("connect provider button missing");
			return btn;
		});
		fireEvent.click(connectBtn);

		const modelsSettings = await waitFor(() => {
			const el = document.querySelector("[data-client-settings='models']");
			if (!el) throw new Error("models settings view not open");
			return el;
		});
		const callsBeforeLogin = catalogCalls;

		// Trigger login for OpenAI inside embedded ModelsPanel -> completes -> triggers immediate agent.models refresh!
		const openAiLoginBtn = await waitFor(() => {
			const btn = modelsSettings.querySelector<HTMLButtonElement>("[data-provider-login='openai']");
			if (!btn) throw new Error("openai login button not ready");
			return btn;
		});
		fireEvent.click(openAiLoginBtn);
		await waitFor(() => expect(catalogCalls).toBeGreaterThan(callsBeforeLogin));

		// Close Client Settings -> OpenAI is now configured and selectable at top of Model Picker!
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-client-settings]")).toBeNull());

		fireEvent.click(document.querySelector("[data-model-picker-trigger]")!);
		const gpt5Row = await waitFor(() => {
			const row = document.querySelector("[data-model-section='provider:openai'] [data-model-row='openai/gpt-5']");
			if (!row) throw new Error("openai gpt-5 not promoted to configured section");
			return row;
		});
		fireEvent.click(gpt5Row);

		// Toggle "New isolated worktree" + enter branch + toggle Selfdrive + submit prompt!
		fireEvent.click(document.querySelector("[data-draft-worktree-toggle]")!);
		const branchInput = await waitFor(() => {
			const el = document.querySelector<HTMLInputElement>("[data-draft-branch-input]");
			if (!el) throw new Error("branch input not visible");
			return el;
		});
		fireEvent.change(branchInput, { target: { value: "feat/auth" } });

		fireEvent.click(document.querySelector("[data-mode-pill]")!);
		const selfdriveOpt = await waitFor(() => {
			const opt = document.querySelector("[data-mode-option='selfdrive']");
			if (!opt) throw new Error("selfdrive menu option not open");
			return opt;
		});
		fireEvent.click(selfdriveOpt);

		const composer = document.querySelector<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(composer, { target: { value: "Implement OAuth callback" } });
		fireEvent.click(document.querySelector("[data-agent-send]")!);

		// Draft tab is replaced by the live AgentThreadView (v2 zero-chin: zero WorkspaceHeader, zero TabStrip; status & overflow live in the borderless top strip).
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-draft-1']")).not.toBeNull());
		expect(document.querySelector("[data-draft-thread]")).toBeNull();
		expect(document.querySelector("[data-agent-thread='ag-draft-1'] header")).toBeNull();
		expect(document.querySelector("[data-workspace-header]")).toBeNull();
		expect(document.querySelector("[data-tab-strip]")).toBeNull();
		expect(document.querySelector("[data-workspace-bar] [data-agent-overflow-menu]")).not.toBeNull();
		expect(document.querySelector("[data-workspace-bar] [data-agent-header-status='running']")?.textContent).toContain("Working");

		// Verify exact RPC ordering: worktree.create -> agent.spawn -> agent.attach -> /selfdrive -> user prompt!
		await waitFor(() => {
			const commandTypes = rpcCalls
				.filter((entry) => entry.type === "agent.command")
				.map((entry) => (entry.msg as Extract<ClientMessage, { type: "agent.command" }>).command);
			expect(commandTypes).toEqual([
				{ type: "prompt", message: "/selfdrive" },
				{ type: "prompt", message: "Implement OAuth callback" },
			]);
		});

		const createIdx = rpcCalls.findIndex((entry) => entry.type === "worktree.create");
		const spawnIdx = rpcCalls.findIndex((entry) => entry.type === "agent.spawn");
		const firstCmdIdx = rpcCalls.findIndex((entry) => entry.type === "agent.command");
		expect(createIdx).toBeGreaterThan(-1);
		expect(spawnIdx).toBeGreaterThan(createIdx);
		expect(firstCmdIdx).toBeGreaterThan(spawnIdx);

		const spawnMsg = rpcCalls[spawnIdx]!.msg as Extract<ClientMessage, { type: "agent.spawn" }>;
		expect(spawnMsg.cwd).toBe(newWorktreePath);
		expect(spawnMsg.provider).toBe("openai");
		expect(spawnMsg.model).toBe("gpt-5");

		// Clean up sticky preferences from localStorage check.
		expect(localStorage.getItem(MODEL_PREFS_STORAGE_KEY)).toContain("openai/gpt-5");

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});

	it("wires live onSelectChatroom, WorkspaceView + Companion onChangeServiceTier, and draft serviceTier spawn RPCs end-to-end", async () => {
		const fake = await FakeNode.create("n1");
		const repo = gitCheckout("a", `${HOME}/repo`);
		const rpcCalls: Array<{ type: string; msg: ClientMessage }> = [];

		const hudCatalog: AgentModelProviderCatalog[] = [
			{
				providerId: "openai",
				name: "OpenAI",
				configured: true,
				models: [{ id: "gpt-6.2-astra", name: "GPT-6.2 Astra", reasoning: true, contextWindow: 1_050_000 }],
			},
		];

		let liveAgent: AgentInfo = makeAgent({
			agentId: "ag-live-hud",
			sessionId: "sess-live-hud",
			rootSessionId: "sess-live-hud",
			name: "HUD Live Agent",
			cwd: `${HOME}/repo`,
			checkoutId: repo.id,
			worktreePath: `${HOME}/repo`,
			provider: "openai",
			model: "gpt-6.2-astra",
			serviceTier: "standard",
			telemetry: {
				tokensPerSec: 72,
				chatrooms: [{ room: "ws-auth", unread: 2, peerCount: 3, lastSender: "worker", lastPreview: "ready" }],
			},
		});
		const agentsList: AgentInfo[] = [liveAgent];

		const baseWelcome = fake.welcome.bind(fake);
		fake.welcome = () => ({
			...baseWelcome(),
			home: HOME,
			role: "admin",
			capabilities: [...baseWelcome().capabilities, "agent", "agent.telemetry", "agent.service_tier", "checkouts"],
		});

		const baseOnMessage = fake.onMessage;
		fake.onMessage = (message: ClientMessage, node: FakeNode) => {
			rpcCalls.push({ type: message.type, msg: message });
			if ("id" in message) {
				if (message.type === "term.list") return void node.send({ type: "reply", id: message.id, result: { terminals: [] } } as NodeMessage);
				if (message.type === "checkouts.list") return void node.send({ type: "reply", id: message.id, result: { checkouts: [repo], truncated: false } } as NodeMessage);
				if (message.type === "agent.list") return void node.send({ type: "reply", id: message.id, result: { agents: [...agentsList] } } as NodeMessage);
				if (message.type === "agent.models") return void node.send({ type: "reply", id: message.id, result: { providers: hudCatalog } } as NodeMessage);
				if (message.type === "fs.list") return void node.send({ type: "reply", id: message.id, result: { paths: ["src/index.ts"], truncated: false, source: "git" } } as NodeMessage);
				if (message.type === "git.status") return void node.send({ type: "reply", id: message.id, result: { top: `${HOME}/repo`, entries: [], truncated: false } } as NodeMessage);
				if (message.type === "agent.attach") {
					return void node.send({
						type: "reply",
						id: message.id,
						result: {
							entries: [],
							hasMoreBefore: false,
							resync: false,
							generation: 1,
							runState: "idle",
							agent: agentsList.find((a) => a.agentId === message.agentId),
						},
					} as NodeMessage);
				}
				if (message.type === "agent.set_service_tier") {
					const idx = agentsList.findIndex((item) => item.agentId === message.agentId);
					const target = idx >= 0 ? agentsList[idx]! : liveAgent;
					const updated: AgentInfo = { ...target, serviceTier: message.serviceTier };
					if (idx >= 0) agentsList[idx] = updated;
					if (updated.agentId === liveAgent.agentId) liveAgent = updated;
					void node.send({ type: "reply", id: message.id, result: { agent: updated } } as NodeMessage);
					void node.send({ type: "agent.status", agent: updated } as NodeMessage);
					return;
				}
				if (message.type === "agent.spawn") {
					const seq = agentsList.length;
					const created = makeAgent({
						agentId: `ag-spawned-${seq}`,
						sessionId: `sess-spawned-${seq}`,
						rootSessionId: `sess-spawned-${seq}`,
						name: `Draft ${seq}`,
						cwd: message.cwd,
						checkoutId: repo.id,
						worktreePath: message.cwd,
						provider: message.provider ?? "openai",
						model: message.model ?? "gpt-6.2-astra",
						...(message.serviceTier ? { serviceTier: message.serviceTier } : {}),
					});
					agentsList.unshift(created);
					void node.send({ type: "reply", id: message.id, result: { agent: created } } as NodeMessage);
					void node.send({ type: "agent.created", agent: created } as NodeMessage);
					return;
				}
				if (message.type === "agent.command") {
					return void node.send({ type: "reply", id: message.id, result: { response: { command: message.command.type } } } as NodeMessage);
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
			if (url.includes("/api/health")) return new Response(JSON.stringify({ ok: true, version: "0.3.0", basePath: "/", features: ["nodes", "relay"] }), { status: 200 });
			if (url.includes("/api/v1/workspace/projects")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/workspace/project-keys")) return new Response(JSON.stringify({ keys: [] }), { status: 200 });
			if (url.includes("/api/v1/workspaces")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/agents")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/relay/sessions")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/relay/events")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			if (url.includes("/api/v1/relay/rooms/")) {
				return new Response(JSON.stringify({ room: { name: "ws-auth", members: [] }, messages: [] }), { status: 200 });
			}
			if (url.includes("/api/v1/relay/rooms")) return new Response(JSON.stringify({ items: [] }), { status: 200 });
			return new Response(JSON.stringify({}), { status: 200 });
		}) as typeof fetch;

		function PathProbe() {
			const location = useLocation();
			return <div data-current-pathname={location.pathname} />;
		}

		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<PathProbe />
				<Routes>
					<Route path="/workspace/chatrooms/:room?" element={<WorkspacePage />} />
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			fakeFetch,
			"/workspace/n1",
		);

		// 1. Main WorkspaceView renders live telemetry + chatrooms, and clicking a chatroom navigates to /workspace/chatrooms/ws-auth.
		const threadEl = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-agent-thread='ag-live-hud']");
			if (!el) throw new Error("live agent thread not mounted");
			return el;
		});
		expect(threadEl.querySelector("[data-hud-tps]")?.textContent).toBe("72");

		// Open the docked right Inspector rail (closed by default) to access chatrooms.
		const toggleHighlights = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-toggle-highlights]");
			if (!btn) throw new Error("inspector toggle button not ready");
			return btn;
		});
		fireEvent.click(toggleHighlights);

		const highlightsRoom = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-highlights-chatroom='ws-auth']");
			if (!btn) throw new Error("chatroom row not visible");
			return btn;
		});
		fireEvent.click(highlightsRoom);
		await waitFor(() =>
			expect(document.querySelector("[data-current-pathname]")?.getAttribute("data-current-pathname")).toBe(
				"/workspace/chatrooms/ws-auth",
			),
		);

		// Return to Agents domain.
		fireEvent.click(document.querySelector("[data-rail-domain='agents']")!);
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-live-hud']")).not.toBeNull());

		// 2. Switching serviceTier in WorkspaceView sends agent.set_service_tier RPC.
		fireEvent.click(document.querySelector("[data-agent-thread='ag-live-hud'] [data-model-picker-trigger]")!);
		fireEvent.click(document.querySelector("[data-switch-tier='fast']")!);
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(
				expect.objectContaining({
					type: "agent.set_service_tier",
					msg: expect.objectContaining({ agentId: "ag-live-hud", serviceTier: "fast" }),
				}),
			),
		);
		await waitFor(() =>
			expect(document.querySelector("[data-agent-thread='ag-live-hud'] [data-hud-tier-pill]")?.textContent).toContain("Fast"),
		);

		// 3. Main WorkspaceView DraftThreadView (`submitDraftThread`) forwards `serviceTier` to `agent.spawn`!
		const newAgentBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-new-rpc-agent]");
			if (!btn) throw new Error("new agent button not ready");
			return btn;
		});
		fireEvent.click(newAgentBtn);
		const mainDraft = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-tab-body] [data-draft-thread]");
			if (!el) throw new Error("main draft thread not open");
			return el;
		});
		fireEvent.click(mainDraft.querySelector("[data-model-picker-trigger]")!);
		const mainFlexBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-switch-tier='flex']");
			if (!btn) throw new Error("main flex tier switch not open");
			return btn;
		});
		fireEvent.click(mainFlexBtn);
		fireEvent.click(document.querySelector("[data-model-row='openai/gpt-6.2-astra']")!);
		const mainTextarea = mainDraft.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(mainTextarea, { target: { value: "Spawn flex main draft" } });
		fireEvent.click(mainDraft.querySelector("[data-composer-send]")!);
		await waitFor(() => {
			const spawnCall = rpcCalls.find((entry) => entry.type === "agent.spawn");
			expect(spawnCall).toBeDefined();
			expect((spawnCall!.msg as Extract<ClientMessage, { type: "agent.spawn" }>).serviceTier).toBe("flex");
		});
		await waitFor(() => expect(document.querySelector("[data-agent-thread='ag-spawned-1']")).not.toBeNull());

		// 4. Switch to Code mode -> Companion AgentThreadView sends agent.set_service_tier RPC too!
		fireEvent.click(document.querySelector("[data-mode-switcher-trigger]")!);
		const codeModeBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-major-mode='code']");
			if (!btn) throw new Error("code mode button not open");
			return btn;
		});
		fireEvent.click(codeModeBtn);
		const companionThread = await waitFor(() => {
			const pane = document.querySelector<HTMLElement>("[data-companion-agent] [data-agent-thread='ag-spawned-1']");
			if (!pane) throw new Error("companion agent thread not open");
			return pane;
		});
		fireEvent.click(companionThread.querySelector("[data-model-picker-trigger]")!);
		const companionStandardBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-switch-tier='standard']");
			if (!btn) throw new Error("standard tier switch not open");
			return btn;
		});
		fireEvent.click(companionStandardBtn);
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(
				expect.objectContaining({
					type: "agent.set_service_tier",
					msg: expect.objectContaining({ agentId: "ag-spawned-1", serviceTier: "standard" }),
				}),
			),
		);
		await waitFor(() => {
			expect(document.querySelector("[data-switch-tier='standard']")?.getAttribute("aria-pressed")).toBe("true");
			expect(
				client?.getSnapshot().nodes[0]?.agents?.find((item) => item.agentId === "ag-spawned-1")?.serviceTier,
			).toBe("standard");
		});

		// 5. Open Companion DraftThreadView (`submitCompanionDraft`), choose Fast tier, submit -> agent.spawn carries serviceTier: "fast"!
		fireEvent.click(document.querySelector("[data-companion-session-picker]")!);
		const newCompanionBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLElement>("[data-companion-new-session]");
			if (!btn) throw new Error("companion new session item not open");
			return btn;
		});
		fireEvent.click(newCompanionBtn);
		const companionDraft = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-companion-agent] [data-draft-thread]");
			if (!el) throw new Error("companion draft not open");
			return el;
		});
		fireEvent.click(companionDraft.querySelector("[data-model-picker-trigger]")!);
		const fastTierBtn = await waitFor(() => {
			const btn = document.querySelector<HTMLButtonElement>("[data-switch-tier='fast']");
			if (!btn) throw new Error("fast tier switch not open");
			return btn;
		});
		fireEvent.click(fastTierBtn);
		const companionTextarea = companionDraft.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		fireEvent.change(companionTextarea, { target: { value: "Spawn fast companion" } });
		fireEvent.click(companionDraft.querySelector("[data-composer-send]")!);

		await waitFor(() => {
			const spawnCalls = rpcCalls
				.filter((entry) => entry.type === "agent.spawn")
				.map((entry) => (entry.msg as Extract<ClientMessage, { type: "agent.spawn" }>).serviceTier);
			expect(spawnCalls).toEqual(["flex", "fast"]);
		});

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});
});
