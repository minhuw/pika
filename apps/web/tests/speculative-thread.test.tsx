import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isSpeculativeAgentId, type NodesClient, type OptimisticUserPrompt } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo, ClientMessage, NodeMessage } from "../src/nodes/contract";
import { ConversationCanvas } from "../src/nodes/workspace/ConversationsView";
import { addTab, agentTab, tabOfAgent } from "../src/nodes/workspace/model";
import { NodeWorkspaces } from "../src/nodes/workspace/store";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { gitCheckout } from "./support/checkouts";
import { type FakeNode, nodeCrypto } from "./support/fakeNode";
import { installMatchMedia } from "./support/media";
import {
	createDeferred,
	DEFAULT_HOME,
	FAKE_TIMERS_OPTS,
	flushAsync,
	makeAgent as baseAgent,
	makeAgentEntry,
	makeConversation as baseConv,
	makeNodeView,
	makeThread,
	reply,
	replyError,
	waitUntil,
} from "./support/workspace";
import { mountWorkspacePage } from "./support/workspaceMount";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => localStorage.clear());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const HOME = DEFAULT_HOME;
const makeAgent = (overrides: Partial<AgentInfo> = {}) =>
	baseAgent({ agentId: "ag-real-1", name: "Real Agent", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium", pid: 4242, ...overrides });
const makeConv = (overrides: Partial<AgentInfo> = {}) =>
	baseConv({ agentId: "conv-real-1", name: "CRDT Discussion", provider: "anthropic", model: "claude-sonnet-4-5", thinking: "medium", pid: 4242, conversationTools: { memory: true, web: false, browser: false, mcp: false }, ...overrides });
const makeUserEntry = (id: string, text: string): AgentAttachEntry => makeAgentEntry(id, "user", text, { timestamp: "2026-12-07T09:00:00.000Z" });
const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel);
const qa = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelectorAll<T>(sel);
const waitForEl = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) =>
	waitFor(() => {
		const el = root.querySelector<T>(sel);
		if (!el) throw new Error(`${sel} missing`);
		return el;
	});
const seedCompanionLayout = () =>
	localStorage.setItem("pika.nodes.layout", JSON.stringify({ domain: "agents", majorMode: "code", companionOpen: true, railOpen: true, sidebar: "files" }));
const attachRes = (runState: AgentInfo["runState"] = "running", entries: AgentAttachEntry[] = []) =>
	({ entries, hasMoreBefore: false, resync: false, generation: 1, runState });
const emitEntry = (fake: FakeNode, agentId: string, entry: AgentAttachEntry) =>
	act(async () => {
		await fake.send({ type: "agent.event", agentId, generation: 1, event: { type: "entry_appended", entry } } as NodeMessage);
	});
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });

async function openDraft() {
	fireEvent.click(await waitForEl<HTMLButtonElement>("[data-new-rpc-agent]"));
	await waitFor(() => expect(q("[data-draft-thread]")).not.toBeNull());
}

function sendAgentPrompt(text: string, root: ParentNode = document) {
	const ta = q<HTMLTextAreaElement>("[data-agent-composer]", root)!;
	fireEvent.change(ta, { target: { value: text } });
	fireEvent.click(q<HTMLButtonElement>("[data-agent-send]", root)!);
	return ta;
}

function sendConvPrompt(text: string, root: ParentNode = document) {
	const input = q<HTMLTextAreaElement>("[data-conversation-input]", root)!;
	fireEvent.change(input, { target: { value: text } });
	fireEvent.click(q<HTMLButtonElement>("[data-conversation-send]", root)!);
	return input;
}

interface HarnessOptions {
	initialAgents?: AgentInfo[];
	capabilities?: string[];
	initialPath?: string;
	onSpawn?: (msg: Extract<ClientMessage, { type: "agent.spawn" }>, node: FakeNode) => void;
	onSpawnConversation?: (msg: Extract<ClientMessage, { type: "conversation.spawn" }>, node: FakeNode) => void;
	onWorktreeCreate?: (msg: Extract<ClientMessage, { type: "worktree.create" }>, node: FakeNode) => void;
	onAttach?: (msg: Extract<ClientMessage, { type: "agent.attach" }>, node: FakeNode) => void;
	onCommand?: (msg: Extract<ClientMessage, { type: "agent.command" }>, node: FakeNode) => void;
	onStop?: (msg: Extract<ClientMessage, { type: "agent.stop" }>, node: FakeNode) => void;
}

function mountWorkspaceHarness(options: HarnessOptions = {}) {
	return mountWorkspacePage({
		role: "admin",
		waitForCatalog: true,
		agents: options.initialAgents ?? [],
		capabilities: ["agent", "checkouts", ...(options.capabilities ?? [])],
		initialPath: options.initialPath ?? "/workspace/n1",
		onMessage: (msg, node) => {
			if (msg.type === "worktree.create" && options.onWorktreeCreate) { options.onWorktreeCreate(msg, node); return true; }
			if (msg.type === "agent.spawn" && options.onSpawn) { options.onSpawn(msg, node); return true; }
			if (msg.type === "conversation.spawn" && options.onSpawnConversation) { options.onSpawnConversation(msg, node); return true; }
			if (msg.type === "agent.attach" && options.onAttach) { options.onAttach(msg, node); return true; }
			if (msg.type === "agent.command" && options.onCommand) { options.onCommand(msg, node); return true; }
			if (msg.type === "agent.stop" && options.onStop) { options.onStop(msg, node); return true; }
		},
	});
}

