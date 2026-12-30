import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useContext, useRef } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MarkdownFileResolverContext } from "../src/components/Markdown";
import { ChangesStore } from "../src/nodes/changes";
import { NodeChannel } from "../src/nodes/channel";
import { type AgentThreadState, MAX_THREAD_NOTICES, NodesClient } from "../src/nodes/client";
import { estimateThreadBytes, estimateValueBytes } from "../src/nodes/client/normalize";
import type { AgentAttachEntry, AgentInfo, Body, ClientMessage } from "../src/nodes/contract";
import { EditorStore, MAX_HYDRATED_EDITOR_TABS } from "../src/nodes/editor";
import { NodeFiles } from "../src/nodes/files";
import { fuzzyScore, rankPaths } from "../src/nodes/fuzzy";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import type { WebSocketLike } from "../src/nodes/socket";
import { useInbox } from "../src/nodes/workspace/AgentRail";
import { ModelCatalogChart } from "../src/nodes/workspace/hud/ModelCatalogChart";
import { SEED_MODEL_CATALOG } from "../src/nodes/workspace/hud/modelCatalogClient";
import { type LayerTerminal, layerKey, MAX_BACKGROUND_LAYER_TERMINALS, selectLayerTerminals } from "../src/nodes/workspace/TerminalLayer";
import { ThreadTabShell } from "../src/nodes/workspace/ThreadTabShell";
import { useWorkspaceFileResolver } from "../src/nodes/workspace/threadCanvasHooks";
import { groupTranscriptEntries, WorklogGroupView } from "../src/nodes/workspace/WorklogGroup";
import {
	MAX_BROWSER_PINS,
	MAX_DESKTOP_SNAPSHOTS,
	MAX_DISMISSED_AUTO_CHIPS,
	MAX_PINNED_SURFACE_CHIPS,
	useSurfaceModes,
} from "../src/pages/workspace/useSurfaceModes";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { DEFAULT_HOME, makeTerminal, pinFakeNode, reply } from "./support/workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
	cleanup();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

function makeAgentEntry(
	id: string,
	role: "user" | "assistant" | "toolResult",
	text: string,
	extra: Record<string, unknown> = {},
): AgentAttachEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-12-21T00:00:00.000Z",
		message: {
			role,
			content: [{ type: "text", text }],
			timestamp: Date.now(),
			...extra,
		},
	} as AgentAttachEntry;
}

