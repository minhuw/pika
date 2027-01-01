import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodesClient } from "../src/nodes/client";
import type {
	AgentAttachEntry,
	AgentCommand,
	AgentInfo,
	AgentModelProviderCatalog,
	ClientMessage,
	NodeMessage,
} from "../src/nodes/contract";
import { EditorStore } from "../src/nodes/editor";
import type { NodeFiles } from "../src/nodes/files";
import type { TerminalSlots } from "../src/nodes/panes/slot-contract";
import { AgentSpawnDialog } from "../src/nodes/workspace/AgentSpawnDialog";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import {
	activate,
	addTab,
	agentTab,
	createWorkspace,
	draftTab,
	fileTab,
	replaceTab,
	splitTab,
	storeWorkspace,
} from "../src/nodes/workspace/model";
import { loadModelPreferences, MODEL_PREFS_STORAGE_KEY, saveDefaultLanguage } from "../src/nodes/workspace/modelPreferences";
import { type AgentThreadActions, type WorkspaceActions, WorkspaceView } from "../src/nodes/workspace/WorkspaceView";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { gitCheckout } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle, socketTo } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import {
	makeAgent as baseAgent,
	makeThread as baseThread,
	connectFakeClient,
	DEFAULT_HOME,
	jsonResponse,
	pinFakeNode,
	reply,
	wireFakeNodeRpc,
} from "./support/workspace";
import { defaultWorkspaceFetch, LocationProbe, mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

const HOME = DEFAULT_HOME;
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

const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({
		agentId: "ag-wire-1",
		sessionId: "sess-wire-1",
		rootSessionId: "sess-wire-1",
		name: "Wire Agent",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		thinking: "medium",
		pid: 8123,
		...overrides,
	});
const makeThread = (overrides: Partial<Parameters<typeof baseThread>[0]> = {}) =>
	baseThread({ agentId: "ag-wire-1", sessionId: "sess-wire-1", ...overrides });

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const waitForEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
	waitFor(() => {
		const el = root.querySelector<T>(sel);
		if (!el) throw new Error(`${sel} missing`);
		return el;
	});

describe("DraftTab transient model invariants", () => {
	it("drops draft tabs on persist and replaces a draft in place without collapsing split groups", () => {
		let ws = createWorkspace("g1");
		const existing = agentTab("ag-existing");
		const draft = draftTab(`${HOME}/repo`, "draft:1");
		ws = splitTab(addTab(addTab(ws, existing), draft), draft.id, "g1", "right", "g2");

		expect(storeWorkspace(ws).tabs.map((tab) => tab.id)).toEqual([existing.id]);

		const replaced = replaceTab(ws, draft.id, agentTab("ag-created"));
		expect(Object.keys(replaced.groups).sort()).toEqual(["g1", "g2"]);
		expect(replaced.groups.g2).toMatchObject({ tabOrder: ["agent:ag-created"], activeTabId: "agent:ag-created" });
		expect(replaced.tabs[draft.id]).toBeUndefined();
		expect(replaced.closed).toEqual([]);
	});
});

describe("NodesClient GUI Harness 101 protocol wiring", () => {
	it("fetches agent.models, preserves contextUsage & sessionModes, and stores availableCommands from agent.attach", async () => {
		const availableCommands = [
			{ name: "selfdrive", description: "Toggle autonomous mode", source: "extension" as const },
			{ name: "review", description: "Audit changes", source: "skill" as const },
		];
		const { client } = await connectFakeClient({
			nodeId: "n1",
			capabilities: ["agent"],
			catalog: SAMPLE_CATALOG,
			agents: [
				makeAgent({
					contextUsage: { tokens: 160_000, contextWindow: 200_000, percent: 80 },
					sessionModes: ["selfdrive", "plan\u001b[31m"],
				}),
			],
			onMessage: (msg, node) => {
				if (msg.type === "agent.attach") {
					reply(node, msg.id, { entries: [], hasMoreBefore: false, resync: false, generation: 1, runState: "idle", availableCommands });
					return true;
				}
			},
		});

		const agent = client.getSnapshot().nodes[0]?.agents?.[0];
		expect(agent?.contextUsage).toEqual({ tokens: 160_000, contextWindow: 200_000, percent: 80 });
		expect(agent?.sessionModes).toEqual(["selfdrive", "plan"]);

		const models = await client.agentModels("n1");
		expect(models.providers).toHaveLength(2);
		expect(models.providers[0]?.providerId).toBe("anthropic");
		expect(models.providers[0]?.models[0]?.id).toBe("claude-sonnet-4-5");

		const thread = await client.attachAgent("n1", "ag-wire-1");
		expect(thread.availableCommands).toEqual(availableCommands);

		client.dispose();
		await act(() => settle(10));
	});
});

describe("Wired AgentThreadView: header, worklog, and unified ComposerDock", () => {
	it("renders decluttered header overflow menu, live-to-settled collapsible worklog, sticky model/thinking, context compact, and lazy @file + / autocomplete", async () => {
		const commands: AgentCommand[] = [];
		const onConnectProvider = vi.fn();
		const fakeFiles = {
			request: vi.fn(async (method: string) => {
				if (method === "fs.list") return { paths: ["src/app.ts", "src/auth.ts", "README.md"], truncated: false, source: "git" };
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
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					isError: false,
					content: [{ type: "text", text: "export const ok = true;" }],
				},
			},
			{
				type: "message",
				id: "a-2",
				message: { role: "assistant", content: [{ type: "text", text: "Fixed the login validation check." }] },
			},
		];
		const availableCommands = [
			{ name: "herder", description: "Run Herder workflow", source: "extension" as const },
			{ name: "review", description: "Review local diff", source: "skill" as const },
		];
		const viewOf = (runState: "running" | "idle", list: AgentAttachEntry[]) => (
			<AgentThreadView
				node="n1"
				nodeName="mac"
				home={HOME}
				clientRole="admin"
				providers={SAMPLE_CATALOG}
				files={fakeFiles}
				onConnectProvider={onConnectProvider}
				agent={makeAgent({ runState, contextUsage: { tokens: 162_000, contextWindow: 200_000, percent: 81 }, sessionModes: ["goal"] })}
				thread={makeThread({ runState, entries: list, availableCommands })}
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
			/>
		);

		const { rerender } = render(viewOf("running", entries.slice(0, 3)));
		expect(q("[data-agent-thinking-select]")).toBeNull();
		expect(q("[data-agent-model-form]")).toBeNull();

		fireEvent.click(q("[data-agent-overflow-menu]")!);
		const menu = await waitForEl("[data-agent-overflow-content]");
		for (const sel of [
			"[data-agent-compact]",
			"[data-agent-new-session]",
			"[data-agent-archive]",
			"[data-agent-stop]",
			"[data-agent-delete]",
		]) {
			expect(q(sel, menu)).not.toBeNull();
		}
		expect(q("[data-agent-cwd]", menu)?.textContent).toBe("~/repo");
		expect(q("[data-agent-pid]", menu)?.textContent).toContain("8123");
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

		const liveWorklog = q("[data-worklog-group]")!;
		expect(liveWorklog.getAttribute("data-worklog-live")).toBe("true");
		expect(liveWorklog.getAttribute("data-worklog-expanded")).toBe("false");
		expect(liveWorklog.textContent).toContain("Thought");
		expect(liveWorklog.textContent).toContain("1 tool");
		expect(liveWorklog.textContent).not.toContain("·");

		rerender(viewOf("idle", entries));
		const settledWorklog = q("[data-worklog-group]")!;
		expect(settledWorklog.getAttribute("data-worklog-live")).toBe("false");
		expect(settledWorklog.getAttribute("data-worklog-expanded")).toBe("false");
		expect(settledWorklog.textContent).toContain("Thought");
		expect(settledWorklog.textContent).toContain("1 tool");
		expect(settledWorklog.textContent).not.toContain("·");
		expect(screen.getByText("Fixed the login validation check.")).toBeTruthy();

		expect(q("[data-composer-diff-bar]")).toBeNull();

		fireEvent.click(q("[data-model-picker-trigger]")!);
		fireEvent.click(await waitForEl("[data-model-row='anthropic/claude-haiku-3-5']"));
		await waitFor(() => expect(commands).toContainEqual({ type: "set_model", provider: "anthropic", modelId: "claude-haiku-3-5" }));
		expect(loadModelPreferences().lastModel).toEqual({ provider: "anthropic", modelId: "claude-haiku-3-5" });

		fireEvent.click(q("[data-thinking-picker]")!);
		fireEvent.click(await waitForEl("[data-thinking-option='high']"));
		await waitFor(() => expect(commands).toContainEqual({ type: "set_thinking_level", level: "high" }));
		expect(loadModelPreferences().lastThinking).toBe("high");

		expect(q("[data-mode-pill]")).toBeNull();
		expect(q("[data-runtime-mode='goal']")?.textContent).toBe("Goal");

		fireEvent.click(q<HTMLButtonElement>("[data-hud-telemetry-trigger]")!);
		const contextMeter = q<HTMLButtonElement>("[data-context-usage-meter]")!;
		expect(contextMeter.textContent).toContain("81%");
		fireEvent.click(contextMeter);
		await waitFor(() => expect(commands).toContainEqual({ type: "compact" }));

		await waitFor(() => expect(fakeFiles.request).toHaveBeenCalledWith("fs.list", { root: `${HOME}/repo` }));
		const textarea = q<HTMLTextAreaElement>("[data-agent-composer]")!;
		fireEvent.change(textarea, { target: { value: "Check @auth", selectionStart: 11 } });
		expect((await waitForEl("[data-composer-autocomplete='file']")).textContent).toContain("auth.ts");

		fireEvent.change(textarea, { target: { value: "/rev", selectionStart: 4 } });
		expect((await waitForEl("[data-composer-autocomplete='slash']")).textContent).toContain("/review");
	});
});

describe("WorkspaceView zero-toolbar agent tab strip", () => {
	it("renders compact Browser, Shell, and overflow actions inside TabStrip and hides AgentThreadView's internal header", async () => {
		const commands: AgentCommand[] = [];
		const openBrowser = vi.fn();
		const openShell = vi.fn();
		const onSelectPeer = vi.fn();
		const ws = addTab(addTab(createWorkspace("g1"), fileTab("/home/me/repo/README.md")), agentTab("ag-wire-1"));
		const agent = makeAgent({ runState: "running" });
		const relayEntry: AgentAttachEntry = {
			type: "custom_message",
			id: "e-relay-nav",
			customType: "relay-message",
			display: true,
			timestamp: "2026-12-07T10:00:00.000Z",
			content: "[relay] nav",
			details: {
				id: "m-nav",
				from: { kind: "session", sessionId: "sess-peer-x", handle: "pika-dev", device: "mini" },
				text: "Open chat",
			},
		};
		// Reconnect stale-idle thread cache with a fresh live running roster status.
		const thread = makeThread({ runState: "idle", entries: [relayEntry] });
		const slots: TerminalSlots = { attach: () => {}, resizeEnd: () => {}, command: () => false, offersFit: () => false };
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
			stop: vi.fn(async () => {}),
			archive: vi.fn(async () => {}),
			deleteSession: vi.fn(),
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
				onSelectPeer={onSelectPeer}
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
		const strip = q("[data-tab-strip='g1']")!;
		const agentStripActions = q("[data-agent-actions='agent:ag-wire-1']", strip);
		expect(agentStripActions).not.toBeNull();

		const threadEl = q("[data-agent-thread='ag-wire-1']")!;
		expect(threadEl).not.toBeNull();
		expect(threadEl.getAttribute("data-agent-status")).toBe("running");
		expect(q("header", threadEl)).toBeNull();

		const browserBtn = q<HTMLButtonElement>("[data-open-browser-tab]", agentStripActions!)!;
		const shellBtn = q<HTMLButtonElement>("[data-open-shell-tab]", agentStripActions!)!;
		const overflowBtn = q<HTMLButtonElement>("[data-agent-overflow-menu]", agentStripActions!)!;
		expect(browserBtn.getAttribute("aria-label")).toBe("Open BrowserTab");
		expect(shellBtn.getAttribute("aria-label")).toBe("Open auxiliary ShellTab");
		expect(overflowBtn.getAttribute("aria-label")).toBe("Agent actions");
		expect(q("[data-group-new-terminal='g1']", strip)).not.toBeNull();

		fireEvent.click(browserBtn);
		fireEvent.click(shellBtn);
		expect(openBrowser).toHaveBeenCalledWith("ag-wire-1");
		expect(openShell).toHaveBeenCalledTimes(1);

		fireEvent.click(overflowBtn);
		const menu = await waitForEl("[data-agent-overflow-content]");
		expect(q("[data-agent-cwd]", menu)?.textContent).toBe("~/repo");
		expect(q("[data-agent-pid]", menu)?.textContent).toContain("8123");
		for (const sel of ["[data-agent-new-session]", "[data-agent-archive]", "[data-agent-stop]", "[data-agent-delete]"]) {
			expect(q(sel, menu)).not.toBeNull();
		}

		fireEvent.click(q("[data-agent-compact]", menu)!);
		await waitFor(() => expect(commands).toContainEqual({ type: "compact" }));
		fireEvent.click(q("[data-collaboration-peer-link='@pika-dev']")!);
		expect(onSelectPeer).toHaveBeenCalledWith(expect.objectContaining({ handle: "pika-dev", sessionId: "sess-peer-x" }));

		page.rerender(renderView(activate(ws, "file:/home/me/repo/README.md")));
		expect(q("[data-agent-actions]", strip)).toBeNull();
		expect(q("[data-group-new-terminal='g1']", strip)).not.toBeNull();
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

		fireEvent.change(q("[data-spawn-name]")!, { target: { value: "Audit Worker" } });
		fireEvent.click(q("[data-model-picker-trigger]")!);
		fireEvent.click(await waitForEl("[data-model-row='anthropic/claude-sonnet-4-5']"));
		fireEvent.click(q("[data-thinking-picker]")!);
		fireEvent.click(await waitForEl("[data-thinking-option='xhigh']"));
		fireEvent.click(q("[data-spawn-submit]")!);
		await waitFor(() =>
			expect(onSpawn).toHaveBeenCalledWith({
				profile: { kind: "coding", cwd: `${HOME}/repo` },
				name: "Audit Worker",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				thinking: "xhigh",
			}),
		);
	});
});

describe("WorkspacePage integration: zero-modal Draft Thread & inline Providers modal", () => {
	it("opens zero-modal DraftThreadView, creates isolated worktree, spawns agent, sends prompt, and refreshes models on unified provider save", async () => {
		const newWorktreePath = `${HOME}/worktrees/repo-feat-auth`;
		let catalogCalls = 0;
		let openAiConfigured = false;
		let providersRevision = 0;
		let spawnedAgent: AgentInfo | undefined;
		const repo = gitCheckout("a", `${HOME}/repo`);

		const { client, rpcCalls, view } = await mountWorkspacePage({
			role: "admin",
			checkouts: [repo],
			capabilities: ["terminal", "files", "agent"],
			fetchOverride: (url, init) => {
				if (!url.includes("/api/v1/settings/providers")) return undefined;
				if (init?.method === "PUT") {
					openAiConfigured = true;
					providersRevision += 1;
					return jsonResponse({
						vaultConfigured: true,
						revision: providersRevision,
						snapshotRev: providersRevision,
						updatedAt: Date.now(),
						providers: [
							{
								id: "openai",
								name: "OpenAI",
								kind: "direct",
								api: "openai-completions",
								baseUrl: "https://api.openai.com/v1",
								hasApiKey: true,
								keyHint: "••••1234",
								enabled: true,
								cloudReady: true,
								cloudIssue: null,
								headers: {},
								models: [],
								updatedAt: Date.now(),
							},
						],
						nodes: [],
					});
				}
				return jsonResponse({
					vaultConfigured: true,
					revision: providersRevision,
					snapshotRev: providersRevision,
					updatedAt: null,
					providers: [],
					nodes: [],
				});
			},
			onMessage: (msg, node) => {
				if (!("id" in msg)) return;
				if (msg.type === "agent.list") {
					reply(node, msg.id, { agents: spawnedAgent ? [spawnedAgent] : [] });
					return true;
				}
				if (msg.type === "agent.models") {
					catalogCalls++;
					reply(node, msg.id, {
						providers: SAMPLE_CATALOG.map((p) => (p.providerId === "openai" ? { ...p, configured: openAiConfigured } : p)),
					});
					return true;
				}
				if (msg.type === "worktree.create") {
					const updated = {
						...repo,
						worktrees: [
							...repo.worktrees,
							{ path: newWorktreePath, branch: msg.name, head: "abc1234", isMain: false, prunable: false, locked: false, detached: false },
						],
					};
					reply(node, msg.id, { checkout: updated, worktree: updated.worktrees[1] });
					return true;
				}
				if (msg.type === "agent.spawn") {
					const cwd = msg.profile.kind === "coding" ? msg.profile.cwd : `${HOME}/repo`;
					spawnedAgent = makeAgent({
						agentId: "ag-draft-1",
						sessionId: "sess-draft-1",
						rootSessionId: "sess-draft-1",
						name: "Isolated Auth",
						cwd,
						checkoutId: repo.id,
						worktreePath: cwd,
						provider: msg.provider ?? "anthropic",
						model: msg.model ?? "claude-sonnet-4-5",
						thinking: msg.thinking ?? "medium",
						runState: "running",
					});
					reply(node, msg.id, { agent: spawnedAgent });
					void node.send({ type: "agent.created", agent: spawnedAgent } as NodeMessage);
					return true;
				}
				if (msg.type === "agent.attach") {
					reply(node, msg.id, {
						entries: [],
						hasMoreBefore: false,
						resync: false,
						generation: 1,
						runState: "running",
						availableCommands: [{ name: "herder", description: "Run Herder", source: "extension" }],
					});
					return true;
				}
			},
		});

		await waitFor(() => expect(catalogCalls).toBeGreaterThanOrEqual(1));
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-new-rpc-agent]"));
		const draftEl = await waitForEl("[data-draft-thread]");
		expect(q("[data-agent-spawn-dialog]")).toBeNull();

		fireEvent.click(q("[data-model-picker-trigger]", draftEl)!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-model-connect-provider]"));
		const modelsSettings = await waitForEl("[data-client-settings='models']");
		expect(q("[data-direct-providers-section]", modelsSettings)).toBeNull();
		const callsBeforeSave = catalogCalls;
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-provider-add-direct]", modelsSettings));
		fireEvent.change(q("[data-provider-id='0']", modelsSettings)!, { target: { value: "openai" } });
		fireEvent.change(q("[data-provider-url='0']", modelsSettings)!, { target: { value: "https://api.openai.com/v1" } });
		fireEvent.change(q("[data-provider-key='0']", modelsSettings)!, { target: { value: "sk-test-1234" } });
		fireEvent.click(q("[data-providers-save-bar][data-providers-save] button[type='submit']", modelsSettings)!);
		await waitFor(() => expect(catalogCalls).toBeGreaterThan(callsBeforeSave));

		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(q("[data-client-settings]")).toBeNull());

		fireEvent.click(q("[data-model-picker-trigger]")!);
		fireEvent.click(await waitForEl("[data-model-section='provider:openai'] [data-model-row='openai/gpt-5']"));
		fireEvent.click(q("[data-draft-target-trigger]")!);
		fireEvent.click(await waitForEl("[data-draft-worktree-toggle]"));
		fireEvent.change(await waitForEl<HTMLInputElement>("[data-draft-branch-input]"), { target: { value: "feat/auth" } });
		fireEvent.keyDown(q("[data-draft-branch-input]")!, { key: "Enter" });
		expect(q("[data-mode-pill]")).toBeNull();
		fireEvent.change(q<HTMLTextAreaElement>("[data-agent-composer]")!, { target: { value: "Implement OAuth callback" } });
		fireEvent.click(q("[data-agent-send]")!);

		await waitFor(() => expect(q("[data-agent-thread='ag-draft-1']")).not.toBeNull());
		expect(q("[data-draft-thread]")).toBeNull();
		expect(q("[data-agent-thread='ag-draft-1'] header")).toBeNull();
		expect(q("[data-workspace-header]")).toBeNull();
		expect(q("[data-tab-strip]")).toBeNull();
		expect(q("[data-workspace-bar] [data-agent-overflow-menu]")).not.toBeNull();
		expect(q("[data-workspace-bar] [data-agent-header-status='running']")?.textContent).toContain("Working");

		await waitFor(() => {
			const cmds = rpcCalls
				.filter((m): m is Extract<ClientMessage, { type: "agent.command" }> => m.type === "agent.command")
				.map((m) => m.command);
			expect(cmds).toEqual([{ type: "prompt", message: "Implement OAuth callback" }]);
		});

		const createIdx = rpcCalls.findIndex((m) => m.type === "worktree.create");
		const spawnIdx = rpcCalls.findIndex((m) => m.type === "agent.spawn");
		const firstCmdIdx = rpcCalls.findIndex((m) => m.type === "agent.command");
		expect(createIdx).toBeGreaterThan(-1);
		expect(spawnIdx).toBeGreaterThan(createIdx);
		expect(firstCmdIdx).toBeGreaterThan(spawnIdx);
		expect(rpcCalls[spawnIdx]).toMatchObject({ profile: { kind: "coding", cwd: newWorktreePath }, provider: "openai", model: "gpt-5" });
		expect(localStorage.getItem(MODEL_PREFS_STORAGE_KEY)).toContain("openai/gpt-5");

		view.unmount();
		client.dispose();
		await act(() => settle(10));
	});

	it("wires live onSelectChatroom, WorkspaceView + Companion onChangeServiceTier, and draft serviceTier spawn RPCs end-to-end", async () => {
		const fake = await FakeNode.create("n1");
		const repo = gitCheckout("a", `${HOME}/repo`);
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

		const { rpcCalls } = wireFakeNodeRpc(fake, {
			role: "admin",
			checkouts: [repo],
			agents: agentsList,
			catalog: hudCatalog,
			capabilities: ["terminal", "files", "agent"],
			onMessage: (msg, node) => {
				if (!("id" in msg)) return;
				if (msg.type === "agent.attach") {
					const entries =
						msg.agentId === "ag-live-hud"
							? [{ id: "lang-pin-1", parentId: null, type: "custom", customType: "language", data: { base: "简体中文" } }]
							: [];
					reply(node, msg.id, {
						entries,
						hasMoreBefore: false,
						resync: false,
						generation: 1,
						runState: "idle",
						agent: agentsList.find((a) => a.agentId === msg.agentId),
					});
					return true;
				}
				if (msg.type === "agent.command" && msg.command.type === "prompt") {
					reply(node, msg.id, { response: { command: "prompt", data: { disposition: "handled" } } });
					return true;
				}
				if (msg.type === "agent.command" && msg.command.type === "set_service_tier") {
					const idx = agentsList.findIndex((item) => item.agentId === msg.agentId);
					const updated: AgentInfo = { ...(idx >= 0 ? agentsList[idx]! : liveAgent), serviceTier: msg.command.serviceTier };
					if (idx >= 0) agentsList[idx] = updated;
					if (updated.agentId === liveAgent.agentId) liveAgent = updated;
					reply(node, msg.id, { response: { command: "set_service_tier", data: { serviceTier: msg.command.serviceTier } } });
					void node.send({ type: "agent.status", agent: updated } as NodeMessage);
					return true;
				}
				if (msg.type === "agent.spawn") {
					const seq = agentsList.length;
					const cwd = msg.profile.kind === "coding" ? msg.profile.cwd : `${HOME}/repo`;
					const created = makeAgent({
						agentId: `ag-spawned-${seq}`,
						sessionId: `sess-spawned-${seq}`,
						rootSessionId: `sess-spawned-${seq}`,
						name: `Draft ${seq}`,
						cwd,
						checkoutId: repo.id,
						worktreePath: cwd,
						provider: msg.provider ?? "openai",
						model: msg.model ?? "gpt-6.2-astra",
						...(msg.serviceTier ? { serviceTier: msg.serviceTier } : {}),
					});
					agentsList.unshift(created);
					reply(node, msg.id, { agent: created });
					void node.send({ type: "agent.created", agent: created } as NodeMessage);
					return true;
				}
			},
		});

		const { store } = await pinFakeNode(fake, "mac");
		let client: NodesClient | undefined;
		const factory = (opts: ConstructorParameters<typeof NodesClient>[0]) => {
			client = new NodesClient({ ...opts, store, socket: { create: socketTo(fake) } });
			return client;
		};
		const fakeFetch = defaultWorkspaceFetch((url) => {
			if (url.includes("/api/health")) return jsonResponse({ ok: true, version: "0.4.0", basePath: "/", features: ["nodes", "relay"] });
			if (url.includes("/api/v1/relay/rooms/")) return jsonResponse({ room: { name: "ws-auth", members: [] }, messages: [] });
			if (url.includes("/api/v1/relay/")) return jsonResponse({ items: [] });
			return undefined;
		});

		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<LocationProbe />
				<Routes>
					<Route path="/workspace/chatrooms/:room?" element={<WorkspacePage />} />
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			fakeFetch,
			"/workspace/n1",
		);

		const threadEl = await waitForEl("[data-agent-thread='ag-live-hud']");
		await waitFor(() => expect(q("[data-hud-tps]", threadEl)?.textContent).toBe("72"));
		expect(q("[data-hud-variant='strip']", threadEl)).not.toBeNull();

		// Live thread displays its pinned language and switches via `/language <name>` without touching Settings.
		await waitFor(() => expect(q("[data-language-picker]", threadEl)?.getAttribute("data-active-language")).toBe("简体中文"));
		fireEvent.click(q<HTMLButtonElement>("[data-language-picker]", threadEl)!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-language-option='English']"));
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(
				expect.objectContaining({
					type: "agent.command",
					agentId: "ag-live-hud",
					command: { type: "prompt", message: "/language English" },
				}),
			),
		);
		expect(q("[data-language-picker]", threadEl)?.getAttribute("data-active-language")).toBe("English");

		const toggleHighlightsBtn = await waitForEl<HTMLButtonElement>("[data-toggle-highlights]");
		// Unread chatroom telemetry lights the Inspector button activity dot while closed.
		expect(toggleHighlightsBtn.querySelector(".bg-blue-glyph")).not.toBeNull();
		fireEvent.click(toggleHighlightsBtn);
		fireEvent.click(await waitForEl<HTMLButtonElement>('[data-highlights-summary="chatrooms"]'));
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-highlights-chatroom='ws-auth']"));
		await waitForEl("[data-inspector-room-view='ws-auth']");
		expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1");
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-inspector-open-full-room='ws-auth']"));
		await waitFor(() => expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/chatrooms/ws-auth"));

		fireEvent.click(q("[data-rail-domain='agents']")!);
		await waitFor(() => expect(q("[data-agent-thread='ag-live-hud']")).not.toBeNull());

		fireEvent.click(q("[data-agent-thread='ag-live-hud'] [data-model-picker-trigger]")!);
		fireEvent.click(q("[data-switch-tier='fast']")!);
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(
				expect.objectContaining({
					type: "agent.command",
					agentId: "ag-live-hud",
					command: { type: "set_service_tier", serviceTier: "fast" },
				}),
			),
		);
		await waitFor(() => expect(q("[data-agent-thread='ag-live-hud'] [data-hud-tier-pill]")?.textContent).toContain("Fast"));

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-new-rpc-agent]"));
		const mainDraft = await waitForEl("[data-tab-body] [data-draft-thread]");
		// Set response language AFTER DraftThreadView mounted to verify fresh read on submit (no stale state).
		saveDefaultLanguage("简体中文");
		fireEvent.click(q("[data-model-picker-trigger]", mainDraft)!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-switch-tier='flex']"));
		fireEvent.click(q("[data-model-row='openai/gpt-6.2-astra']")!);
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]", mainDraft)!, { target: { value: "Spawn flex main draft" } });
		fireEvent.click(q("[data-composer-send]", mainDraft)!);
		await waitFor(() => {
			const spawnCall = rpcCalls.find((m): m is Extract<ClientMessage, { type: "agent.spawn" }> => m.type === "agent.spawn");
			expect(spawnCall?.serviceTier).toBe("flex");
			expect(spawnCall?.language).toBe("简体中文");
		});
		saveDefaultLanguage(undefined);
		await waitFor(() => expect(q("[data-agent-thread='ag-spawned-1']")).not.toBeNull());

		fireEvent.click(q("[data-mode-switcher-trigger]")!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-major-mode='code']"));
		const companionThread = await waitForEl("[data-companion-agent] [data-agent-thread='ag-spawned-1']");
		fireEvent.click(q("[data-model-picker-trigger]", companionThread)!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-switch-tier='standard']"));
		await waitFor(() =>
			expect(rpcCalls).toContainEqual(
				expect.objectContaining({
					type: "agent.command",
					agentId: "ag-spawned-1",
					command: { type: "set_service_tier", serviceTier: "standard" },
				}),
			),
		);
		await waitFor(() => {
			expect(q("[data-switch-tier='standard']")?.getAttribute("aria-pressed")).toBe("true");
			expect(client?.getSnapshot().nodes[0]?.agents?.find((item) => item.agentId === "ag-spawned-1")?.serviceTier).toBe("standard");
		});

		fireEvent.click(q("[data-companion-session-picker]")!);
		fireEvent.click(await waitForEl("[data-companion-new-session]"));
		const companionDraft = await waitForEl("[data-companion-agent] [data-draft-thread]");
		fireEvent.click(q("[data-model-picker-trigger]", companionDraft)!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-switch-tier='fast']"));
		// Override language for this draft directly in its composer picker without altering Settings.
		fireEvent.click(q<HTMLButtonElement>("[data-language-picker]", companionDraft)!);
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-language-option='日本語']"));
		fireEvent.change(q<HTMLTextAreaElement>("[data-composer-textarea]", companionDraft)!, { target: { value: "Spawn fast companion" } });
		fireEvent.click(q("[data-composer-send]", companionDraft)!);

		await waitFor(() => {
			const spawns = rpcCalls.filter((m): m is Extract<ClientMessage, { type: "agent.spawn" }> => m.type === "agent.spawn");
			expect(spawns.map((m) => m.serviceTier)).toEqual(["flex", "fast"]);
			expect(spawns.map((m) => m.language)).toEqual(["简体中文", "日本語"]);
		});

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});
});