describe("Phase 3: Speculative ThreadTabShell, Store-Owned Optimistic Prompts & 0-Unmount FLIP Handoff", () => {
	it("renders 0ms user bubble, preserves ComposerDock mountCount === 1 & focus, runs FLIP + staged status across 300ms RTT + 1.2s cold fork, and preserves bubble DOM identity via handoffKeys", async () => {
		let spawnMsgId: string | null = null;
		let attachMsgId: string | null = null;
		let promptMsgId: string | null = null;
		const spawned = makeAgent({ agentId: "ag-cold-1", name: "Auth Refactor", runState: "running" });

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				spawnMsgId = msg.id;
				agents.push(spawned);
				setTimeout(() => {
					reply(node, msg.id, { agent: spawned });
					void node.send({ type: "agent.created", agent: spawned } as NodeMessage);
				}, 1200);
			},
			onAttach: (msg, node) => {
				attachMsgId = msg.id;
				setTimeout(() => reply(node, msg.id, attachRes("running")), 300);
			},
			onCommand: (msg, node) => {
				promptMsgId = msg.id;
				setTimeout(() => reply(node, msg.id, { response: { command: msg.command.type } }), 300);
			},
		});

		await openDraft();
		const dockBefore = q("[data-composer-dock]")!;
		const textareaBefore = q<HTMLTextAreaElement>("[data-agent-composer]")!;
		const slotEl = q("[data-thread-composer-slot]")!;
		expect(dockBefore).not.toBeNull();
		expect(textareaBefore).not.toBeNull();

		vi.spyOn(slotEl, "getBoundingClientRect").mockImplementation(() => {
			const top = slotEl.getAttribute("data-thread-composer-slot") === "draft" ? 240 : 600;
			return { x: 0, y: top, top, left: 0, bottom: top + 120, right: 760, width: 760, height: 120, toJSON: () => ({}) } as DOMRect;
		});

		let dockMountEvents = 1;
		const observer = new MutationObserver((records) => {
			for (const rec of records) {
				for (const added of rec.addedNodes) {
					if (added instanceof HTMLElement && (added.matches("[data-composer-dock]") || added.querySelector("[data-composer-dock]"))) dockMountEvents++;
				}
			}
		});
		observer.observe(q("[data-workspace]")!, { childList: true, subtree: true });

		vi.useFakeTimers(FAKE_TIMERS_OPTS);
		act(() => textareaBefore.focus());
		expect(document.activeElement).toBe(textareaBefore);

		act(() => { fireEvent.change(textareaBefore, { target: { value: "Refactor auth middleware" } }); });
		act(() => { fireEvent.click(q<HTMLButtonElement>("[data-agent-send]")!); });
		await waitUntil(() => spawnMsgId !== null, "agent.spawn RPC");

		// t = 0ms (during 1.2s cold fork)
		expect(q("[data-draft-thread]")).toBeNull();
		const pendingThreadEl = q("[data-agent-thread]");
		expect(pendingThreadEl).not.toBeNull();
		expect(isSpeculativeAgentId(pendingThreadEl?.getAttribute("data-agent-thread") ?? undefined)).toBe(true);

		const bubbleAtZero = q("[data-agent-optimistic-prompt]");
		expect(bubbleAtZero).not.toBeNull();
		expect(bubbleAtZero?.textContent).toContain("Refactor auth middleware");
		expect(bubbleAtZero?.className).toContain("pika-bubble-morph");
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		expect(q("[data-agent-composer]")).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);
		expect(textareaBefore.value).toBe("");
		expect(textareaBefore.disabled).toBe(false);
		expect(dockMountEvents).toBe(1);
		expect(slotEl.style.transition).toContain("240ms");
		expect(slotEl.style.transition).toContain("--ease-out-quint");

		// Quiet window (< 200ms) -> then staged status at 250ms
		expect(q("[data-agent-pending-status]")).toBeNull();
		await advance(100);
		expect(q("[data-agent-pending-status]")).toBeNull();
		await advance(150);
		expect(q("[data-agent-pending-status]")?.textContent).toContain("Starting agent…");
		expect(spawnMsgId).not.toBeNull();

		// t = 1200ms: spawn resolves -> promotes pending -> ag-cold-1
		await advance(950);
		await waitUntil(() => q("[data-agent-thread='ag-cold-1']") !== null && attachMsgId !== null, "ag-cold-1 promotion & attach RPC");
		expect(q("[data-agent-thread='ag-cold-1']")).not.toBeNull();
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		expect(q("[data-agent-composer]")).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);
		expect(dockMountEvents).toBe(1);
		expect(q("[data-agent-optimistic-prompt]")).toBe(bubbleAtZero);
		expect(qa("[data-agent-row]").length).toBe(1);
		expect(attachMsgId).not.toBeNull();
		expect(q("[data-agent-pending-status]")?.textContent).toContain("Hydrating session…");

		// t = 1500ms: attach resolves, then command sends (300ms RTT)
		await advance(300);
		await waitUntil(() => promptMsgId !== null, "initial prompt agent.command RPC");
		expect(promptMsgId).not.toBeNull();
		await advance(300);
		await waitUntil(
			() => (client.getSnapshot().nodes[0]?.agentThreads?.get("ag-cold-1")?.optimisticPrompts?.[0]?.settled ?? false) === true,
			"prompt command ACK",
		);

		const surfaceIdBefore = bubbleAtZero?.getAttribute("data-user-surface");
		expect(surfaceIdBefore).toBeTruthy();
		await emitEntry(fake, "ag-cold-1", makeUserEntry("u-entry-1", "Refactor auth middleware"));
		await waitUntil(() => q("[data-entry-id='u-entry-1']") !== null, "persisted user entry");

		const persistedBubble = q("[data-entry-id='u-entry-1']");
		expect(persistedBubble).not.toBeNull();
		expect(persistedBubble).toBe(bubbleAtZero);
		expect(persistedBubble?.getAttribute("data-user-surface")).toBe(surfaceIdBefore);
		expect(persistedBubble?.className).not.toContain("pika-bubble-morph");
		expect(q("[data-agent-optimistic-prompt]")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", "ag-cold-1").handoffKeys.get("u-entry-1")).toBe(surfaceIdBefore);

		observer.disconnect();
		view.unmount();
	});

	it.each([true, false])(
		"produces zero duplicate rail rows when agent.created arrives BEFORE agent.spawn reply (includeClientNonce=%s)",
		async (includeClientNonce) => {
			const spawnReplyGate = createDeferred<void>();
			const createdAgent = makeAgent({
				agentId: includeClientNonce ? "ag-race-n" : "ag-race-n1",
				sessionId: "sess-race",
				rootSessionId: "sess-race",
				name: includeClientNonce ? "Race N" : "Race N-1",
				runState: "running",
			});

			let liveClient: NodesClient | undefined;
			const { client, agents, view } = await mountWorkspaceHarness({
				onSpawn: (msg, node) => {
					agents.push(createdAgent);
					const pending = liveClient?.getSnapshot().nodes[0]?.agents?.find((a) => isSpeculativeAgentId(a.agentId));
					const activeNonce = pending ? liveClient?.getSpeculativeNonce("n1", pending.agentId) : undefined;
					void node.send((includeClientNonce && activeNonce
						? { type: "agent.created", agent: createdAgent, clientNonce: activeNonce }
						: { type: "agent.created", agent: createdAgent }) as NodeMessage);
					void spawnReplyGate.promise.then(() => reply(node, msg.id, { agent: createdAgent }));
				},
			});
			liveClient = client;

			await openDraft();
			const dockBefore = q("[data-composer-dock]")!;
			sendAgentPrompt("Race order test");

			await waitFor(() => expect(q(`[data-agent-thread='${createdAgent.agentId}']`)).not.toBeNull());
			expect(q("[data-composer-dock]")).toBe(dockBefore);
			expect(qa("[data-agent-row]").length).toBe(1);
			expect(client.getSnapshot().nodes[0]?.agents?.length).toBe(1);
			expect(qa("[data-agent-optimistic-prompt]").length).toBe(1);

			spawnReplyGate.resolve();
			await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get(createdAgent.agentId)?.optimisticPrompts?.[0]?.settled).toBe(true));
			expect(qa("[data-agent-row]").length).toBe(1);
			expect(client.getSnapshot().nodes[0]?.agents?.length).toBe(1);
			expect(q("[data-composer-dock]")).toBe(dockBefore);
			view.unmount();
		},
	);

	it("does NOT yank navigation when user switches tabs mid-spawn, and preserves store-owned optimistic prompts across tab switches during spawn and hibernated wake", async () => {
		const existingAgent = makeAgent({ agentId: "ag-existing", name: "Existing Agent", runState: "idle" });
		const hibernatedAgent = makeAgent({ agentId: "ag-hib", name: "Hibernated Agent", runState: "hibernated" });
		const bgSpawned = makeAgent({ agentId: "ag-bg-1", name: "Background Spawn", runState: "running" });

		const spawnGate = createDeferred<void>();
		const hibCmdGate = createDeferred<void>();
		const { agents, view } = await mountWorkspaceHarness({
			initialAgents: [existingAgent, hibernatedAgent],
			onSpawn: (msg, node) => {
				agents.push(bgSpawned);
				void spawnGate.promise.then(() => {
					reply(node, msg.id, { agent: bgSpawned });
					void node.send({ type: "agent.created", agent: bgSpawned } as NodeMessage);
				});
			},
			onCommand: (msg, node) => {
				const sendReply = () => reply(node, msg.id, { response: { command: msg.command.type } });
				if (msg.agentId === "ag-hib") void hibCmdGate.promise.then(sendReply);
				else sendReply();
			},
		});

		await openDraft();
		sendAgentPrompt("Build distributed cache");
		await waitFor(() => expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Build distributed cache"));

		// Switch away mid-spawn to ag-existing via left rail.
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-agent-row*='ag-existing']"));
		await waitFor(() => expect(q("[data-agent-thread='ag-existing']")).not.toBeNull());
		expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:ag-existing");

		// Resolve spawn while viewing ag-existing -> must not yank navigation.
		spawnGate.resolve();
		await waitFor(() => expect(q("[data-agent-row*='ag-bg-1']")).not.toBeNull());
		expect(q("[data-agent-thread='ag-existing']")).not.toBeNull();
		expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:ag-existing");

		// Switch to ag-bg-1 -> store-owned bubble persists.
		fireEvent.click(q<HTMLButtonElement>("[data-agent-row*='ag-bg-1']")!);
		await waitFor(() => expect(q("[data-agent-thread='ag-bg-1']")).not.toBeNull());
		expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Build distributed cache");

		// Hibernated ag-hib wake -> bubble survives tab switch and composer stays unlocked.
		fireEvent.click(q<HTMLButtonElement>("[data-agent-row*='ag-hib']")!);
		await waitFor(() => expect(q("[data-agent-thread='ag-hib']")).not.toBeNull());
		const hibComposer = sendAgentPrompt("Wake up and inspect logs");
		await waitFor(() => expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Wake up and inspect logs"));
		expect(hibComposer.value).toBe("");
		expect(hibComposer.disabled).toBe(false);

		fireEvent.click(q<HTMLButtonElement>("[data-agent-row*='ag-existing']")!);
		await waitFor(() => expect(q("[data-agent-thread='ag-existing']")).not.toBeNull());
		fireEvent.click(q<HTMLButtonElement>("[data-agent-row*='ag-hib']")!);
		await waitFor(() => expect(q("[data-agent-thread='ag-hib']")).not.toBeNull());
		expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Wake up and inspect logs");

		hibCmdGate.resolve();
		view.unmount();
	});

	it("cleans up gracefully when the pending tab is closed mid-spawn (stops late-resolving agent, sends no prompt)", async () => {
		const lateSpawned = makeAgent({ agentId: "ag-late-cancel", name: "Cancelled Late", runState: "running" });
		const spawnGate = createDeferred<void>();
		const stoppedIds: string[] = [];
		const promptedAgentIds: string[] = [];

		const { client, agents, view } = await mountWorkspaceHarness({
			initialAgents: [makeAgent({ agentId: "ag-keep", name: "Keep Me", runState: "idle" })],
			onSpawn: (msg, node) => {
				agents.push(lateSpawned);
				void spawnGate.promise.then(() => reply(node, msg.id, { agent: lateSpawned }));
			},
			onCommand: (msg, node) => {
				promptedAgentIds.push(msg.agentId);
				reply(node, msg.id, { response: { command: msg.command.type } });
			},
			onStop: (msg, node) => {
				stoppedIds.push(msg.agentId);
				reply(node, msg.id, { stopped: true });
			},
		});

		await openDraft();
		sendAgentPrompt("Cancel me before spawn finishes");
		const pendingId = await waitFor(() => {
			const id = q("[data-agent-thread]")?.getAttribute("data-agent-thread") ?? undefined;
			if (!isSpeculativeAgentId(id)) throw new Error("pending not open");
			return id!;
		});

		fireEvent.keyDown(window, { key: "w", ctrlKey: true, shiftKey: true, altKey: true });
		fireEvent.keyDown(window, { key: "w", metaKey: true, ctrlKey: true });
		await waitFor(() => expect((client.getSnapshot().nodes[0]?.agents ?? []).some((a) => a.agentId === pendingId)).toBe(false));
		expect(q(`[data-agent-thread='${pendingId}']`)).toBeNull();

		spawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain("ag-late-cancel"));
		expect(promptedAgentIds).not.toContain("ag-late-cancel");
		expect(q("[data-agent-thread='ag-late-cancel']")).toBeNull();
		view.unmount();
	});

	it("rolls back cleanly on spawn failure and worktree.create failure, restoring draft text, attached images, inline error, and focus without corrupting real agents", async () => {
		const spawnFailGate = createDeferred<void>();
		const worktreeFailGate = createDeferred<void>();

		const { client, view } = await mountWorkspaceHarness({
			initialAgents: [makeAgent({ agentId: "ag-intact", name: "Intact Agent", runState: "idle" })],
			onSpawn: (msg, node) => void spawnFailGate.promise.then(() => replyError(node, msg.id, "spawn_failed", "Spawn quota exceeded")),
			onWorktreeCreate: (msg, node) => void worktreeFailGate.promise.then(() => replyError(node, msg.id, "worktree_failed", "Branch feat/bad already exists")),
		});

		await openDraft();
		const dockBefore = q("[data-composer-dock]")!;
		const textarea = q<HTMLTextAreaElement>("[data-agent-composer]")!;
		const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "diagram.png", { type: "image/png" });
		fireEvent.change(q<HTMLInputElement>("[data-composer-file-input]")!, { target: { files: [pngFile] } });
		await waitFor(() => expect(q("[data-composer-image-chip='0']")).not.toBeNull());

		sendAgentPrompt("Deploy emergency fix");
		await waitFor(() => {
			const bubble = q("[data-agent-optimistic-prompt]");
			expect(bubble?.textContent).toContain("Deploy emergency fix");
			expect(bubble?.textContent).toContain("1 attached image(s)");
		});
		expect(textarea.value).toBe("");

		spawnFailGate.resolve();
		await waitFor(() => expect(q("[data-draft-thread]")).not.toBeNull());
		await waitFor(() => expect(q("[data-composer-error]")?.textContent).toContain("Spawn quota exceeded"));
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		expect(q("[data-agent-composer]")).toBe(textarea);
		expect(textarea.value).toBe("Deploy emergency fix");
		expect(q("[data-composer-image-chip='0']")).not.toBeNull();
		expect(document.activeElement).toBe(textarea);
		expect((client.getSnapshot().nodes[0]?.agents ?? []).map((a) => a.agentId)).toEqual(["ag-intact"]);

		// Worktree failure rollback
		fireEvent.click(q("[data-draft-worktree-toggle]")!);
		fireEvent.change(await waitForEl<HTMLInputElement>("[data-draft-branch-input]"), { target: { value: "feat/bad" } });
		fireEvent.click(q<HTMLButtonElement>("[data-agent-send]")!);

		await waitFor(() => expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Deploy emergency fix"));
		worktreeFailGate.resolve();
		await waitFor(() => expect(q("[data-draft-thread]")).not.toBeNull());
		await waitFor(() => expect(q("[data-composer-error]")?.textContent).toContain("Branch feat/bad already exists"));
		expect(textarea.value).toBe("Deploy emergency fix");
		expect(q("[data-composer-image-chip='0']")).not.toBeNull();
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		view.unmount();
	});

	it("gives CompanionAgentPane full 0-unmount speculative handoff + spawn failure rollback parity", async () => {
		seedCompanionLayout();
		let spawnAttempt = 0;
		const compSpawnGate = createDeferred<void>();
		const compFailGate = createDeferred<void>();
		const compAgent = makeAgent({ agentId: "ag-comp-1", name: "Companion Thread", runState: "running" });

		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				if (++spawnAttempt === 1) {
					agents.push(compAgent);
					void compSpawnGate.promise.then(() => {
						reply(node, msg.id, { agent: compAgent });
						void node.send({ type: "agent.created", agent: compAgent } as NodeMessage);
					});
				} else {
					void compFailGate.promise.then(() => replyError(node, msg.id, "spawn_failed", "Companion spawn failed"));
				}
			},
		});

		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		const dockBefore = q("[data-composer-dock]", companionPane)!;
		const textareaBefore = q<HTMLTextAreaElement>("[data-agent-composer]", companionPane)!;
		textareaBefore.focus();
		expect(document.activeElement).toBe(textareaBefore);

		sendAgentPrompt("Review this component", companionPane);
		await waitFor(() => expect(q("[data-agent-optimistic-prompt]", companionPane)?.textContent).toContain("Review this component"));
		expect(q("[data-composer-dock]", companionPane)).toBe(dockBefore);
		expect(q("[data-agent-composer]", companionPane)).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);

		compSpawnGate.resolve();
		await waitFor(() => expect(q("[data-agent-thread='ag-comp-1']", companionPane)).not.toBeNull());
		expect(q("[data-composer-dock]", companionPane)).toBe(dockBefore);
		expect(q("[data-agent-composer]", companionPane)).toBe(textareaBefore);

		fireEvent.click(q<HTMLButtonElement>("[data-companion-session-picker]", companionPane)!);
		fireEvent.click(await waitForEl("[data-companion-new-session]"));
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());

		sendAgentPrompt("Companion rollback prompt", companionPane);
		await waitFor(() => expect(q("[data-agent-optimistic-prompt]", companionPane)?.textContent).toContain("Companion rollback prompt"));
		compFailGate.resolve();
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		await waitFor(() => expect(q("[data-composer-error]", companionPane)?.textContent).toContain("Companion spawn failed"));
		expect(q<HTMLTextAreaElement>("[data-agent-composer]", companionPane)?.value).toBe("Companion rollback prompt");
		view.unmount();
	});

	it("transitions ConversationCanvas at t = 0ms with optimistic bubble, delayed status, handoffKeys continuity, never flashing empty copy, and rolls back cleanly on spawn failure", async () => {
		let convAttempt = 0;
		let convCmdReceived = false;
		const convAgent = makeConv({ agentId: "conv-live-1", name: "CRDT Primer", runState: "running" });

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			capabilities: ["conversation"],
			onSpawnConversation: (msg, node) => {
				if (++convAttempt === 1) {
					agents.push(convAgent);
					setTimeout(() => {
						reply(node, msg.id, { agent: convAgent });
						void node.send({ type: "agent.created", agent: convAgent } as NodeMessage);
					}, 1200);
				} else {
					setTimeout(() => replyError(node, msg.id, "conversation_failed", "Conversation worker unavailable"), 300);
				}
			},
			onCommand: (msg, node) => {
				convCmdReceived = true;
				setTimeout(() => reply(node, msg.id, { response: { command: msg.command.type } }), 300);
			},
		});

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-rail-domain='conversations']"));
		await waitFor(() => expect(q("[data-conversation-draft-empty]")).not.toBeNull());
		vi.useFakeTimers(FAKE_TIMERS_OPTS);

		const input = q<HTMLTextAreaElement>("[data-conversation-input]")!;
		act(() => {
			input.focus();
			fireEvent.change(input, { target: { value: "Explain CRDTs in 3 bullets" } });
		});
		act(() => { fireEvent.click(q<HTMLButtonElement>("[data-conversation-send]")!); });
		await waitUntil(() => convAttempt === 1, "first conversation.spawn RPC");

		expect(input.value).toBe("");
		expect(q("[data-conversation-draft-empty]")).toBeNull();
		expect(q("[data-conversation-empty]")).toBeNull();
		const bubbleAtZero = q("[data-conversation-optimistic-prompt]");
		expect(bubbleAtZero).not.toBeNull();
		expect(bubbleAtZero?.textContent).toContain("Explain CRDTs in 3 bullets");
		expect(bubbleAtZero?.className).toContain("pika-bubble-morph");
		expect(q("[data-conversation-pending-status]")).toBeNull();

		await advance(250);
		expect(q("[data-conversation-pending-status]")?.textContent).toContain("Starting conversation…");

		await advance(950);
		await waitUntil(() => q("[data-conversation-id='conv-live-1']") !== null && convCmdReceived, "conv-live-1 promotion & initial prompt RPC");
		expect(q("[data-conversation-id='conv-live-1']")).not.toBeNull();
		expect(q("[data-conversation-empty]")).toBeNull();
		expect(q("[data-conversation-optimistic-prompt]")).toBe(bubbleAtZero);

		await advance(300);
		await waitUntil(
			() => (client.getSnapshot().nodes[0]?.agentThreads?.get("conv-live-1")?.optimisticPrompts?.[0]?.settled ?? false) === true,
			"conversation command ACK",
		);
		await emitEntry(fake, "conv-live-1", makeUserEntry("conv-u-1", "Explain CRDTs in 3 bullets"));
		await waitUntil(() => q("[data-entry-id='conv-u-1']") !== null, "persisted conversation entry");

		const persistedConvBubble = q("[data-entry-id='conv-u-1']");
		expect(persistedConvBubble).toBe(bubbleAtZero);
		expect(persistedConvBubble?.className).not.toContain("pika-bubble-morph");
		expect(q("[data-conversation-optimistic-prompt]")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", "conv-live-1").handoffKeys.has("conv-u-1")).toBe(true);

		// Spawn failure rollback
		act(() => { fireEvent.click(q<HTMLButtonElement>("[data-new-conversation]")!); });
		await waitUntil(() => q("[data-conversation-draft-empty]") !== null, "new conversation draft");
		act(() => { fireEvent.change(input, { target: { value: "This conversation fails" } }); });
		act(() => { fireEvent.click(q<HTMLButtonElement>("[data-conversation-send]")!); });
		await waitUntil(() => convAttempt === 2, "second conversation.spawn RPC");

		expect(input.value).toBe("");
		expect(q("[data-conversation-optimistic-prompt]")?.textContent).toContain("This conversation fails");
		await advance(300);
		await waitUntil(() => q("[data-conversation-draft-empty]") !== null && q("[data-conversation-error]") !== null, "conversation rollback to draft");
		await flushAsync();

		expect(q("[data-conversation-draft-empty]")).not.toBeNull();
		expect(input.value).toBe("This conversation fails");
		expect(q("[data-conversation-error]")?.textContent).toContain("Conversation worker unavailable");
		expect(document.activeElement).toBe(input);
		view.unmount();
	});

	it("handles standalone ConversationCanvas draft -> optimistic handoff and rollback without NodesClient", async () => {
		const spawnGate = createDeferred<void>();
		const view = render(
			<ConversationCanvas
				nodes={[makeNodeView("mac", [], { name: "Mac", capabilities: ["agent", "conversation"] })]}
				onSpawnConversation={vi.fn(() => spawnGate.promise)}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);

		const input = sendConvPrompt("Standalone draft prompt", view.container);
		expect(input.value).toBe("");
		expect(q("[data-conversation-draft-empty]", view.container)).toBeNull();
		expect(q("[data-conversation-optimistic-prompt]", view.container)?.textContent).toContain("Standalone draft prompt");

		spawnGate.reject(new Error("Standalone spawn error"));
		await waitFor(() => expect(q("[data-conversation-error]", view.container)?.textContent).toContain("Standalone spawn error"));
		expect(input.value).toBe("Standalone draft prompt");
		expect(q("[data-conversation-draft-empty]", view.container)).not.toBeNull();
		view.unmount();
	});

	it("skips FLIP transform and draft header exit ghost under prefers-reduced-motion: reduce", () => {
		const restore = installMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");
		try {
			const pendingAgent = makeAgent({ agentId: "pending:rm-1", runState: "queued" });
			const pendingThread = makeThread({
				agentId: "pending:rm-1",
				sessionId: "",
				generation: 0,
				runState: "queued",
				optimisticPrompts: [{ id: "opt-rm-1", agentId: "pending:rm-1", text: "Reduced motion check", imageCount: 0, baselineLastEntryId: null, waking: true, settled: false } satisfies OptimisticUserPrompt],
				speculativePhase: "spawning",
				speculativeNonce: "rm-1",
			});

			const view = render(
				<ThreadTabShell mode="draft" mountKey="mk-rm" node="n1" nodeName="Mac" home={HOME} connected checkouts={[gitCheckout("a", `${HOME}/repo`)]} onSubmitDraft={async () => {}} storeOwnedOptimistic />,
			);
			const slotEl = q("[data-thread-composer-slot]", view.container)!;
			const dockEl = q("[data-composer-dock]", view.container)!;
			vi.spyOn(slotEl, "getBoundingClientRect").mockImplementation(() => {
				const top = slotEl.getAttribute("data-thread-composer-slot") === "draft" ? 200 : 620;
				return { x: 0, y: top, top, left: 0, bottom: top + 100, right: 700, width: 700, height: 100, toJSON: () => ({}) } as DOMRect;
			});

			sendAgentPrompt("Reduced motion check", view.container);
			view.rerender(
				<ThreadTabShell mode="agent" mountKey="mk-rm" node="n1" nodeName="Mac" home={HOME} connected agent={pendingAgent} thread={pendingThread} storeOwnedOptimistic />,
			);

			expect(q("[data-composer-dock]", view.container)).toBe(dockEl);
			expect(slotEl.style.transform).toBe("");
			expect(slotEl.style.transition).toBe("");
			expect(q("[data-draft-header-exiting]", view.container)).toBeNull();
			view.unmount();
		} finally {
			restore();
		}
	});

	it("preserves strict wire ordering (spawn -> attach -> /selfdrive -> initial prompt -> queued follow-ups) when follow-ups are sent during spawn and post-promotion attach", async () => {
		const spawnGate = createDeferred<void>();
		const attachGate = createDeferred<void>();
		const spawned = makeAgent({ agentId: "ag-order-1", name: "Ordered Agent", runState: "running" });
		const wireLog: string[] = [];

		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				wireLog.push("agent.spawn");
				agents.push(spawned);
				void spawnGate.promise.then(() => {
					reply(node, msg.id, { agent: spawned });
					void node.send({ type: "agent.created", agent: spawned } as NodeMessage);
				});
			},
			onAttach: (msg, node) => {
				wireLog.push(`agent.attach:${msg.agentId}`);
				void attachGate.promise.then(() => reply(node, msg.id, attachRes("running")));
			},
			onCommand: (msg, node) => {
				wireLog.push(`agent.command:${msg.command.type}:${"message" in msg.command ? msg.command.message : ""}`);
				reply(node, msg.id, { response: { command: msg.command.type } });
			},
		});

		await openDraft();
		fireEvent.click(q("[data-mode-pill]")!);
		fireEvent.click(await waitForEl("[data-mode-option='selfdrive']"));

		sendAgentPrompt("Initial task");
		await waitFor(() => expect(wireLog).toContain("agent.spawn"));
		expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Initial task");

		sendAgentPrompt("Follow-up during spawn");
		await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(2));

		spawnGate.resolve();
		await waitFor(() => expect(q("[data-agent-thread='ag-order-1']")).not.toBeNull());
		await waitFor(() => expect(wireLog).toContain("agent.attach:ag-order-1"));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([]);

		sendAgentPrompt("Follow-up during attach");
		await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(3));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([]);

		attachGate.resolve();
		await waitFor(() => expect(wireLog.filter((item) => item.startsWith("agent.command:")).length).toBe(4));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([
			"agent.command:prompt:/selfdrive",
			"agent.command:prompt:Initial task",
			"agent.command:steer:Follow-up during spawn",
			"agent.command:steer:Follow-up during attach",
		]);
		expect(wireLog.indexOf("agent.spawn")).toBeLessThan(wireLog.indexOf("agent.attach:ag-order-1"));
		expect(wireLog.indexOf("agent.attach:ag-order-1")).toBeLessThan(wireLog.indexOf("agent.command:prompt:/selfdrive"));
		view.unmount();
	});

	it("aborts cancelled Companion and Conversation mid-spawn cleanly without leaking speculative records, adding tabs, or re-waking stopped agents", async () => {
		seedCompanionLayout();
		const compSpawnGate = createDeferred<void>();
		const convSpawnGate = createDeferred<void>();
		const compLate = makeAgent({ agentId: "ag-comp-cancelled", name: "Cancelled Companion", runState: "running" });
		const convLate = makeConv({ agentId: "conv-cancelled", name: "Cancelled Conv", runState: "running" });
		const stoppedIds: string[] = [];
		const attachedIds: string[] = [];
		const commandedIds: string[] = [];

		const { client, agents, view } = await mountWorkspaceHarness({
			capabilities: ["conversation"],
			onSpawn: (msg, node) => { agents.push(compLate); void compSpawnGate.promise.then(() => reply(node, msg.id, { agent: compLate })); },
			onSpawnConversation: (msg, node) => { agents.push(convLate); void convSpawnGate.promise.then(() => reply(node, msg.id, { agent: convLate })); },
			onAttach: (msg, node) => { attachedIds.push(msg.agentId); reply(node, msg.id, attachRes("idle")); },
			onCommand: (msg, node) => { commandedIds.push(msg.agentId); reply(node, msg.id, { response: { command: msg.command.type } }); },
			onStop: (msg, node) => { stoppedIds.push(msg.agentId); reply(node, msg.id, { stopped: true }); },
		});

		// 1. Companion mid-spawn abort
		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		sendAgentPrompt("Abort companion mid-spawn", companionPane);
		const pendingCompId = await waitFor(() => {
			const id = q("[data-agent-thread]", companionPane)?.getAttribute("data-agent-thread") ?? undefined;
			if (!isSpeculativeAgentId(id)) throw new Error("pending companion not mounted");
			return id!;
		});

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-composer-stop]", companionPane));
		await waitFor(() => expect(q(`[data-agent-thread='${pendingCompId}']`, companionPane)).toBeNull());

		compSpawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain("ag-comp-cancelled"));
		await new Promise((r) => setTimeout(r, 30));
		expect(attachedIds).not.toContain("ag-comp-cancelled");
		expect(commandedIds).not.toContain("ag-comp-cancelled");
		expect((client.getSnapshot().nodes[0]?.agents ?? []).some((a) => isSpeculativeAgentId(a.agentId))).toBe(false);
		await expect(client.commandAgent("n1", pendingCompId, { type: "prompt", message: "probe" })).rejects.toThrow(/no longer active/i);

		// 2. Conversation mid-spawn abort
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-rail-domain='conversations']"));
		await waitFor(() => expect(q("[data-conversation-draft-empty]")).not.toBeNull());
		sendConvPrompt("Abort conversation mid-spawn");
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-conversation-abort]"));
		convSpawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain("conv-cancelled"));
		await new Promise((r) => setTimeout(r, 30));
		expect(commandedIds).not.toContain("conv-cancelled");
		view.unmount();
	});

	it("does NOT leak failed draft text, error banner, or focus into another conversation when the user switches mid-spawn", async () => {
		const failGate = createDeferred<void>();
		const { view } = await mountWorkspaceHarness({
			capabilities: ["conversation"],
			initialAgents: [makeConv({ agentId: "conv-b", name: "Existing Conv B", runState: "idle" })],
			onSpawnConversation: (msg, node) => void failGate.promise.then(() => replyError(node, msg.id, "spawn_failed", "Draft A failed")),
		});

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-rail-domain='conversations']"));
		await waitFor(() => expect(q("[data-conversation-id='conv-b']")).not.toBeNull());

		fireEvent.click(q<HTMLButtonElement>("[data-new-conversation]")!);
		await waitFor(() => expect(q("[data-conversation-draft-empty]")).not.toBeNull());
		const input = sendConvPrompt("Draft A should not leak into B");
		await waitFor(() => expect(q("[data-conversation-optimistic-prompt]")?.textContent).toContain("Draft A should not leak into B"));

		fireEvent.click(q<HTMLButtonElement>("[data-conversation-row='conv-b']")!);
		await waitFor(() => expect(q("[data-conversation-id='conv-b']")).not.toBeNull());
		expect(input.value).toBe("");

		failGate.resolve();
		await new Promise((r) => setTimeout(r, 40));
		expect(q("[data-conversation-id='conv-b']")).not.toBeNull();
		expect(q("[data-conversation-error]")).toBeNull();
		expect(input.value).toBe("");
		view.unmount();
	});

	it("preserves mountKey when same-place promoteAgentTab upgrades an existing realAgentId tab and promotes Companion on synchronous agent.created without effect lag", async () => {
		const wsStore = new NodeWorkspaces("n1");
		const draft = wsStore.openDraft("p1", `${HOME}/repo`);
		const mountKey = draft.mountKey ?? draft.id;
		wsStore.replaceDraftWithAgent("p1", draft.id, "p1", "pending:race-same-place", { activate: true, mountKey });
		wsStore.update("p1", (current) => addTab(current, agentTab("ag-same-place"), { activate: false }));
		expect(tabOfAgent(wsStore.layout("p1"), "ag-same-place")?.mountKey).toBeUndefined();

		const promo = wsStore.promoteAgentTab("pending:race-same-place", "ag-same-place", "p1");
		expect(promo).toMatchObject({ found: true, wasActive: true });
		expect(tabOfAgent(wsStore.layout("p1"), "ag-same-place")?.mountKey).toBe(mountKey);

		seedCompanionLayout();
		const syncAgent = makeAgent({ agentId: "ag-sync-comp", name: "Sync Companion", runState: "running" });
		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				agents.push(syncAgent);
				void node.send({ type: "agent.created", agent: syncAgent } as NodeMessage);
				reply(node, msg.id, { agent: syncAgent });
			},
		});

		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		const dockBefore = q("[data-composer-dock]", companionPane)!;
		sendAgentPrompt("Instant companion promotion", companionPane);
		await waitFor(() => expect(q("[data-agent-thread='ag-sync-comp']", companionPane)).not.toBeNull());
		expect(q("[data-composer-dock]", companionPane)).toBe(dockBefore);
		view.unmount();
	});

	it("uses 1-RTT agent.fast_spawn (autoAttach + deferHydration + selfdrive + initialPrompt + clientNonce) with 0 agent.attach and 0 agent.command RPCs, and flushes queued follow-ups cleanly", async () => {
		const spawnMessages: Array<Extract<ClientMessage, { type: "agent.spawn" }>> = [];
		const attachCalls: string[] = [];
		const commandMessages: Array<Extract<ClientMessage, { type: "agent.command" }>> = [];
		const spawnGate = createDeferred<void>();
		const fastAgent = makeAgent({ agentId: "ag-fast-1", name: "Fast Spawn Thread", runState: "running", sessionModes: ["selfdrive"] });

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			capabilities: ["agent.fast_spawn"],
			onSpawn: (msg, node) => {
				spawnMessages.push(msg);
				agents.push(fastAgent);
				void spawnGate.promise.then(() =>
					reply(node, msg.id, {
						agent: fastAgent,
						clientNonce: msg.clientNonce,
						attached: true,
						promptAccepted: true,
						availableCommands: [
							{ name: "compact", description: "Compact", source: "builtin" },
							{ name: "deploy-fast", description: "Custom fast skill", source: "skill" },
						],
					}),
				);
			},
			onAttach: (msg, node) => { attachCalls.push(msg.agentId); reply(node, msg.id, attachRes("running")); },
			onCommand: (msg, node) => { commandMessages.push(msg); reply(node, msg.id, { response: { command: msg.command.type } }); },
		});

		expect(client.hasCapability("n1", "agent.fast_spawn")).toBe(true);
		await openDraft();
		const dockBefore = q("[data-composer-dock]")!;
		const textarea = q<HTMLTextAreaElement>("[data-agent-composer]")!;

		fireEvent.click(q("[data-mode-pill]")!);
		fireEvent.click(await waitForEl("[data-mode-option='selfdrive']"));
		const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "spec.png", { type: "image/png" });
		fireEvent.change(q<HTMLInputElement>("[data-composer-file-input]")!, { target: { files: [pngFile] } });
		await waitFor(() => expect(q("[data-composer-image-chip='0']")).not.toBeNull());

		textarea.focus();
		sendAgentPrompt("Ship fast_spawn now");
		await waitFor(() => expect(spawnMessages).toHaveLength(1));
		expect(spawnMessages[0]).toMatchObject({ autoAttach: true, deferHydration: true, selfdrive: true, initialPrompt: { message: "Ship fast_spawn now" } });
		expect(spawnMessages[0]!.clientNonce).toBeTruthy();
		expect(spawnMessages[0]!.initialPrompt?.images).toHaveLength(1);

		const initialBubble = await waitForEl("[data-agent-optimistic-prompt]");
		sendAgentPrompt("Follow-up after fast spawn");
		await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(2));

		spawnGate.resolve();
		await waitFor(() => expect(q("[data-agent-thread='ag-fast-1']")).not.toBeNull());
		await waitFor(() => expect(commandMessages).toHaveLength(1));
		expect(attachCalls).toEqual([]);
		expect(commandMessages[0]!.agentId).toBe("ag-fast-1");
		expect(commandMessages[0]!.command).toMatchObject({ type: "steer", message: "Follow-up after fast spawn" });
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		expect(q("[data-agent-composer]")).toBe(textarea);
		expect(qa("[data-agent-row]").length).toBe(1);

		const thread = client.getSnapshot().nodes[0]?.agentThreads?.get("ag-fast-1");
		expect(thread).toMatchObject({ attached: true, hydrationState: "hydrated", speculativePhase: "hydrating" });
		expect(thread?.availableCommands?.some((c) => c.name === "deploy-fast")).toBe(true);
		expect(client.resolveCommands("n1", "ag-fast-1", "agent").some((c) => c.name === "deploy-fast")).toBe(true);

		await emitEntry(fake, "ag-fast-1", makeUserEntry("u-fast-1", "Ship fast_spawn now"));
		await waitFor(() => expect(q("[data-entry-id='u-fast-1']")).not.toBeNull());
		expect(q("[data-entry-id='u-fast-1']")).toBe(initialBubble);

		await emitEntry(fake, "ag-fast-1", makeAgentEntry("a-fast-1", "assistant", "Done!", { parentId: "u-fast-1" }));
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get("ag-fast-1")?.speculativePhase).toBeUndefined());
		expect(attachCalls).toEqual([]);
		view.unmount();
	});

	it("uses 1-RTT agent.fast_spawn for ConversationCanvas and CompanionAgentPane, and falls back seamlessly on N-1 daemons or partial replies", async () => {
		seedCompanionLayout();
		const compSpawnMsgs: Array<Extract<ClientMessage, { type: "agent.spawn" }>> = [];
		const convSpawnMsgs: Array<Extract<ClientMessage, { type: "conversation.spawn" }>> = [];
		const fastAttachCalls: string[] = [];
		const fastCommandCalls: string[] = [];
		const compFast = makeAgent({ agentId: "ag-comp-fast", sessionId: "s-cf", rootSessionId: "s-cf", runState: "running" });
		const convFast = makeConv({ agentId: "conv-fast-1", sessionId: "s-convf", rootSessionId: "s-convf", runState: "running" });

		const fastHarness = await mountWorkspaceHarness({
			capabilities: ["conversation", "agent.fast_spawn"],
			onSpawn: (msg, node) => {
				compSpawnMsgs.push(msg);
				fastHarness.agents.push(compFast);
				reply(node, msg.id, { agent: compFast, clientNonce: msg.clientNonce, attached: true, promptAccepted: true });
			},
			onSpawnConversation: (msg, node) => {
				convSpawnMsgs.push(msg);
				fastHarness.agents.push(convFast);
				reply(node, msg.id, { agent: convFast, clientNonce: msg.clientNonce, attached: true, promptAccepted: true });
			},
			onAttach: (msg, node) => { fastAttachCalls.push(msg.agentId); reply(node, msg.id, attachRes("running")); },
			onCommand: (msg, node) => { fastCommandCalls.push(`${msg.agentId}:${msg.command.type}`); reply(node, msg.id, { response: { command: msg.command.type } }); },
		});

		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		sendAgentPrompt("Fast companion prompt", companionPane);
		await waitFor(() => expect(q("[data-agent-thread='ag-comp-fast']", companionPane)).not.toBeNull());
		expect(compSpawnMsgs).toHaveLength(1);
		expect(compSpawnMsgs[0]).toMatchObject({ autoAttach: true, deferHydration: true, initialPrompt: { message: "Fast companion prompt" } });
		expect(compSpawnMsgs[0]!.clientNonce).toBeTruthy();

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-rail-domain='conversations']"));
		await waitFor(() => expect(q("[data-conversation-draft-empty]")).not.toBeNull());
		sendConvPrompt("Fast conversation prompt");
		await waitFor(() => expect(q("[data-conversation-id='conv-fast-1']")).not.toBeNull());
		expect(convSpawnMsgs).toHaveLength(1);
		expect(convSpawnMsgs[0]).toMatchObject({ autoAttach: true, deferHydration: true, initialPrompt: { message: "Fast conversation prompt" } });
		expect(convSpawnMsgs[0]!.clientNonce).toBeTruthy();

		await new Promise((r) => setTimeout(r, 30));
		expect(fastAttachCalls).toEqual([]);
		expect(fastCommandCalls).toEqual([]);
		fastHarness.view.unmount();

		for (const advertiseCap of [false, true]) {
			localStorage.clear();
			const spawnReqs: Array<Extract<ClientMessage, { type: "agent.spawn" }>> = [];
			const wireOrder: string[] = [];
			const fbAgent = makeAgent({ agentId: advertiseCap ? "ag-partial-fb" : "ag-n1-fb", sessionId: "s-fb", rootSessionId: "s-fb", runState: "running" });

			const fbHarness = await mountWorkspaceHarness({
				capabilities: advertiseCap ? ["agent.fast_spawn"] : [],
				onSpawn: (msg, node) => { spawnReqs.push(msg); wireOrder.push("spawn"); fbHarness.agents.push(fbAgent); reply(node, msg.id, { agent: fbAgent }); },
				onAttach: (msg, node) => { wireOrder.push("attach"); reply(node, msg.id, attachRes("running")); },
				onCommand: (msg, node) => { wireOrder.push(`command:${msg.command.type}`); reply(node, msg.id, { response: { command: msg.command.type } }); },
			});

			await openDraft();
			sendAgentPrompt("Fallback check");
			await waitFor(() => expect(wireOrder).toContain("command:prompt"));
			expect(wireOrder).toEqual(["spawn", "attach", "command:prompt"]);
			if (!advertiseCap) {
				expect(spawnReqs[0]!.clientNonce).toBeUndefined();
				expect(spawnReqs[0]!.autoAttach).toBeUndefined();
				expect(spawnReqs[0]!.deferHydration).toBeUndefined();
				expect(spawnReqs[0]!.initialPrompt).toBeUndefined();
			} else {
				expect(spawnReqs[0]!.autoAttach).toBe(true);
				expect(spawnReqs[0]!.initialPrompt?.message).toBe("Fallback check");
			}
			fbHarness.view.unmount();
		}
	});

	it.each([false, true])(
		"marks only the initial prompt settled on fast_spawn promptAccepted, preserving queued follow-ups (emitCreatedBeforeSpawnReply=%s)",
		async (emitCreatedBeforeSpawnReply) => {
			const agentId = emitCreatedBeforeSpawnReply ? "ag-fast-pre" : "ag-fast-direct";
			const spawnGate = createDeferred<void>();
			const followUpCommandGate = createDeferred<void>();
			let capturedSpawnMsg: Extract<ClientMessage, { type: "agent.spawn" }> | undefined;
			const commandMessages: Array<Extract<ClientMessage, { type: "agent.command" }>> = [];
			const targetAgent = makeAgent({ agentId, name: "Queued Followup Fast Spawn", runState: "running" });
			const serverEntries: AgentAttachEntry[] = [];

			const { fake, client, agents, view } = await mountWorkspaceHarness({
				capabilities: ["agent.fast_spawn"],
				onAttach: (msg, node) => reply(node, msg.id, attachRes("running", [...serverEntries])),
				onSpawn: (msg, node) => {
					capturedSpawnMsg = msg;
					agents.push(targetAgent);
					void spawnGate.promise.then(() =>
						reply(node, msg.id, { agent: targetAgent, clientNonce: msg.clientNonce, attached: true, promptAccepted: true }),
					);
				},
				onCommand: (msg, node) => {
					commandMessages.push(msg);
					void followUpCommandGate.promise.then(() => reply(node, msg.id, { response: { command: msg.command.type } }));
				},
			});

			await openDraft();
			sendAgentPrompt("Initial fast prompt");
			await waitFor(() => expect(capturedSpawnMsg).toBeDefined());
			sendAgentPrompt("Queued follow-up while spawning");
			await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(2));

			if (emitCreatedBeforeSpawnReply) {
				await act(async () => {
					await fake.send({ type: "agent.created", agent: targetAgent, clientNonce: capturedSpawnMsg!.clientNonce } as NodeMessage);
				});
				await waitFor(() => expect(q(`[data-agent-thread='${agentId}']`)).not.toBeNull());
				const preAssistantEntry = makeAgentEntry(`a-${agentId}-1`, "assistant", "Reply to initial prompt");
				serverEntries.push(preAssistantEntry);
				await emitEntry(fake, agentId, preAssistantEntry);
				await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.entries.some((e) => e.id === `a-${agentId}-1`)).toBe(true));
			}

			spawnGate.resolve();
			await waitFor(() => expect(q(`[data-agent-thread='${agentId}']`)).not.toBeNull());
			await waitFor(() => expect(commandMessages).toHaveLength(1));
			expect(commandMessages[0]!.command).toMatchObject({ type: "steer", message: "Queued follow-up while spawning" });

			if (!emitCreatedBeforeSpawnReply) {
				const promptsAfterSpawn = client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? [];
				expect(promptsAfterSpawn).toHaveLength(2);
				expect(promptsAfterSpawn[0]).toMatchObject({ text: "Initial fast prompt", settled: true });
				expect(promptsAfterSpawn[1]).toMatchObject({ text: "Queued follow-up while spawning", settled: false });
				await emitEntry(fake, agentId, makeUserEntry(`u-${agentId}-1`, "Initial fast prompt"));
				await emitEntry(fake, agentId, makeAgentEntry(`a-${agentId}-1`, "assistant", "Reply to initial prompt", { parentId: `u-${agentId}-1` }));
			}

			await waitFor(() => {
				const remaining = client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? [];
				expect(remaining).toHaveLength(1);
				expect(remaining[0]).toMatchObject({ text: "Queued follow-up while spawning", settled: false });
			});
			const visibleOptBubbles = qa("[data-agent-optimistic-prompt]");
			expect(visibleOptBubbles).toHaveLength(1);
			const followUpBubble = visibleOptBubbles[0]!;
			expect(followUpBubble.textContent).toContain("Queued follow-up while spawning");

			if (emitCreatedBeforeSpawnReply) {
				followUpCommandGate.resolve();
				await waitFor(() => {
					const remaining = client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? [];
					expect(remaining).toHaveLength(1);
					expect(remaining[0]?.settled).toBe(true);
				});
			}

			await emitEntry(fake, agentId, makeUserEntry(`u-${agentId}-2`, "Queued follow-up while spawning"));
			if (!emitCreatedBeforeSpawnReply) followUpCommandGate.resolve();
			await waitFor(() => expect(q(`[data-entry-id='u-${agentId}-2']`)).not.toBeNull());
			expect(q(`[data-entry-id='u-${agentId}-2']`)).toBe(followUpBubble);
			expect(client.getSnapshot().nodes[0]?.agentThreads?.get(agentId)?.optimisticPrompts ?? []).toEqual([]);
			view.unmount();
		},
	);
});
