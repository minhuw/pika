import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateUuidV7, type OptimisticUserPrompt } from "../src/nodes/client";
import type { AgentAttachEntry, AgentInfo, ClientMessage, NodeMessage } from "../src/nodes/contract";
import { ConversationCanvas } from "../src/nodes/workspace/ConversationsView";
import { tabOfAgent } from "../src/nodes/workspace/model";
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
const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type SpawnClientMsg = Extract<ClientMessage, { type: "agent.spawn" }>;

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
	onSpawn?: (msg: SpawnClientMsg, node: FakeNode) => void;
	onSpawnConversation?: (msg: SpawnClientMsg, node: FakeNode) => void;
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
		capabilities: ["terminal", "files", "agent", ...(options.capabilities ?? [])],
		initialPath: options.initialPath ?? "/workspace/n1",
		onMessage: (msg, node) => {
			if (msg.type === "worktree.create" && options.onWorktreeCreate) { options.onWorktreeCreate(msg, node); return true; }
			if (msg.type === "agent.spawn") {
				if (msg.profile.kind === "conversation" && options.onSpawnConversation) { options.onSpawnConversation(msg, node); return true; }
				if (msg.profile.kind !== "conversation" && options.onSpawn) { options.onSpawn(msg, node); return true; }
			}
			if (msg.type === "agent.attach" && options.onAttach) { options.onAttach(msg, node); return true; }
			if (msg.type === "agent.command" && options.onCommand) { options.onCommand(msg, node); return true; }
			if (msg.type === "agent.stop" && options.onStop) { options.onStop(msg, node); return true; }
		},
	});
}