describe("Web Workspace Waves 1-3 Performance Regression Suite", () => {
	it("ChangesStore skips listener emissions when git.status snapshot is unchanged", async () => {
		const node = await FakeNode.create("node-changes-noop");
		const fs = new FakeFs(node);
		fs.status = {
			top: "/repo",
			branch: "main",
			truncated: false,
			entries: [{ path: "/repo/src/a.ts", x: " ", y: "M" }],
		};
		const { identity } = await pinFakeNode(node);
		const channel = new NodeChannel(node.route(), { identity, pinned: node.identity.fingerprint });
		await channel.start();
		await settle();
		const files = new NodeFiles(channel);
		const store = new ChangesStore(files, "/repo");
		const onEmit = vi.fn();
		store.subscribe(onEmit);

		await store.refresh();
		const firstSnapshot = store.getSnapshot();
		expect(firstSnapshot.status).toBe("ready");
		expect(onEmit).toHaveBeenCalledTimes(1);

		// Identical status -> zero emits and exact snapshot reference preserved.
		await store.refresh();
		await store.refresh();
		expect(onEmit).toHaveBeenCalledTimes(1);
		expect(store.getSnapshot()).toBe(firstSnapshot);

		// Real change -> emits once with updated snapshot.
		fs.status = {
			top: "/repo",
			branch: "main",
			truncated: false,
			entries: [
				{ path: "/repo/src/a.ts", x: " ", y: "M" },
				{ path: "/repo/src/b.ts", x: "?", y: "?" },
			],
		};
		await store.refresh();
		expect(onEmit).toHaveBeenCalledTimes(2);
		expect(store.getSnapshot()).not.toBe(firstSnapshot);

		store.dispose();
		files.dispose();
		channel.close("closed");
	});

	it("useWorkspaceFileResolver keeps a stable context function reference across recentFilePaths updates", () => {
		const observedResolvers: Array<((raw: string) => string | undefined) | undefined> = [];
		let consumerRenders = 0;

		function Consumer() {
			consumerRenders += 1;
			const fn = useContext(MarkdownFileResolverContext);
			return <div data-resolved={fn?.("recent.ts") ?? ""} />;
		}

		function Harness({ filePaths, recentFilePaths }: { filePaths: readonly string[]; recentFilePaths: readonly string[] }) {
			const resolver = useWorkspaceFileResolver(true, "/repo", filePaths, recentFilePaths);
			observedResolvers.push(resolver);
			return (
				<MarkdownFileResolverContext.Provider value={resolver}>
					<Consumer />
				</MarkdownFileResolverContext.Provider>
			);
		}

		const repoPaths = ["src/a.ts", "src/b.ts"];
		const view = render(<Harness filePaths={repoPaths} recentFilePaths={[]} />);
		expect(observedResolvers[0]?.("a.ts")).toBe("/repo/src/a.ts");
		expect(observedResolvers[0]?.("recent.ts")).toBeUndefined();
		expect(consumerRenders).toBe(1);

		// Updating recentFilePaths preserves the exact resolver closure identity (0 consumer re-renders)
		// while immediately resolving the new recent file through the ref-backed lookup.
		view.rerender(<Harness filePaths={repoPaths} recentFilePaths={["/repo/src/recent.ts"]} />);
		expect(observedResolvers[1]).toBe(observedResolvers[0]);
		expect(observedResolvers[0]?.("recent.ts")).toBe("/repo/src/recent.ts");
		expect(consumerRenders).toBe(1);
	});

	it("groupTranscriptEntries incrementally caches frozen earlier groups and collapsed WorklogGroupView skips rendering steps", () => {
		const entries: AgentAttachEntry[] = [];
		for (let i = 0; i < 12; i++) {
			entries.push(makeAgentEntry(`u-${i}`, "user", `Prompt ${i}`));
			entries.push({
				type: "message",
				id: `tc-${i}`,
				parentId: `u-${i}`,
				timestamp: "2026-12-21T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `src/file-${i}.ts` } }],
					timestamp: Date.now(),
				},
			} as AgentAttachEntry);
			entries.push(makeAgentEntry(`tr-${i}`, "toolResult", `contents-${i}`, { toolCallId: `call-${i}`, toolName: "read" }));
			entries.push(makeAgentEntry(`a-${i}`, "assistant", `Answer ${i}`));
		}

		const initial = groupTranscriptEntries(entries);
		const appended = [...entries, makeAgentEntry("u-12", "user", "Prompt 12")];
		const next = groupTranscriptEntries(appended);

		expect(next.length).toBe(initial.length + 1);
		// Every frozen earlier group before the tail preserves exact reference identity.
		for (let i = 0; i < initial.length - 1; i++) {
			expect(next[i]).toBe(initial[i]);
		}

		const worklog = initial.find((item) => item.kind === "worklog");
		expect(worklog?.kind).toBe("worklog");
		if (worklog?.kind === "worklog") {
			const view = render(<WorklogGroupView block={worklog} defaultExpanded={false} />);
			expect(view.container.querySelector("[data-worklog-step]")).toBeNull();
			fireEvent.click(view.container.querySelector("[data-worklog-summary]")!);
			expect(view.container.querySelector("[data-worklog-step]")).not.toBeNull();
		}
	});

	it("useInbox does not run a 1-second root ticker while agents are working", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_700_000_000_000);
		let renders = 0;
		const workingAgent: AgentInfo = {
			agentId: "ag-work",
			sessionId: "sess-work",
			rootSessionId: "sess-work",
			name: "Worker",
			cwd: "/repo",
			runState: "running",
			pendingRequests: [],
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		};
		const railAgents = [
			{
				key: "n1\nagent:ag-work",
				agent: workingAgent,
				node: {
					info: { id: "n1", name: "node1", online: true },
					link: {
						kind: "ready" as const,
						nodeFingerprint: "fp-1",
						welcome: {
							home: DEFAULT_HOME,
							capabilities: ["agent"],
							hostname: "h",
							platform: "darwin",
							arch: "arm64",
							nodeVersion: "22",
						} as never,
					},
					epoch: 1,
					terminals: [],
					listed: true,
					agents: [workingAgent],
					agentsListed: true,
				},
				place: "other",
				where: "repo",
			},
		];

		function Probe() {
			renders += 1;
			const inbox = useInbox(railAgents, undefined, false);
			return <div data-working-count={inbox.layout.working.length} />;
		}

		const view = render(<Probe />);
		expect(view.container.querySelector("[data-working-count]")?.getAttribute("data-working-count")).toBe("1");
		const afterMountRenders = renders;

		act(() => {
			vi.advanceTimersByTime(10_000);
		});
		// Zero 1Hz root ticks while working!
		expect(renders).toBe(afterMountRenders);
	});

	it("estimateValueBytes accounts for deep nesting and large arrays without blind-spot undercounting", () => {
		const deep = { a: { b: { c: { d: { e: { f: { g: "x".repeat(4_000) } } } } } } };
		expect(estimateValueBytes(deep)).toBeGreaterThan(7_500);

		const bigArray = Array.from({ length: 400 }, () => "y".repeat(200));
		expect(estimateValueBytes(bigArray)).toBeGreaterThan(100_000);

		const thread: AgentThreadState = {
			agentId: "ag-1",
			sessionId: "sess-1",
			generation: 1,
			leafId: null,
			resync: false,
			attached: true,
			hydrationState: "hydrated",
			entries: [],
			hasMoreBefore: false,
			runState: "running",
			streamingMessages: [{ messageId: "m1", contentIndex: 0, kind: "text", text: "z".repeat(2_000), thinking: "" }],
			bashExecutions: [],
			processes: [],
			notices: [{ id: "n1", title: "Notice", message: "m".repeat(500), tone: "info" }],
			loadedEntries: {},
		};
		expect(estimateThreadBytes(thread)).toBeGreaterThan(4_500);
	});

	it("NodesClient caps thread.notices, decouples entry_appended from root snapshot emits, and memoizes NodeView", async () => {
		const node1 = await FakeNode.create("node-1");
		const node2 = await FakeNode.create("node-2");
		const keyStore = new MemoryKeyStore();
		const identity = await clientIdentity(keyStore);
		for (const fake of [node1, node2]) {
			fake.allowed.add(identity.fingerprint);
			await keyStore.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: "k", name: fake.id, pinnedAt: 1 });
			const welcome = fake.welcome.bind(fake);
			fake.welcome = () => ({ ...welcome(), home: DEFAULT_HOME, capabilities: ["terminal", "files", "agent"] });
			fake.onMessage = (msg: ClientMessage, target: FakeNode) => {
				if (!("id" in msg)) return;
				if (msg.type === "term.list") return reply(target, msg.id, { terminals: [] });
				if (msg.type === "checkouts.list") return reply(target, msg.id, { checkouts: [], truncated: false });
				if (msg.type === "agent.list") {
					return reply(target, msg.id, {
						agents:
							target.id === "node-1"
								? [{ agentId: "ag-1", name: "A1", cwd: "/repo", runState: "running", createdAt: 1, updatedAt: 1 }]
								: [],
					});
				}
				if (msg.type === "agent.attach") {
					return reply(target, msg.id, {
						agent: { agentId: "ag-1", name: "A1", cwd: "/repo", runState: "running", createdAt: 1, updatedAt: 1 },
						entries: [],
						hasMoreBefore: false,
					});
				}
			};
		}

		const socket = {
			create: (): WebSocketLike => {
				const routes = new Map<string, ReturnType<FakeNode["route"]>>();
				const byId = new Map([
					["node-1", node1],
					["node-2", node2],
				]);
				let ch = 0;
				const emit = (frame: object) => queueMicrotask(() => ws.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) })));
				const ws: WebSocketLike = {
					readyState: 0,
					onopen: null,
					onmessage: null,
					onclose: null,
					onerror: null,
					send(text: string) {
						const f = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Body; code?: string };
						if (f.type === "open") {
							const target = byId.get(f.node ?? "");
							if (!target) return;
							const channel = `ch${++ch}`;
							const route = target.route(channel);
							route.onFrame = (body) => emit({ type: "frame", channel, body });
							route.onClose = (code) => emit({ type: "close", channel, code });
							routes.set(channel, route);
							emit({ type: "opened", ref: f.ref, channel, node: target.id });
						} else if (f.type === "frame") routes.get(f.channel!)?.send(f.body!);
						else if (f.type === "close") routes.get(f.channel!)?.close(f.code!);
					},
					close() {
						(ws as { readyState: number }).readyState = 3;
					},
				} as WebSocketLike;
				queueMicrotask(() => {
					(ws as { readyState: number }).readyState = 1;
					ws.onopen?.(new Event("open"));
					emit({
						type: "welcome",
						serverVersion: "0.9.0",
						transportVersion: 2,
						limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
					});
					emit({
						type: "nodes",
						items: [
							{ id: "node-1", name: "alpha", online: true },
							{ id: "node-2", name: "beta", online: true },
						],
					});
				});
				return ws;
			},
		};

		const client = new NodesClient({ socketUrl: "ws://pika.test/api/v1/node/connect", store: keyStore, label: "test", socket });
		client.start();
		await settle(40);
		await client.attachAgent("node-1", "ag-1");
		await settle(20);

		const snapBefore = client.getSnapshot();
		const node2ViewBefore = snapBefore.nodes.find((n) => n.info.id === "node-2");
		expect(node2ViewBefore).toBeDefined();

		const rootEmits = vi.fn();
		const threadEmits = vi.fn();
		const unsubRoot = client.subscribe(rootEmits);
		const unsubThread = client.subscribeAgentThread("node-1", "ag-1", threadEmits);

		// Plain entry_appended (no rail-affecting runState/title/pendingRequest change) -> 0 root emits, 1 per-thread emit.
		await node1.send({
			type: "agent.event",
			agentId: "ag-1",
			event: { type: "entry_appended", entry: makeAgentEntry("e-1", "assistant", "Hello world") },
		});
		await settle(20);
		expect(rootEmits).toHaveBeenCalledTimes(0);
		expect(threadEmits).toHaveBeenCalledTimes(1);
		expect(client.getAgentThreadSnapshot("node-1", "ag-1")?.entries.map((e) => e.id)).toEqual(["e-1"]);

		// Ring-cap thread.notices at MAX_THREAD_NOTICES (50).
		for (let i = 0; i < MAX_THREAD_NOTICES + 15; i++) {
			await node1.send({
				type: "agent.event",
				agentId: "ag-1",
				event: { type: "error", message: `msg-${i}` },
			});
		}
		await settle(20);
		const threadAfterNotices = client.getAgentThreadSnapshot("node-1", "ag-1");
		expect(threadAfterNotices?.notices.length).toBe(MAX_THREAD_NOTICES);
		expect(threadAfterNotices?.notices.at(-1)?.message).toBe(`msg-${MAX_THREAD_NOTICES + 14}`);

		// Unchanged node-2 preserves exact NodeView reference even after node-1 root emits!
		const node2ViewAfter = client.getSnapshot().nodes.find((n) => n.info.id === "node-2");
		expect(node2ViewAfter).toBe(node2ViewBefore);

		unsubRoot();
		unsubThread();
		client.dispose();
	});

	it("EditorStore LRU-dehydrates clean background tabs beyond 16 and releases fs.watch, while preserving dirty/pinned tabs", async () => {
		const node = await FakeNode.create("node-editor-lru");
		const fs = new FakeFs(node);
		for (let i = 0; i < MAX_HYDRATED_EDITOR_TABS + 4; i++) {
			fs.put(`/repo/f${i}.ts`, `export const v${i} = ${i};\n`);
		}
		const { identity } = await pinFakeNode(node);
		const channel = new NodeChannel(node.route(), { identity, pinned: node.identity.fingerprint });
		await channel.start();
		await settle();
		const files = new NodeFiles(channel);
		const store = new EditorStore();
		store.setFiles(files);

		// Open file 0 and make it dirty, open file 1 and pin it.
		await store.open("/repo/f0.ts");
		store.edit("file:/repo/f0.ts", "export const v0 = 999;\n");
		await store.open("/repo/f1.ts");
		store.setPinnedKeys(new Set(["file:/repo/f1.ts"]));

		for (let i = 2; i < MAX_HYDRATED_EDITOR_TABS + 4; i++) {
			await store.open(`/repo/f${i}.ts`);
		}
		await settle();

		// Total hydrated tabs capped at MAX_HYDRATED_EDITOR_TABS (16).
		expect(store.getSnapshot().tabs.length).toBe(MAX_HYDRATED_EDITOR_TABS);
		// Dirty f0 and pinned f1 survived; oldest clean tabs (f2..f5) were dehydrated and unwatched!
		expect(store.tab("file:/repo/f0.ts")).toBeDefined();
		expect(store.tab("file:/repo/f1.ts")).toBeDefined();
		expect(store.tab("file:/repo/f2.ts")).toBeUndefined();
		expect(store.tab("file:/repo/f5.ts")).toBeUndefined();
		expect([...fs.watches.values()]).not.toContain("/repo/f2.ts");
		expect(fs.watches.size).toBeLessThanOrEqual(MAX_HYDRATED_EDITOR_TABS);

		store.dispose();
		files.dispose();
		channel.close("closed");
	});

	it("selectLayerTerminals caps hidden off-place terminals to the 6 most recently visited while keeping active place terminals", () => {
		const candidates: LayerTerminal[] = Array.from({ length: 12 }, (_, i) => ({
			node: "n1",
			epoch: 1,
			channel: {} as NodeChannel,
			terminal: makeTerminal(`t${i}`, { cwd: `/repo/p${i}`, pid: i + 1, createdAt: i + 1, argv: ["bash"] }),
			home: DEFAULT_HOME,
		}));
		const activePlaceKeys = new Set([layerKey("n1", "t11")]);
		const recentVisitedKeys = Array.from({ length: 10 }, (_, i) => layerKey("n1", `t${i}`));
		const kept = selectLayerTerminals(candidates, activePlaceKeys, recentVisitedKeys);
		const keptIds = kept.map((entry) => entry.terminal.terminalId);

		// Keeps active t11 + 6 most recently visited (t4..t9); detaches t0..t3 and unvisited t10.
		expect(keptIds).toEqual(["t4", "t5", "t6", "t7", "t8", "t9", "t11"]);
		expect(kept.length).toBe(MAX_BACKGROUND_LAYER_TERMINALS + 1);
	});

	it("fuzzyScore and rankPaths match exact scoring and top-K tie-breaking across thousands of paths", () => {
		const paths = [
			"apps/web/src/nodes/workspace/ComposerDock.tsx",
			"apps/web/src/nodes/workspace/AgentThreadView.tsx",
			"packages/protocol/src/protocol.ts",
			...Array.from({ length: 3_000 }, (_, i) => `packages/pkg-${i}/src/module-${i}/file-${i}.ts`),
			"src/cd.ts",
		];
		const top = rankPaths("cd", paths, 5);
		expect(top).toHaveLength(5);
		expect(top[0]?.path).toBe("src/cd.ts");
		expect(top[0]!.score).toBeGreaterThan(top[1]!.score);
		expect(fuzzyScore("dock", "apps/web/src/nodes/workspace/ComposerDock.tsx")).toBeGreaterThan(
			fuzzyScore("dock", "apps/web/src/nodes/workspace/d/o/c/k.tsx")!,
		);
		expect(fuzzyScore("zzzzz", "apps/web/src/nodes/fuzzy.ts")).toBeUndefined();
	});

	it("typing in ThreadTabShell ComposerDock causes zero parent/shell re-renders", () => {
		let shellWrapperRenders = 0;
		const onCommand = vi.fn(async () => {});
		const agent: AgentInfo = {
			agentId: "ag-type",
			sessionId: "sess-type",
			rootSessionId: "sess-type",
			name: "Typist",
			cwd: "/repo",
			runState: "waiting_input",
			pendingRequests: [],
			archived: false,
			pinned: false,
			generation: 1,
			leafId: null,
			createdAt: 1,
			updatedAt: 1,
		};

		function ParentProbe() {
			shellWrapperRenders += 1;
			const countRef = useRef(0);
			countRef.current += 1;
			return (
				<ThreadTabShell
					mode="agent"
					mountKey="ag-type"
					node="n1"
					nodeName="node1"
					home={DEFAULT_HOME}
					connected
					agent={agent}
					onCommand={onCommand}
				/>
			);
		}

		const view = render(<ParentProbe />);
		const textarea = view.container.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
		expect(textarea).not.toBeNull();
		const rendersBeforeTyping = shellWrapperRenders;

		for (let i = 1; i <= 15; i++) {
			fireEvent.change(textarea, { target: { value: "Hello performance ".slice(0, i) } });
		}
		expect(textarea.value).toBe("Hello performan");
		expect(shellWrapperRenders).toBe(rendersBeforeTyping);
	});

	it("ModelCatalogChart uses compositor-only translate3d tooltip without backdropFilter", () => {
		const model = SEED_MODEL_CATALOG.models[0]!;
		const view = render(
			<ModelCatalogChart
				model={model}
				tier="standard"
				comparedModels={[]}
				chartMode="cost"
				showPareto={false}
				equipped={{ familyId: model.familyId, tier: "standard", effort: "high" }}
				equippedModel={model}
				onSelectPoint={vi.fn()}
			/>,
		);
		expect(view.container.querySelector("[data-chart-static-scene]")).not.toBeNull();
		const dot = view.container.querySelector(`[data-chart-point="${model.familyId}:standard:high"]`)!;
		fireEvent.mouseEnter(dot);
		const tooltip = view.container.querySelector<HTMLElement>("[data-chart-tooltip]")!;
		expect(tooltip).not.toBeNull();
		expect(tooltip.style.transform).toMatch(/^translate3d\(/);
		expect(tooltip.style.backdropFilter).toBe("");
		expect(tooltip.className).not.toContain("transition-[left,top]");
	});

	it("useSurfaceModes evicts dropped pin/snapshot images, caps pinnedSurfaceChips, and bounds dismissedAutoChipKeys", () => {
		let api!: ReturnType<typeof useSurfaceModes>;
		const shellStub = { setLayout: vi.fn(), reportActionError: vi.fn() } as never;

		function Harness({ majorMode = "browser" as const }: { majorMode?: "browser" | "desktop" }) {
			api = useSurfaceModes({
				shell: shellStub,
				snapshot: { status: "open", nodes: [] },
				ready: undefined,
				domain: "agents",
				majorMode,
				companionOpen: true,
				changedFileCount: 0,
				resolvedBoundAgentId: undefined,
				boundAgentRunning: false,
				agentActions: undefined,
			});
			return null;
		}

		const view = render(<Harness />);
		let firstPinId = "";
		for (let i = 0; i < MAX_BROWSER_PINS + 5; i++) {
			act(() => {
				api.handleBrowserInspectPin({
					url: "https://example.com",
					title: "Example",
					point: { x: 0.5, y: 0.5 },
					result: { found: true, selector: `button.pin-${i}`, tagName: "BUTTON", text: `Pin ${i}` },
					imageDataUrl: `data:image/png;base64,PIN${i}`,
				});
			});
			if (i === 0) firstPinId = api.browserPinnedElements[0]!.id;
		}
		expect(firstPinId).not.toBe("");
		expect(api.browserPinnedElements).toHaveLength(MAX_BROWSER_PINS);
		expect(api.activeSurfaceChips.filter((c) => c.kind === "browser-pin").length).toBeLessThanOrEqual(MAX_PINNED_SURFACE_CHIPS);

		// Re-selecting the evicted first pin must NOT find its deleted base64 image in browserPinImagesRef.
		act(() => {
			api.handleSelectBrowserPin({ id: firstPinId, selector: "button.pin-0" });
		});
		const reselected = api.activeSurfaceChips.find((c) => c.id === `browser-pin:${firstPinId}`);
		expect(reselected?.image).toBeUndefined();

		// Capture >30 desktop snapshots -> capped at 30.
		view.rerender(<Harness majorMode="desktop" />);
		for (let i = 0; i < MAX_DESKTOP_SNAPSHOTS + 5; i++) {
			act(() => {
				api.handleDesktopCaptureSnapshot({
					node: "n1",
					nodeName: "node1",
					kind: "full",
					rect: { x: 0, y: 0, width: 1, height: 1 },
					timestamp: i,
					imageDataUrl: `data:image/jpeg;base64,SNAP${i}`,
				});
			});
		}
		expect(api.desktopSnapshots).toHaveLength(MAX_DESKTOP_SNAPSHOTS);
		expect(api.activeSurfaceChips.filter((c) => c.kind === "desktop-frame").length).toBeLessThanOrEqual(MAX_PINNED_SURFACE_CHIPS);

		// Dismiss >100 auto URL chips -> oldest dismissed URL is evicted from the FIFO cap.
		view.rerender(<Harness majorMode="browser" />);
		for (let i = 0; i < MAX_DISMISSED_AUTO_CHIPS + 5; i++) {
			act(() => {
				api.dismissSurfaceChip(`browser-url:https://site-${i}.test`);
			});
		}
		act(() => {
			api.setBrowserLiveState((cur) => ({ ...cur, url: "https://site-0.test" }));
		});
		expect(api.activeSurfaceChips.some((c) => c.id === "browser-url:https://site-0.test")).toBe(true);
		act(() => {
			api.setBrowserLiveState((cur) => ({ ...cur, url: `https://site-${MAX_DISMISSED_AUTO_CHIPS + 4}.test` }));
		});
		expect(api.activeSurfaceChips.some((c) => c.id === `browser-url:https://site-${MAX_DISMISSED_AUTO_CHIPS + 4}.test`)).toBe(false);
	});
});
