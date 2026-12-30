/**
 * Regression tests for Monaco model lifecycle, render-phase purity, per-(node, key) view state scoping,
 * and multi-node `beforeunload` dirty checks across `CodeEditor`, `FilePanel`, and `Deck`.
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Route, Routes } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Theme } from "../src/lib/theme";
import { NodesClient } from "../src/nodes/client";
import type { Body, ClientMessage } from "../src/nodes/contract";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import type { WebSocketLike } from "../src/nodes/socket";
import { fakeKey, gitCheckout } from "./support/checkouts";
import { FakeFs } from "./support/fakeFs";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { DEFAULT_HOME, jsonResponse, makeTerminal, reply } from "./support/workspace";

const monacoMock = await vi.hoisted(async () => (await import("./support/monaco")).createMonacoMock());
vi.mock("../src/nodes/monaco/setup", () => ({
	monaco: monacoMock.monaco,
	themeName: (t: Theme) => `pika-${t}`,
	setTextModelReferenceHandler: vi.fn(),
}));

import CodeEditor, { pruneModels } from "../src/nodes/CodeEditor";
import { EditorTabBody, pruneCodeEditorModels } from "../src/nodes/FilePanel";
import { hasDirtyEditorTab, NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
});

const fileTab = (path: string, text: string, extra: Partial<FileTab> = {}): FileTab => ({
	kind: "file",
	key: `file:${path}`,
	path,
	name: path.slice(path.lastIndexOf("/") + 1) || path,
	body: {
		kind: "text",
		text,
		saved: text,
		stat: { size: text.length, mtimeMs: 1, hash: "h1" },
		hasLeadingBom: false,
		savedHasLeadingBom: false,
	},
	saving: false,
	compare: false,
	watched: true,
	tabIncarnation: 1,
	mutationEpoch: 0,
	verifySeq: 0,
	localRevision: 0,
	loadInFlight: false,
	...extra,
});
const editorEl = (tab: FileTab, open: string[], scope = "node-1") => (
	<CodeEditor scope={scope} tab={tab} open={open} theme="dark" onChange={vi.fn()} onSave={vi.fn()} />
);
const tabBodyEl = (store: EditorStore, tab: FileTab, keys: string[]) => (
	<EditorTabBody
		node="node-1"
		nodeName="node01"
		home={DEFAULT_HOME}
		store={store}
		tab={tab}
		keys={keys}
		theme="dark"
		diffInline={false}
		onDiffInline={vi.fn()}
	/>
);

beforeEach(() => monacoMock.reset());
afterEach(() => {
	cleanup();
	pruneModels("node-1", new Set());
	pruneModels("node-2", new Set());
	monacoMock.reset();
});

describe("CodeEditor invariants", () => {
	it("does not create Monaco models synchronously during the React render phase (CodeView and CompareView)", () => {
		const observed: number[] = [];
		function RenderProbe() {
			observed.push(monacoMock.createModel.mock.calls.length);
			return null;
		}

		const tab = fileTab("/repo/a.ts", "const a = 1;\n");
		const view = render(
			<>
				{editorEl(tab, [tab.key])}
				<RenderProbe />
			</>,
		);
		expect(observed).toEqual([0]);
		expect(monacoMock.createModel).toHaveBeenCalledTimes(1);

		const compareTab = fileTab("/repo/compare.ts", "mine\n", {
			compare: true,
			disk: { kind: "changed", stat: { size: 7, mtimeMs: 2, hash: "h2" }, text: "theirs\n" },
		});
		const before = monacoMock.createModel.mock.calls.length;
		observed.length = 0;
		view.rerender(
			<>
				{editorEl(compareTab, [compareTab.key])}
				<RenderProbe />
			</>,
		);
		expect(observed).toEqual([before]);
		expect(monacoMock.createModel).toHaveBeenCalledTimes(before + 2);
		view.unmount();
	});

	it("prunes leaked ITextModels and saved view states when closing tabs and when unmounting the last tab", () => {
		const [tabA, tabB] = [fileTab("/repo/a.ts", "alpha\n"), fileTab("/repo/b.ts", "beta\n")];
		const view = render(editorEl(tabA, [tabA.key, tabB.key]));
		const [editor, modelA] = [monacoMock.editors[0]!, monacoMock.models[0]!];
		editor.viewState = { scrollTop: 320, cursor: { lineNumber: 18, column: 4 } };

		view.rerender(editorEl(tabB, [tabA.key, tabB.key]));
		const modelB = monacoMock.models[1]!;
		expect([modelA.disposed, modelB.disposed]).toEqual([false, false]);

		view.rerender(editorEl(tabB, [tabB.key]));
		expect([modelA.disposed, modelB.disposed]).toEqual([true, false]);

		editor.restoreViewState.mockClear();
		view.rerender(editorEl(tabA, [tabA.key, tabB.key]));
		const modelA2 = monacoMock.models[2]!;
		expect(modelA2).not.toBe(modelA);
		expect(editor.restoreViewState).not.toHaveBeenCalled();

		monacoMock.events.length = 0;
		view.unmount();
		expect([modelA2.disposed, modelB.disposed]).toEqual([true, true]);
		const detachIdx = monacoMock.events.indexOf("editor.setModel(null)");
		expect(detachIdx).toBeGreaterThanOrEqual(0);
		expect(detachIdx).toBeLessThan(monacoMock.events.indexOf(`model.dispose(m${modelA2.id})`));
	});

	it("keeps split-group models alive until the last editor in a scope unmounts, and detaches CompareView before disposal", () => {
		const [tabA, tabB] = [fileTab("/repo/a.ts", "alpha\n"), fileTab("/repo/b.ts", "beta\n")];
		const view = render(
			<>
				{editorEl(tabA, [tabA.key, tabB.key])}
				{editorEl(tabB, [tabA.key, tabB.key])}
			</>,
		);
		const [modelA, modelB] = monacoMock.models;
		expect([modelA!.disposed, modelB!.disposed]).toEqual([false, false]);

		view.rerender(editorEl(tabB, [tabB.key]));
		expect([modelA!.disposed, modelB!.disposed]).toEqual([true, false]);

		const compareB = fileTab("/repo/b.ts", "beta\n", {
			compare: true,
			disk: { kind: "changed", stat: { size: 5, mtimeMs: 2, hash: "h2" }, text: "disk\n" },
		});
		view.rerender(editorEl(compareB, [compareB.key]));
		const originalModel = monacoMock.models[2]!;
		monacoMock.events.length = 0;

		view.unmount();
		expect([originalModel.disposed, modelB!.disposed]).toEqual([true, true]);
		const detachIdx = monacoMock.events.indexOf("diff.setModel(null)");
		expect(detachIdx).toBeGreaterThanOrEqual(0);
		expect(detachIdx).toBeLessThan(monacoMock.events.indexOf(`model.dispose(m${modelB!.id})`));
		expect(detachIdx).toBeLessThan(monacoMock.events.indexOf(`model.dispose(m${originalModel.id})`));
	});

	it("prunes closed text models from FilePanel even when the active tab switches to a non-text body", async () => {
		const store = new EditorStore();
		const textTab = fileTab("/repo/readme.ts", "# hi\n");
		const binaryTab: FileTab = { ...fileTab("/repo/logo.png", ""), body: { kind: "binary", size: 64 } };

		const view = render(tabBodyEl(store, textTab, [textTab.key, binaryTab.key]));
		await waitFor(() => expect(monacoMock.models.length).toBe(1));
		const textModel = monacoMock.models[0]!;
		expect(textModel.disposed).toBe(false);

		view.rerender(tabBodyEl(store, binaryTab, [binaryTab.key]));
		expect(textModel.disposed).toBe(true);

		const [tab1, tab2] = [fileTab("/repo/one.ts", "one\n"), fileTab("/repo/two.ts", "two\n")];
		const direct = render(editorEl(tab1, [tab1.key, tab2.key]));
		const model1 = monacoMock.models.at(-1)!;
		direct.rerender(editorEl(tab2, [tab1.key, tab2.key]));
		expect(model1.disposed).toBe(false);
		pruneCodeEditorModels("node-1", new Set([tab2.key]));
		expect(model1.disposed).toBe(true);

		direct.unmount();
		view.unmount();
		store.dispose();
	});

	it("scopes Monaco models and saved view states per (node, key) without colliding across scopes, and releases prior scope on switch", () => {
		const [readme1, other1] = [fileTab("/repo/README.md", "# node-1\n"), fileTab("/repo/other.ts", "// 1\n")];
		const [readme2, other2] = [fileTab("/repo/README.md", "# node-2\n"), fileTab("/repo/other.ts", "// 2\n")];
		const [viewState1, viewState2] = [
			{ scrollTop: 500, cursor: { lineNumber: 42, column: 1 } },
			{ scrollTop: 90, cursor: { lineNumber: 7, column: 3 } },
		];

		// Concurrent scopes for two nodes keep independent models and view states for the same path.
		const view = render(
			<>
				{editorEl(readme1, [readme1.key, other1.key], "node-1")}
				{editorEl(readme2, [readme2.key, other2.key], "node-2")}
			</>,
		);
		const [editor1, editor2] = [monacoMock.editors[0]!, monacoMock.editors[1]!];
		const [model1, model2] = [monacoMock.models[0]!, monacoMock.models[1]!];
		expect(model1).not.toBe(model2);
		expect(model1.value).toBe("# node-1\n");
		expect(model2.value).toBe("# node-2\n");
		editor1.viewState = viewState1;
		editor2.viewState = viewState2;

		// Switch both editors to another tab in their respective scopes, then switch back.
		view.rerender(
			<>
				{editorEl(other1, [readme1.key, other1.key], "node-1")}
				{editorEl(other2, [readme2.key, other2.key], "node-2")}
			</>,
		);
		editor1.restoreViewState.mockClear();
		editor2.restoreViewState.mockClear();
		view.rerender(
			<>
				{editorEl(readme1, [readme1.key, other1.key], "node-1")}
				{editorEl(readme2, [readme2.key, other2.key], "node-2")}
			</>,
		);
		expect(editor1.getModel()).toBe(model1);
		expect(editor2.getModel()).toBe(model2);
		expect(editor1.restoreViewState).toHaveBeenCalledWith(viewState1);
		expect(editor2.restoreViewState).toHaveBeenCalledWith(viewState2);
		view.unmount();
		expect([model1.disposed, model2.disposed]).toEqual([true, true]);

		// Switching a single CodeEditor instance from node-1 to node-2 must release node-1's scope lease and dispose its model.
		monacoMock.reset();
		const single = render(editorEl(readme1, [readme1.key], "node-1"));
		const firstModel = monacoMock.models[0]!;
		expect(firstModel.disposed).toBe(false);
		single.rerender(editorEl(readme2, [readme2.key], "node-2"));
		const secondModel = monacoMock.models[1]!;
		expect(firstModel.disposed).toBe(true);
		expect(secondModel.disposed).toBe(false);
		single.unmount();
		expect(secondModel.disposed).toBe(true);
	});
});

function multiNodeSocket(nodes: readonly { node: FakeNode; name: string }[]): () => WebSocketLike {
	return () => {
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
		const byId = new Map(nodes.map((e) => [e.node.id, e.node]));
		let channels = 0;
		const emit = (frame: object) => queueMicrotask(() => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) })));
		const socket: WebSocketLike = {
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
					const channel = `ch${++channels}`;
					const route = target.route(channel);
					route.onFrame = (body) => emit({ type: "frame", channel, body });
					route.onClose = (code) => emit({ type: "close", channel, code });
					routes.set(channel, route);
					emit({ type: "opened", ref: f.ref, channel, node: target.id });
				} else if (f.type === "frame") routes.get(f.channel!)?.send(f.body!);
				else if (f.type === "close") routes.get(f.channel!)?.close(f.code!);
			},
			close() {
				(socket as { readyState: number }).readyState = 3;
			},
		} as WebSocketLike;
		queueMicrotask(() => {
			(socket as { readyState: number }).readyState = 1;
			socket.onopen?.(new Event("open"));
			emit({
				type: "welcome",
				serverVersion: "0.9.0",
				transportVersion: 2,
				limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 },
			});
			emit({ type: "nodes", items: nodes.map((e) => ({ id: e.node.id, name: e.name, online: true })) });
		});
		return socket;
	};
}

async function setupTwoNodes() {
	const [node1, node2] = await Promise.all([FakeNode.create("node-1"), FakeNode.create("node-2")]);
	const [fs1, fs2] = [new FakeFs(node1), new FakeFs(node2)];
	const keyStore = new MemoryKeyStore();
	const identity = await clientIdentity(keyStore);
	for (const node of [node1, node2]) {
		node.allowed.add(identity.fingerprint);
		await keyStore.pin({ node: node.id, fingerprint: node.identity.fingerprint, publicKey: "k", name: node.id, pinnedAt: 1 });
	}
	const socket = {
		create: multiNodeSocket([
			{ node: node1, name: "alpha" },
			{ node: node2, name: "beta" },
		]),
	};
	return { node1, node2, fs1, fs2, keyStore, socket };
}

const deckFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = new URL(String(input), "http://pika.test");
	if (url.pathname === "/api/health") return jsonResponse({ ok: true, version: "0.9.0", basePath: "/", features: ["nodes"] });
	if (url.pathname === "/api/v1/workspace/project-keys") {
		return jsonResponse({ keys: (JSON.parse(String(init?.body)) as { items: Parameters<typeof fakeKey>[0][] }).items.map(fakeKey) });
	}
	if (url.pathname === "/api/v1/workspace/projects") return jsonResponse({ projects: [] });
	return jsonResponse({ error: "not_found" }, 404);
}) as typeof fetch;

const fireBeforeUnload = () => {
	const event = new Event("beforeunload", { cancelable: true });
	window.dispatchEvent(event);
	return event.defaultPrevented;
};

describe("Deck multi-node beforeunload dirty check", () => {
	it("checks dirty tabs across every open EditorStore via hasDirtyEditorTab", async () => {
		const { fs1, fs2, keyStore, socket } = await setupTwoNodes();
		fs1.put("/repo/a.ts", "clean-1\n");
		fs2.put("/repo/a.ts", "clean-2\n");

		const client = new NodesClient({ socketUrl: "ws://pika.test/api/v1/node/connect", store: keyStore, label: "test", socket });
		client.start();
		await waitFor(() => {
			expect(client.files("node-1")).toBeDefined();
			expect(client.files("node-2")).toBeDefined();
		});

		const [store1, store2] = [new EditorStore(), new EditorStore()];
		store1.setFiles(client.files("node-1"));
		store2.setFiles(client.files("node-2"));
		await Promise.all([store1.open("/repo/a.ts"), store2.open("/repo/a.ts")]);
		expect(store1.tab("file:/repo/a.ts")).toMatchObject({ body: { kind: "text", text: "clean-1\n" } });
		expect(hasDirtyEditorTab([store1, store2])).toBe(false);

		store1.edit("file:/repo/a.ts", "dirty-1\n");
		expect(hasDirtyEditorTab([store1, store2])).toBe(true);
		store1.edit("file:/repo/a.ts", "clean-1\n");
		expect(hasDirtyEditorTab([store1, store2])).toBe(false);

		store1.dispose();
		store2.dispose();
		client.dispose();
	});

	it("warns on beforeunload when a non-active background node has an unsaved tab, and stays silent when all nodes are clean", async () => {
		const { node1, node2, fs1, fs2, keyStore, socket } = await setupTwoNodes();
		const [repo1, repo2] = [gitCheckout("c1", `${DEFAULT_HOME}/repo-one`), gitCheckout("c2", `${DEFAULT_HOME}/repo-two`)];
		fs1.put(`${DEFAULT_HOME}/repo-one/notes.ts`, "original\n");
		fs2.put(`${DEFAULT_HOME}/repo-two/notes.ts`, "clean\n");
		fs1.status = { top: repo1.path, branch: "main", entries: [], truncated: false };
		fs2.status = { top: repo2.path, branch: "main", entries: [], truncated: false };

		for (const [node, repo, termId] of [
			[node1, repo1, "t1"],
			[node2, repo2, "t2"],
		] as const) {
			const welcome = node.welcome.bind(node);
			node.welcome = () => ({ ...welcome(), home: DEFAULT_HOME, capabilities: ["terminal", "files", "agent"] });
			const terms = [
				makeTerminal(termId, {
					cwd: repo.path,
					pid: 1,
					createdAt: 1,
					argv: ["/bin/zsh", "-l"],
					checkoutId: repo.id,
					worktreePath: repo.path,
				}),
			];
			const fsHandler = node.onMessage;
			node.onMessage = (msg: ClientMessage, fake: FakeNode) => {
				if ("id" in msg && msg.type === "term.list") return reply(fake, msg.id, { terminals: terms });
				if ("id" in msg && msg.type === "checkouts.list") return reply(fake, msg.id, { checkouts: [repo], truncated: false });
				fsHandler(msg, fake);
			};
		}

		let client: NodesClient | undefined;
		const factory = (opts: ConstructorParameters<typeof NodesClient>[0]) =>
			(client = new NodesClient({ ...opts, store: keyStore, socket }));
		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<Routes>
					<Route path="/workspace/:node?/:terminal?" element={<WorkspacePage />} />
				</Routes>
			</NodesClientFactory.Provider>,
			deckFetch,
			"/workspace/node-1",
		);

		await waitFor(() => {
			expect(client?.files("node-1")).toBeDefined();
			expect(client?.files("node-2")).toBeDefined();
		});
		await act(() => settle(40));
		await waitFor(() => expect(document.querySelector("[data-quick-open-bar]")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-quick-open-bar]")!);
		await waitFor(() => expect(document.querySelector("[data-quick-open-input]")).not.toBeNull());
		const quickInput = document.querySelector<HTMLInputElement>("[data-quick-open-input]")!;
		fireEvent.change(quickInput, { target: { value: "notes.ts" } });
		await waitFor(() => expect(document.querySelector("[role='option'][data-kind='file']")).not.toBeNull());
		fireEvent.click(document.querySelector("[role='option'][data-kind='file']")!);
		await waitFor(() => expect(monacoMock.models).toHaveLength(1));
		const node1Model = monacoMock.models[0]!;
		expect(node1Model.value).toBe("original\n");
		expect(fireBeforeUnload()).toBe(false);

		await act(async () => node1Model.simulateEdit("unsaved edit\n"));
		await waitFor(() => expect(fireBeforeUnload()).toBe(true));

		// Switch rail grouping to Machines so we can navigate between node-1 and node-2 directly.
		const groupTrigger = document.querySelector<HTMLElement>("[data-group-by-trigger]");
		expect(groupTrigger).not.toBeNull();
		fireEvent.click(groupTrigger!);
		const machinesItem = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-group-by-option='machine']");
			expect(el).not.toBeNull();
			return el!;
		});
		fireEvent.click(machinesItem);

		await waitFor(() => expect(document.querySelector("[data-node='node-2']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-node='node-2']")!);
		await waitFor(() => expect(document.querySelector("[data-machine-canvas='node-2']")).not.toBeNull());
		await waitFor(() => expect(document.querySelector("[data-code-editor]")).toBeNull());
		expect(fireBeforeUnload()).toBe(true);

		fireEvent.click(document.querySelector("[data-node='node-1']")!);
		await waitFor(() => expect(document.querySelector("[data-machine-canvas='node-1']")).not.toBeNull());
		expect(fireBeforeUnload()).toBe(true);
		fireEvent.click(document.querySelector(`[data-machine-checkout='${repo1.id}'] button`)!);
		await waitFor(() => expect(document.querySelector("[data-tab-id='file:/home/me/repo-one/notes.ts']")).not.toBeNull());
		fireEvent.click(document.querySelector("[data-tab-id='file:/home/me/repo-one/notes.ts'] [role='tab']")!);
		await waitFor(() => expect(document.querySelector("[data-code-editor]")).not.toBeNull());
		const activeModel = monacoMock.editors.at(-1)?.getModel();
		expect(activeModel?.value).toBe("unsaved edit\n");
		await act(async () => activeModel!.simulateEdit("original\n"));
		await waitFor(() => expect(fireBeforeUnload()).toBe(false));

		view.unmount();
		expect(monacoMock.models.every((m) => m.disposed)).toBe(true);
		client?.dispose();
	});
});