describe("Canonical UUIDv7 Instant Thread Spawn, Store-Owned Optimistic Prompts & 0-Unmount FLIP Handoff", () => {
	it("generates valid RFC 9562 lowercase UUIDv7 identifiers with monotonic timestamp prefix", () => {
		const a = generateUuidV7(1_700_000_000_000);
		const b = generateUuidV7(1_700_000_000_001);
		expect(a).toMatch(UUIDV7_RE);
		expect(b).toMatch(UUIDV7_RE);
		expect(a.length).toBe(36);
		expect(b > a).toBe(true);
	});

	it("renders 0ms user bubble under canonical UUIDv7 agentId, preserves ComposerDock mountCount === 1 & focus, runs FLIP + staged status across 300ms RTT + 1.2s cold fork, and preserves bubble DOM identity via handoffKeys", async () => {
		let spawnMsgId: string | null = null;
		let spawnedId = "";
		let attachMsgId: string | null = null;
		let promptMsgId: string | null = null;

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				spawnMsgId = msg.id;
				spawnedId = msg.agentId!;
				const spawned = makeAgent({ agentId: spawnedId, name: "Auth Refactor", runState: "running" });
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

		// t = 0ms (during 1.2s cold fork): canonical UUIDv7 agentId already active!
		expect(q("[data-draft-thread]")).toBeNull();
		const threadEl = q("[data-agent-thread]");
		expect(threadEl).not.toBeNull();
		expect(spawnedId).toMatch(UUIDV7_RE);
		expect(threadEl?.getAttribute("data-agent-thread")).toBe(spawnedId);
		expect(client.isSpawningAgent("n1", spawnedId)).toBe(true);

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

		// t = 1200ms: spawn resolves under the EXACT same canonical agentId
		await advance(950);
		await waitUntil(() => !client.isSpawningAgent("n1", spawnedId) && attachMsgId !== null, "canonical spawn confirmation & attach RPC");
		expect(q(`[data-agent-thread='${spawnedId}']`)).not.toBeNull();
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
			() => (client.getSnapshot().nodes[0]?.agentThreads?.get(spawnedId)?.optimisticPrompts?.[0]?.settled ?? false) === true,
			"prompt command ACK",
		);

		const surfaceIdBefore = bubbleAtZero?.getAttribute("data-user-surface");
		expect(surfaceIdBefore).toBeTruthy();
		await emitEntry(fake, spawnedId, makeUserEntry("u-entry-1", "Refactor auth middleware"));
		await waitUntil(() => q("[data-entry-id='u-entry-1']") !== null, "persisted user entry");

		const persistedBubble = q("[data-entry-id='u-entry-1']");
		expect(persistedBubble).not.toBeNull();
		expect(persistedBubble).toBe(bubbleAtZero);
		expect(persistedBubble?.getAttribute("data-user-surface")).toBe(surfaceIdBefore);
		expect(persistedBubble?.className).not.toContain("pika-bubble-morph");
		expect(q("[data-agent-optimistic-prompt]")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", spawnedId).handoffKeys.get("u-entry-1")).toBe(surfaceIdBefore);

		observer.disconnect();
		view.unmount();
	});

	it("produces zero duplicate rail rows when agent.created arrives BEFORE agent.spawn reply with canonical agentId", async () => {
		const spawnReplyGate = createDeferred<void>();
		let createdId = "";

		const { client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				createdId = msg.agentId!;
				const createdAgent = makeAgent({
					agentId: createdId,
					sessionId: "sess-race",
					rootSessionId: "sess-race",
					name: "Race N",
					runState: "running",
				});
				agents.push(createdAgent);
				void node.send({ type: "agent.created", agent: createdAgent } as NodeMessage);
				void spawnReplyGate.promise.then(() => reply(node, msg.id, { agent: createdAgent }));
			},
		});

		await openDraft();
		const dockBefore = q("[data-composer-dock]")!;
		sendAgentPrompt("Race order test");

		await waitFor(() => expect(createdId).toMatch(UUIDV7_RE));
		await waitFor(() => expect(client.isSpawningAgent("n1", createdId)).toBe(false));
		expect(q(`[data-agent-thread='${createdId}']`)).not.toBeNull();
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		expect(qa("[data-agent-row]").length).toBe(1);
		expect(client.getSnapshot().nodes[0]?.agents?.length).toBe(1);
		expect(qa("[data-agent-optimistic-prompt]").length).toBe(1);

		spawnReplyGate.resolve();
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get(createdId)?.optimisticPrompts?.[0]?.settled).toBe(true));
		expect(qa("[data-agent-row]").length).toBe(1);
		expect(client.getSnapshot().nodes[0]?.agents?.length).toBe(1);
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		view.unmount();
	});

	it("does NOT yank navigation when user switches tabs mid-spawn, and preserves store-owned optimistic prompts across tab switches during spawn and hibernated wake", async () => {
		const existingAgent = makeAgent({ agentId: "ag-existing", name: "Existing Agent", runState: "idle" });
		const hibernatedAgent = makeAgent({ agentId: "ag-hib", name: "Hibernated Agent", runState: "hibernated" });
		let bgId = "";

		const spawnGate = createDeferred<void>();
		const hibCmdGate = createDeferred<void>();
		const { client, agents, view } = await mountWorkspaceHarness({
			initialAgents: [existingAgent, hibernatedAgent],
			onSpawn: (msg, node) => {
				bgId = msg.agentId!;
				const bgSpawned = makeAgent({ agentId: bgId, name: "Background Spawn", runState: "running" });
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
		await waitFor(() => expect(bgId).toMatch(UUIDV7_RE));

		// Switch away mid-spawn to ag-existing via left rail.
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-agent-row*='ag-existing']"));
		await waitFor(() => expect(q("[data-agent-thread='ag-existing']")).not.toBeNull());
		expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:ag-existing");

		// Resolve spawn while viewing ag-existing -> must not yank navigation.
		spawnGate.resolve();
		await waitFor(() => expect(client.isSpawningAgent("n1", bgId)).toBe(false));
		expect(q(`[data-agent-row*='${bgId}']`)).not.toBeNull();
		expect(q("[data-agent-thread='ag-existing']")).not.toBeNull();
		expect(q("[data-location-path]")?.getAttribute("data-location-path")).toBe("/workspace/n1/agent:ag-existing");

		// Switch to bgId -> store-owned bubble persists.
		fireEvent.click(q<HTMLButtonElement>(`[data-agent-row*='${bgId}']`)!);
		await waitFor(() => expect(q(`[data-agent-thread='${bgId}']`)).not.toBeNull());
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

	it("cleans up gracefully when the spawning tab is closed mid-spawn (stops late-resolving agent, sends no prompt)", async () => {
		const spawnGate = createDeferred<void>();
		const stoppedIds: string[] = [];
		const promptedAgentIds: string[] = [];
		let cancelledId = "";

		const { client, agents, view } = await mountWorkspaceHarness({
			initialAgents: [makeAgent({ agentId: "ag-keep", name: "Keep Me", runState: "idle" })],
			onSpawn: (msg, node) => {
				cancelledId = msg.agentId!;
				const lateSpawned = makeAgent({ agentId: cancelledId, name: "Cancelled Late", runState: "running" });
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
		const spawningId = await waitFor(() => {
			const id = q("[data-agent-thread]")?.getAttribute("data-agent-thread") ?? undefined;
			if (!id || !client.isSpawningAgent("n1", id)) throw new Error("spawning thread not open");
			return id;
		});

		fireEvent.keyDown(window, { key: "w", ctrlKey: true, shiftKey: true, altKey: true });
		fireEvent.keyDown(window, { key: "w", metaKey: true, ctrlKey: true });
		await waitFor(() => expect((client.getSnapshot().nodes[0]?.agents ?? []).some((a) => a.agentId === spawningId)).toBe(false));
		expect(q(`[data-agent-thread='${spawningId}']`)).toBeNull();

		spawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain(cancelledId));
		expect(cancelledId).toBe(spawningId);
		expect(promptedAgentIds).not.toContain(cancelledId);
		expect(q(`[data-agent-thread='${cancelledId}']`)).toBeNull();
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

	it("gives CompanionAgentPane full 0-unmount canonical-ID handoff + spawn failure rollback parity", async () => {
		seedCompanionLayout();
		let spawnAttempt = 0;
		let compId = "";
		const compSpawnGate = createDeferred<void>();
		const compFailGate = createDeferred<void>();

		const { client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				if (++spawnAttempt === 1) {
					compId = msg.agentId!;
					const compAgent = makeAgent({ agentId: compId, name: "Companion Thread", runState: "running" });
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
		await waitFor(() => expect(compId).toMatch(UUIDV7_RE));
		expect(q(`[data-agent-thread='${compId}']`, companionPane)).not.toBeNull();
		expect(q("[data-composer-dock]", companionPane)).toBe(dockBefore);
		expect(q("[data-agent-composer]", companionPane)).toBe(textareaBefore);
		expect(document.activeElement).toBe(textareaBefore);

		compSpawnGate.resolve();
		await waitFor(() => expect(client.isSpawningAgent("n1", compId)).toBe(false));
		expect(q(`[data-agent-thread='${compId}']`, companionPane)).not.toBeNull();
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
		let convId = "";

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			onSpawnConversation: (msg, node) => {
				if (++convAttempt === 1) {
					convId = msg.agentId!;
					const convAgent = makeConv({ agentId: convId, name: "CRDT Primer", runState: "running" });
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

		expect(convId).toMatch(UUIDV7_RE);
		expect(input.value).toBe("");
		expect(q("[data-conversation-draft-empty]")).toBeNull();
		expect(q("[data-conversation-empty]")).toBeNull();
		expect(q(`[data-conversation-id='${convId}']`)).not.toBeNull();
		const bubbleAtZero = q("[data-conversation-optimistic-prompt]");
		expect(bubbleAtZero).not.toBeNull();
		expect(bubbleAtZero?.textContent).toContain("Explain CRDTs in 3 bullets");
		expect(bubbleAtZero?.className).toContain("pika-bubble-morph");
		expect(q("[data-conversation-pending-status]")).toBeNull();

		await advance(250);
		expect(q("[data-conversation-pending-status]")?.textContent).toContain("Starting conversation…");

		await advance(950);
		await waitUntil(() => !client.isSpawningAgent("n1", convId) && convCmdReceived, "conversation spawn confirmation & initial prompt RPC");
		expect(q(`[data-conversation-id='${convId}']`)).not.toBeNull();
		expect(q("[data-conversation-empty]")).toBeNull();
		expect(q("[data-conversation-optimistic-prompt]")).toBe(bubbleAtZero);

		await advance(300);
		await waitUntil(
			() => (client.getSnapshot().nodes[0]?.agentThreads?.get(convId)?.optimisticPrompts?.[0]?.settled ?? false) === true,
			"conversation command ACK",
		);
		await emitEntry(fake, convId, makeUserEntry("conv-u-1", "Explain CRDTs in 3 bullets"));
		await waitUntil(() => q("[data-entry-id='conv-u-1']") !== null, "persisted conversation entry");

		const persistedConvBubble = q("[data-entry-id='conv-u-1']");
		expect(persistedConvBubble).toBe(bubbleAtZero);
		expect(persistedConvBubble?.className).not.toContain("pika-bubble-morph");
		expect(q("[data-conversation-optimistic-prompt]")).toBeNull();
		expect(client.getAgentStreamSnapshot("n1", convId).handoffKeys.has("conv-u-1")).toBe(true);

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

	it("handles standalone ConversationCanvas draft -> optimistic handoff and binds pending spawn across child consumeDraftPending before rollback", async () => {
		const spawnGate = createDeferred<void>();
		const node = makeNodeView("mac", [], { name: "Mac", capabilities: ["terminal", "files", "agent"] });
		const view = render(
			<ConversationCanvas
				nodes={[node]}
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

		// Now verify activePendingForSeqRef binds even though child <AgentThreadView> consumes draftPending before parent effect runs:
		// reject BEFORE reverting `active` to undefined so rollback relies on `bound.seq === spawnSeq && currentActive === bound.pendingId`.
		const boundGate = createDeferred<void>();
		const spawningId = generateUuidV7();
		const spawningConv = makeConv({ agentId: spawningId, runState: "running" });
		const spawningThread = makeThread({
			agentId: spawningId,
			sessionId: spawningId,
			generation: 0,
			runState: "running",
			spawnPhase: "spawning",
			optimisticPrompts: [{ id: "opt-bound-1", agentId: spawningId, text: "Bound pending prompt", imageCount: 0, baselineLastEntryId: null, waking: true, settled: false }],
		});
		const onSpawnBound = vi.fn(() => {
			view.rerender(
				<ConversationCanvas
					nodes={[node]}
					active={{ key: `mac\n${spawningId}`, node, agent: spawningConv }}
					thread={spawningThread}
					storeOwnedOptimistic
					onSpawnConversation={onSpawnBound}
					onUpdateTools={async () => {}}
					onAttach={() => {}}
					onDetach={() => {}}
					onCommand={async () => {}}
					onRespond={async () => {}}
					onStop={async () => {}}
				/>,
			);
			return boundGate.promise;
		});
		view.rerender(
			<ConversationCanvas
				nodes={[node]}
				storeOwnedOptimistic
				onSpawnConversation={onSpawnBound}
				onUpdateTools={async () => {}}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={async () => {}}
				onRespond={async () => {}}
				onStop={async () => {}}
			/>,
		);
		const boundInput = sendConvPrompt("Bound pending prompt", view.container);
		await waitFor(() => expect(q(`[data-conversation-id='${spawningId}']`, view.container)).not.toBeNull());
		expect(boundInput.value).toBe("");

		// Reject while `active` is STILL pointing at `spawningId` (before parent clears active back to draft).
		boundGate.reject(new Error("Bound spawn rejected before unmount"));
		await waitFor(() => expect(q("[data-conversation-error]", view.container)?.textContent).toContain("Bound spawn rejected before unmount"));
		expect(boundInput.value).toBe("Bound pending prompt");
		view.unmount();
	});

	it("skips FLIP transform and draft header exit ghost under prefers-reduced-motion: reduce", () => {
		const restore = installMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");
		try {
			const rmId = generateUuidV7();
			const spawningAgent = makeAgent({ agentId: rmId, runState: "queued" });
			const spawningThread = makeThread({
				agentId: rmId,
				sessionId: "",
				generation: 0,
				runState: "queued",
				optimisticPrompts: [{ id: "opt-rm-1", agentId: rmId, text: "Reduced motion check", imageCount: 0, baselineLastEntryId: null, waking: true, settled: false } satisfies OptimisticUserPrompt],
				spawnPhase: "spawning",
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
				<ThreadTabShell mode="agent" mountKey="mk-rm" node="n1" nodeName="Mac" home={HOME} connected agent={spawningAgent} thread={spawningThread} storeOwnedOptimistic />,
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

	it("preserves strict wire ordering (spawn -> attach -> initial prompt -> queued follow-ups) when follow-ups are sent during spawn and post-spawn attach", async () => {
		const spawnGate = createDeferred<void>();
		const attachGate = createDeferred<void>();
		let orderedId = "";
		const wireLog: string[] = [];

		const { agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				orderedId = msg.agentId!;
				wireLog.push("agent.spawn");
				const spawned = makeAgent({ agentId: orderedId, name: "Ordered Agent", runState: "running" });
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
		expect(q("[data-mode-pill]")).toBeNull();

		sendAgentPrompt("Initial task");
		await waitFor(() => expect(wireLog).toContain("agent.spawn"));
		expect(orderedId).toMatch(UUIDV7_RE);
		expect(q("[data-agent-optimistic-prompt]")?.textContent).toContain("Initial task");

		sendAgentPrompt("Follow-up during spawn");
		await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(2));

		spawnGate.resolve();
		await waitFor(() => expect(wireLog).toContain(`agent.attach:${orderedId}`));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([]);

		sendAgentPrompt("Follow-up during attach");
		await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(3));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([]);

		attachGate.resolve();
		await waitFor(() => expect(wireLog.filter((item) => item.startsWith("agent.command:")).length).toBe(3));
		expect(wireLog.filter((item) => item.startsWith("agent.command:"))).toEqual([
			"agent.command:prompt:Initial task",
			"agent.command:steer:Follow-up during spawn",
			"agent.command:steer:Follow-up during attach",
		]);
		expect(wireLog.indexOf("agent.spawn")).toBeLessThan(wireLog.indexOf(`agent.attach:${orderedId}`));
		expect(wireLog.indexOf(`agent.attach:${orderedId}`)).toBeLessThan(wireLog.indexOf("agent.command:prompt:Initial task"));
		view.unmount();
	});

	it("aborts cancelled Companion and Conversation mid-spawn cleanly without leaking pending spawns, adding tabs, or re-waking stopped agents", async () => {
		seedCompanionLayout();
		const compSpawnGate = createDeferred<void>();
		const convSpawnGate = createDeferred<void>();
		let compCancelledId = "";
		let convCancelledId = "";
		const stoppedIds: string[] = [];
		const attachedIds: string[] = [];
		const commandedIds: string[] = [];

		const { client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				compCancelledId = msg.agentId!;
				const compLate = makeAgent({ agentId: compCancelledId, name: "Cancelled Companion", runState: "running" });
				agents.push(compLate);
				void compSpawnGate.promise.then(() => reply(node, msg.id, { agent: compLate }));
			},
			onSpawnConversation: (msg, node) => {
				convCancelledId = msg.agentId!;
				const convLate = makeConv({ agentId: convCancelledId, name: "Cancelled Conv", runState: "running" });
				agents.push(convLate);
				void convSpawnGate.promise.then(() => reply(node, msg.id, { agent: convLate }));
			},
			onAttach: (msg, node) => { attachedIds.push(msg.agentId); reply(node, msg.id, attachRes("idle")); },
			onCommand: (msg, node) => { commandedIds.push(msg.agentId); reply(node, msg.id, { response: { command: msg.command.type } }); },
			onStop: (msg, node) => { stoppedIds.push(msg.agentId); reply(node, msg.id, { stopped: true }); },
		});

		// 1. Companion mid-spawn abort
		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		sendAgentPrompt("Abort companion mid-spawn", companionPane);
		const spawningCompId = await waitFor(() => {
			const id = q("[data-agent-thread]", companionPane)?.getAttribute("data-agent-thread") ?? undefined;
			if (!id || !client.isSpawningAgent("n1", id)) throw new Error("spawning companion not mounted");
			return id;
		});

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-composer-stop]", companionPane));
		await waitFor(() => expect(q(`[data-agent-thread='${spawningCompId}']`, companionPane)).toBeNull());

		compSpawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain(compCancelledId));
		expect(compCancelledId).toBe(spawningCompId);
		await new Promise((r) => setTimeout(r, 30));
		expect(attachedIds).not.toContain(compCancelledId);
		expect(commandedIds).not.toContain(compCancelledId);
		expect((client.getSnapshot().nodes[0]?.agents ?? []).some((a) => client.isSpawningAgent("n1", a.agentId))).toBe(false);
		await expect(client.commandAgent("n1", spawningCompId, { type: "prompt", message: "probe" })).rejects.toThrow(/no longer active/i);

		// 2. Conversation mid-spawn abort
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-rail-domain='conversations']"));
		await waitFor(() => expect(q("[data-conversation-draft-empty]")).not.toBeNull());
		sendConvPrompt("Abort conversation mid-spawn");
		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-conversation-abort]"));
		convSpawnGate.resolve();
		await waitFor(() => expect(stoppedIds).toContain(convCancelledId));
		await new Promise((r) => setTimeout(r, 30));
		expect(commandedIds).not.toContain(convCancelledId);
		view.unmount();
	});

	it("does NOT leak failed draft text, error banner, or focus into another conversation when the user switches mid-spawn", async () => {
		const failGate = createDeferred<void>();
		const { view } = await mountWorkspaceHarness({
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

	it("preserves mountKey when moveAgentTabToPlace relocates a worktree tab and keeps Companion mounted on synchronous agent.created", async () => {
		const wsStore = new NodeWorkspaces("n1");
		const draft = wsStore.openDraft("p1", `${HOME}/repo`);
		const mountKey = draft.mountKey ?? draft.id;
		const canonicalId = generateUuidV7();
		wsStore.replaceDraftWithAgent("p1", draft.id, "p1", canonicalId, { activate: true, mountKey });

		const moved = wsStore.moveAgentTabToPlace(canonicalId, "p2");
		expect(moved).toMatchObject({ found: true, wasActive: true, place: "p2" });
		expect(tabOfAgent(wsStore.layout("p2"), canonicalId)?.mountKey).toBe(mountKey);
		expect(tabOfAgent(wsStore.layout("p1"), canonicalId)).toBeUndefined();

		seedCompanionLayout();
		let syncId = "";
		const { client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				syncId = msg.agentId!;
				const syncAgent = makeAgent({ agentId: syncId, name: "Sync Companion", runState: "running" });
				agents.push(syncAgent);
				void node.send({ type: "agent.created", agent: syncAgent } as NodeMessage);
				reply(node, msg.id, { agent: syncAgent });
			},
		});

		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		const dockBefore = q("[data-composer-dock]", companionPane)!;
		sendAgentPrompt("Instant companion spawn", companionPane);
		await waitFor(() => expect(syncId).toMatch(UUIDV7_RE));
		await waitFor(() => expect(client.isSpawningAgent("n1", syncId)).toBe(false));
		expect(q(`[data-agent-thread='${syncId}']`, companionPane)).not.toBeNull();
		expect(q("[data-composer-dock]", companionPane)).toBe(dockBefore);
		view.unmount();
	});

	it("uses 1-RTT agent.fast_spawn (autoAttach + deferHydration + initialPrompt + canonical UUIDv7 agentId) with 0 agent.attach and 0 agent.command RPCs, and flushes queued follow-ups cleanly", async () => {
		const spawnMessages: SpawnClientMsg[] = [];
		const attachCalls: string[] = [];
		const commandMessages: Array<Extract<ClientMessage, { type: "agent.command" }>> = [];
		const spawnGate = createDeferred<void>();
		let fastId = "";

		const { fake, client, agents, view } = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				spawnMessages.push(msg);
				fastId = msg.agentId!;
				const fastAgent = makeAgent({ agentId: fastId, name: "Fast Spawn Thread", runState: "running" });
				agents.push(fastAgent);
				void spawnGate.promise.then(() =>
					reply(node, msg.id, {
						agent: fastAgent,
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

		expect(client.hasCapability("n1", "agent")).toBe(true);
		await openDraft();
		const dockBefore = q("[data-composer-dock]")!;
		const textarea = q<HTMLTextAreaElement>("[data-agent-composer]")!;

		expect(q("[data-mode-pill]")).toBeNull();
		const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "spec.png", { type: "image/png" });
		fireEvent.change(q<HTMLInputElement>("[data-composer-file-input]")!, { target: { files: [pngFile] } });
		await waitFor(() => expect(q("[data-composer-image-chip='0']")).not.toBeNull());

		textarea.focus();
		sendAgentPrompt("Ship fast_spawn now");
		await waitFor(() => expect(spawnMessages).toHaveLength(1));
		expect(spawnMessages[0]).toMatchObject({ autoAttach: true, deferHydration: true, initialPrompt: { message: "Ship fast_spawn now" } });
		expect(spawnMessages[0]!.agentId).toMatch(UUIDV7_RE);
		expect(spawnMessages[0]!.clientNonce).toBeUndefined();
		expect(spawnMessages[0]!.initialPrompt?.images).toHaveLength(1);

		const initialBubble = await waitForEl("[data-agent-optimistic-prompt]");
		sendAgentPrompt("Follow-up after fast spawn");
		await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(2));

		spawnGate.resolve();
		await waitFor(() => expect(commandMessages).toHaveLength(1));
		expect(q(`[data-agent-thread='${fastId}']`)).not.toBeNull();
		expect(attachCalls).toEqual([]);
		expect(commandMessages[0]!.agentId).toBe(fastId);
		expect(commandMessages[0]!.command).toMatchObject({ type: "steer", message: "Follow-up after fast spawn" });
		expect(q("[data-composer-dock]")).toBe(dockBefore);
		expect(q("[data-agent-composer]")).toBe(textarea);
		expect(qa("[data-agent-row]").length).toBe(1);

		const thread = client.getSnapshot().nodes[0]?.agentThreads?.get(fastId);
		expect(thread).toMatchObject({ attached: true, hydrationState: "hydrated", spawnPhase: "hydrating" });
		expect(thread?.availableCommands?.some((c) => c.name === "deploy-fast")).toBe(true);
		expect(client.resolveCommands("n1", fastId, "agent").some((c) => c.name === "deploy-fast")).toBe(true);

		await emitEntry(fake, fastId, makeUserEntry("u-fast-1", "Ship fast_spawn now"));
		await waitFor(() => expect(q("[data-entry-id='u-fast-1']")).not.toBeNull());
		expect(q("[data-entry-id='u-fast-1']")).toBe(initialBubble);

		await emitEntry(fake, fastId, makeAgentEntry("a-fast-1", "assistant", "Done!", { parentId: "u-fast-1" }));
		await waitFor(() => expect(client.getSnapshot().nodes[0]?.agentThreads?.get(fastId)?.spawnPhase).toBeUndefined());
		expect(attachCalls).toEqual([]);
		view.unmount();
	});

	it("uses 1-RTT agent.fast_spawn for ConversationCanvas and CompanionAgentPane, and falls back cleanly on partial spawn replies", async () => {
		seedCompanionLayout();
		const compSpawnMsgs: SpawnClientMsg[] = [];
		const convSpawnMsgs: SpawnClientMsg[] = [];
		const fastAttachCalls: string[] = [];
		const fastCommandCalls: string[] = [];
		let compFastId = "";
		let convFastId = "";

		const fastHarness = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				compSpawnMsgs.push(msg);
				compFastId = msg.agentId!;
				const compFast = makeAgent({ agentId: compFastId, sessionId: "s-cf", rootSessionId: "s-cf", runState: "running" });
				fastHarness.agents.push(compFast);
				reply(node, msg.id, { agent: compFast, attached: true, promptAccepted: true });
			},
			onSpawnConversation: (msg, node) => {
				convSpawnMsgs.push(msg);
				convFastId = msg.agentId!;
				const convFast = makeConv({ agentId: convFastId, sessionId: "s-convf", rootSessionId: "s-convf", runState: "running" });
				fastHarness.agents.push(convFast);
				reply(node, msg.id, { agent: convFast, attached: true, promptAccepted: true });
			},
			onAttach: (msg, node) => { fastAttachCalls.push(msg.agentId); reply(node, msg.id, attachRes("running")); },
			onCommand: (msg, node) => { fastCommandCalls.push(`${msg.agentId}:${msg.command.type}`); reply(node, msg.id, { response: { command: msg.command.type } }); },
		});

		const companionPane = await waitForEl("[data-companion-agent]");
		await waitFor(() => expect(q("[data-draft-thread]", companionPane)).not.toBeNull());
		sendAgentPrompt("Fast companion prompt", companionPane);
		await waitFor(() => expect(compSpawnMsgs).toHaveLength(1));
		expect(compSpawnMsgs[0]).toMatchObject({ autoAttach: true, deferHydration: true, initialPrompt: { message: "Fast companion prompt" } });
		expect(compSpawnMsgs[0]!.agentId).toMatch(UUIDV7_RE);
		expect(compSpawnMsgs[0]!.clientNonce).toBeUndefined();
		await waitFor(() => expect(q(`[data-agent-thread='${compFastId}']`, companionPane)).not.toBeNull());

		fireEvent.click(await waitForEl<HTMLButtonElement>("[data-rail-domain='conversations']"));
		await waitFor(() => expect(q("[data-conversation-draft-empty]")).not.toBeNull());
		sendConvPrompt("Fast conversation prompt");
		await waitFor(() => expect(convSpawnMsgs).toHaveLength(1));
		expect(convSpawnMsgs[0]).toMatchObject({ autoAttach: true, deferHydration: true, initialPrompt: { message: "Fast conversation prompt" } });
		expect(convSpawnMsgs[0]!.agentId).toMatch(UUIDV7_RE);
		expect(convSpawnMsgs[0]!.clientNonce).toBeUndefined();
		await waitFor(() => expect(q(`[data-conversation-id='${convFastId}']`)).not.toBeNull());

		await new Promise((r) => setTimeout(r, 30));
		expect(fastAttachCalls).toEqual([]);
		expect(fastCommandCalls).toEqual([]);
		fastHarness.view.unmount();

		localStorage.clear();
		const spawnReqs: SpawnClientMsg[] = [];
		const wireOrder: string[] = [];

		const fbHarness = await mountWorkspaceHarness({
			onSpawn: (msg, node) => {
				spawnReqs.push(msg);
				wireOrder.push("spawn");
				const fbAgent = makeAgent({ agentId: msg.agentId!, sessionId: "s-fb", rootSessionId: "s-fb", runState: "running" });
				fbHarness.agents.push(fbAgent);
				reply(node, msg.id, { agent: fbAgent });
			},
			onAttach: (msg, node) => { wireOrder.push("attach"); reply(node, msg.id, attachRes("running")); },
			onCommand: (msg, node) => { wireOrder.push(`command:${msg.command.type}`); reply(node, msg.id, { response: { command: msg.command.type } }); },
		});

		await openDraft();
		sendAgentPrompt("Fallback check");
		await waitFor(() => expect(wireOrder).toContain("command:prompt"));
		expect(wireOrder).toEqual(["spawn", "attach", "command:prompt"]);
		expect(spawnReqs[0]!.autoAttach).toBe(true);
		expect(spawnReqs[0]!.agentId).toMatch(UUIDV7_RE);
		expect(spawnReqs[0]!.initialPrompt?.message).toBe("Fallback check");
		fbHarness.view.unmount();
	});

	it.each([false, true])(
		"marks only the initial prompt settled on fast_spawn promptAccepted, preserving queued follow-ups (emitCreatedBeforeSpawnReply=%s)",
		async (emitCreatedBeforeSpawnReply) => {
			const spawnGate = createDeferred<void>();
			const followUpCommandGate = createDeferred<void>();
			let capturedSpawnMsg: SpawnClientMsg | undefined;
			let targetAgent!: AgentInfo;
			const commandMessages: Array<Extract<ClientMessage, { type: "agent.command" }>> = [];
			const serverEntries: AgentAttachEntry[] = [];

			const { fake, client, agents, view } = await mountWorkspaceHarness({
				onAttach: (msg, node) => reply(node, msg.id, attachRes("running", [...serverEntries])),
				onSpawn: (msg, node) => {
					capturedSpawnMsg = msg;
					targetAgent = makeAgent({ agentId: msg.agentId!, name: "Queued Followup Fast Spawn", runState: "running" });
					agents.push(targetAgent);
					void spawnGate.promise.then(() =>
						reply(node, msg.id, { agent: targetAgent, attached: true, promptAccepted: true }),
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
			const agentId = capturedSpawnMsg!.agentId!;
			expect(agentId).toMatch(UUIDV7_RE);
			sendAgentPrompt("Queued follow-up while spawning");
			await waitFor(() => expect(qa("[data-agent-optimistic-prompt]").length).toBe(2));

			if (emitCreatedBeforeSpawnReply) {
				await act(async () => {
					await fake.send({ type: "agent.created", agent: targetAgent } as NodeMessage);
				});
				await waitFor(() => expect(client.isSpawningAgent("n1", agentId)).toBe(false));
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
