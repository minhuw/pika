import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useShallow } from "zustand/react/shallow";
import { PikaApi } from "../src/lib/api";
import { preloadOverlays } from "../src/nodes/chrome/OnDemand";
import type { NodesClient, NodesSnapshot, NodeView } from "../src/nodes/client";
import { WorkspaceHub } from "../src/nodes/workspace/store";
import { NodesClientFactory, WorkspacePage } from "../src/pages/Workspace";
import { SHELL_SELECTORS } from "../src/pages/workspace/shellSelectors";
import { type WorkspaceShellSnapshot, WorkspaceShellStore } from "../src/pages/workspace/store";
import { useWorkspaceShellSelector, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { WorkspaceDialogsLayer, type WorkspaceDialogsLayerProps } from "../src/pages/workspace/WorkspaceDialogsLayer";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { DEFAULT_HOME, jsonResponse, MULTI_PROVIDER_CATALOG, makeNodeView, makeTerminal } from "./support/workspace";

type SelectorKey = keyof typeof SHELL_SELECTORS;

const SELECTOR_KEYS = Object.keys(SHELL_SELECTORS) as SelectorKey[];

function createStore() {
	return new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true });
}

function makeDialogsProps(store: WorkspaceShellStore, overrides: Partial<WorkspaceDialogsLayerProps> = {}): WorkspaceDialogsLayerProps {
	const node: NodeView = makeNodeView("n1", [], {
		name: "mac",
		home: DEFAULT_HOME,
		terminals: [makeTerminal("t1")],
	});
	const snapshot: NodesSnapshot = {
		status: "open",
		nodes: [node],
	};
	const hub = new WorkspaceHub();
	const clientStub = {
		clientRole: () => "admin",
		channel: () => undefined,
		files: () => undefined,
		identitySpki: () => "spki-test-key",
		identitySpkiBytes: () => new Uint8Array([1, 2, 3]),
		listModels: async () => [],
		agentModelCatalog: async () => MULTI_PROVIDER_CATALOG,
		onEvent: () => () => {},
	} as unknown as NodesClient;

	return {
		api: new PikaApi("/", createFakeServer({}).fetch),
		client: clientStub,
		snapshot,
		darwinDesktop: false,
		aggregatedModelProviders: MULTI_PROVIDER_CATALOG,
		refreshAllModels: vi.fn(),
		permission: "default",
		requestPermission: vi.fn(),
		rendererFallback: undefined,
		healthVersion: "0.4.0",
		healthRevision: "abc1234",
		navigate: vi.fn(),
		signOut: undefined,
		hub,
		placeMenuNode: null,
		ready: node,
		readyFiles: undefined,
		onScreenInfo: undefined,
		place: DEFAULT_HOME,
		roots: [{ path: DEFAULT_HOME, label: "Home" }],
		home: DEFAULT_HOME,
		railNodes: new Map(),
		agentMap: new Map(),
		modelCatalogs: new Map([[node.info.id, MULTI_PROVIDER_CATALOG]]),
		viewOf: (id) => (id === node.info.id ? node : undefined),
		checkoutOf: () => undefined,
		homeOf: () => DEFAULT_HOME,
		folderPickerProps: () => ({
			nodeName: node.info.name,
			home: DEFAULT_HOME,
			quickRoots: [{ label: "Home", path: DEFAULT_HOME }],
		}),
		nodeClient: () => clientStub,
		openPlace: vi.fn(),
		openEditor: vi.fn(() => "tab-1"),
		onSelectThread: vi.fn(),
		onSelectConversation: vi.fn(),
		newTerminal: vi.fn(),
		handleConnectProvider: (nodeId) => store.openClientSettings("models", nodeId),
		refreshWorkspaces: vi.fn(async () => {}),
		workspaceSyncSeqRef: { current: 0 },
		setAgentWorkspaceOverrides: vi.fn(),
		onConfirmRemoveProject: vi.fn(),
		discardUnsaved: () => {},
		...overrides,
	};
}

beforeAll(async () => {
	await preloadOverlays();
});

afterEach(() => {
	cleanup();
	localStorage.clear();
});

describe("WorkspaceShellStore selector subscriptions", () => {
	function mountSubscribers(store: WorkspaceShellStore) {
		const counts = Object.fromEntries(SELECTOR_KEYS.map((k) => [k, 0])) as Record<SelectorKey, number>;

		function Probe({ name }: { name: SelectorKey }) {
			counts[name] += 1;
			const selector = SHELL_SELECTORS[name] as (state: WorkspaceShellSnapshot) => Record<string, unknown>;
			const slice = useWorkspaceShellSelector(useShallow(selector));
			return <div data-probe={name}>{Object.keys(slice).length}</div>;
		}

		render(
			<WorkspaceShellProvider store={store}>
				{SELECTOR_KEYS.map((name) => (
					<Probe key={name} name={name} />
				))}
			</WorkspaceShellProvider>,
		);

		const snap = () => ({ ...counts });
		const delta = (before: Record<SelectorKey, number>) =>
			Object.fromEntries(SELECTOR_KEYS.map((k) => [k, counts[k] - before[k]])) as Record<SelectorKey, number>;

		return { counts, snap, delta };
	}

	it("only re-renders subscribers whose selected fields actually change", () => {
		const store = createStore();
		const { counts, snap, delta } = mountSubscribers(store);

		for (const key of SELECTOR_KEYS) {
			expect(counts[key], `${key} initial render`).toBe(1);
		}

		// Patching `notice` — only WorkspaceDialogsLayer selects it.
		let before = snap();
		act(() => store.setNotice({ id: 1, message: "Removed alpha" }));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 1,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 0,
		});

		// Patching `quickOpen` — only WorkspaceDialogsLayer selects it.
		before = snap();
		act(() => store.setQuickOpen(true));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 1,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 0,
		});

		// Patching `killing` — only WorkspaceDialogsLayer selects it.
		before = snap();
		act(() => store.setKilling({ node: "n1", terminal: makeTerminal("t1") }));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 1,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 0,
		});

		// Patching `clientSettingsSection` — only ClientSettingsOverlay and WorkspaceActivityRail select it.
		before = snap();
		act(() => store.openClientSettings("nodes"));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 1,
			WorkspaceDialogsLayer: 0,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 1,
			WorkspaceTopBar: 0,
		});

		// Patching `modeSwitcherOpen` — only WorkspaceTopBar selects it.
		before = snap();
		act(() => store.setModeSwitcherOpen(true));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 0,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 1,
		});

		// Patching `actionError` — only WorkspaceMainCanvas selects it.
		before = snap();
		act(() => store.setActionError("Boom", "req-1"));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 1,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 0,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 0,
		});

		// Patching `busy` — NodesWorkspaceContent, WorkspaceDialogsLayer, WorkspaceSidebar, WorkspaceTopBar select it.
		before = snap();
		act(() => store.patch({ busy: true }));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 1,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 1,
			WorkspaceSidebar: 1,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 1,
		});

		// Patching the same values is a no-op for every subscriber.
		before = snap();
		act(() => store.patch({ busy: true, quickOpen: true, modeSwitcherOpen: true }));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 0,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 0,
		});
	});

	it("excludes `domain` from WorkspaceDialogsLayer's selector and reads it lazily via getState()", () => {
		const store = createStore();
		const { snap, delta } = mountSubscribers(store);

		expect("domain" in SHELL_SELECTORS.WorkspaceDialogsLayer(store.getState())).toBe(false);

		const before = snap();
		act(() => store.setDomain("pika"));
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 1,
			WorkspaceMainCanvas: 1,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 0,
			WorkspaceSidebar: 1,
			WorkspaceActivityRail: 1,
			WorkspaceTopBar: 1,
		});
		expect(store.getState().domain).toBe("pika");
	});

	it("never re-renders any subscriber when mutating `commands.current`", () => {
		const store = createStore();
		const { snap, delta } = mountSubscribers(store);

		const before = snap();
		act(() => {
			store.commands.current.quickOpen = () => {};
			store.commands.current = { help: () => {} };
		});
		expect(delta(before)).toEqual({
			NodesWorkspaceContent: 0,
			WorkspaceMainCanvas: 0,
			ClientSettingsOverlay: 0,
			WorkspaceDialogsLayer: 0,
			WorkspaceSidebar: 0,
			WorkspaceActivityRail: 0,
			WorkspaceTopBar: 0,
		});
	});
});

describe("WorkspaceShellStore dual-mount isolation", () => {
	it("keeps settings, quickOpen, and notices completely isolated between two mounted providers", () => {
		const storeA = createStore();
		const storeB = createStore();
		const fetchImpl = createFakeServer({}).fetch;

		function MountObserver({ id }: { id: string }) {
			const { quickOpen } = useWorkspaceShellSelector(useShallow(SHELL_SELECTORS.WorkspaceDialogsLayer));
			const { clientSettingsSection } = useWorkspaceShellSelector(useShallow(SHELL_SELECTORS.ClientSettingsOverlay));
			return <div data-mount={id} data-quick-open={String(quickOpen)} data-settings={clientSettingsSection ?? "closed"} />;
		}

		renderWithApi(
			<>
				<div data-host="a">
					<WorkspaceShellProvider store={storeA}>
						<MountObserver id="a" />
						<WorkspaceDialogsLayer {...makeDialogsProps(storeA)} />
					</WorkspaceShellProvider>
				</div>
				<div data-host="b">
					<WorkspaceShellProvider store={storeB}>
						<MountObserver id="b" />
						<WorkspaceDialogsLayer {...makeDialogsProps(storeB)} />
					</WorkspaceShellProvider>
				</div>
			</>,
			fetchImpl,
			"/workspace",
		);

		const mountA = () => document.querySelector<HTMLElement>("[data-mount='a']")!;
		const mountB = () => document.querySelector<HTMLElement>("[data-mount='b']")!;

		expect(mountA().dataset.settings).toBe("closed");
		expect(mountB().dataset.settings).toBe("closed");

		// Open Settings + QuickOpen in mount A only.
		act(() => {
			storeA.openClientSettings("nodes");
			storeA.setQuickOpen(true);
		});

		expect(storeA.getState().clientSettingsSection).toBe("nodes");
		expect(storeA.getState().quickOpen).toBe(true);
		expect(storeB.getState().clientSettingsSection).toBeNull();
		expect(storeB.getState().quickOpen).toBe(false);

		expect(mountA().dataset.settings).toBe("nodes");
		expect(mountA().dataset.quickOpen).toBe("true");
		expect(mountB().dataset.settings).toBe("closed");
		expect(mountB().dataset.quickOpen).toBe("false");

		// Exactly one ClientSettingsView rendered, belonging to host A.
		expect(document.querySelectorAll("[data-client-settings='nodes']")).toHaveLength(1);
		expect(document.querySelector("[data-host='a'] [data-client-settings='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-host='b'] [data-client-settings='nodes']")).toBeNull();

		// Opening a different section in mount B does not clobber mount A.
		act(() => storeB.openClientSettings("about"));
		expect(storeA.getState().clientSettingsSection).toBe("nodes");
		expect(storeB.getState().clientSettingsSection).toBe("about");
		expect(document.querySelector("[data-host='a'] [data-client-settings='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-host='b'] [data-client-settings='about']")).not.toBeNull();
	});

	it("instantiates independent per-mount Zustand stores across two real <WorkspacePage> mounts", async () => {
		const emptySnap: NodesSnapshot = { status: "open", nodes: [] };
		const stubClient = {
			start: async () => {},
			stop: () => {},
			getSnapshot: () => emptySnap,
			subscribe: () => () => {},
			onEvent: () => () => {},
			onCloudConvStatus: () => () => {},
			capabilities: () => new Set<string>(),
			channel: () => undefined,
			files: () => undefined,
			clientRole: () => undefined,
			identitySpki: () => undefined,
			identitySpkiBytes: () => undefined,
			isSpawningAgent: () => false,
			dispose: () => {},
		} as unknown as NodesClient;
		const fetchImpl = (async (input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/health")) {
				return jsonResponse({
					ok: true,
					version: "0.7.0",
					basePath: "/",
					features: ["nodes", "cloud_conversations"],
					cloudCapabilities: ["messages", "sse"],
				});
			}
			if (url.includes("/api/v1/cloud/models")) return jsonResponse({ providers: [], models: [] });
			return jsonResponse({ items: [], bots: [], keys: [], nextCursor: null });
		}) as typeof fetch;

		renderWithApi(
			<NodesClientFactory.Provider value={() => stubClient}>
				<div data-workspace-host="first">
					<WorkspacePage />
				</div>
				<div data-workspace-host="second">
					<WorkspacePage />
				</div>
			</NodesClientFactory.Provider>,
			fetchImpl,
			"/workspace",
		);

		// Wait until health resolves and BOTH real <NodesWorkspace> instances replace <WorkspaceFallback>.
		await waitFor(() => {
			expect(document.querySelector("[data-workspace-host='first']")?.textContent).toContain("No nodes yet");
			expect(document.querySelector("[data-workspace-host='second']")?.textContent).toContain("No nodes yet");
		});
		const firstSettingsBtn = document.querySelector<HTMLButtonElement>("[data-workspace-host='first'] button[aria-label='Settings']")!;
		const secondSettingsBtn = document.querySelector<HTMLButtonElement>("[data-workspace-host='second'] button[aria-label='Settings']")!;

		fireEvent.click(firstSettingsBtn);
		await waitFor(() => expect(document.querySelector("[data-workspace-host='first'] [data-client-settings]")).not.toBeNull());
		expect(document.querySelector("[data-workspace-host='second'] [data-client-settings]")).toBeNull();
		expect(firstSettingsBtn.getAttribute("aria-pressed")).toBe("true");
		expect(secondSettingsBtn.getAttribute("aria-pressed")).toBe("false");

		// Switching domain in mount 1 does not affect mount 2's active domain.
		fireEvent.click(document.querySelector<HTMLButtonElement>("[data-workspace-host='first'] [data-rail-domain='conversations']")!);
		await waitFor(() =>
			expect(document.querySelector("[data-workspace-host='first'] [data-rail-domain='conversations']")?.getAttribute("aria-pressed")).toBe(
				"true",
			),
		);
		expect(document.querySelector("[data-workspace-host='second'] [data-rail-domain='agents']")?.getAttribute("aria-pressed")).toBe("true");
		expect(document.querySelector("[data-workspace-host='second'] [data-rail-domain='conversations']")?.getAttribute("aria-pressed")).toBe(
			"false",
		);
	});
});

describe("The confirmations of WorkspaceDialogsLayer", () => {
	const cases: readonly [name: string, method: "killTerminal" | "forgetPin", open: (store: WorkspaceShellStore) => void][] = [
		["Kill", "killTerminal", (store) => store.setKilling({ node: "n1", terminal: makeTerminal("t1") })],
		["Forget the Key", "forgetPin", (store) => store.setRepairing("n1")],
	];

	it.each(cases)("%s stays open while it runs, and closes with Escape or Cancel when nothing runs", async (name, method, open) => {
		const store = createStore();
		const ends: { resolve: () => void; reject: (error: Error) => void }[] = [];
		const action = vi.fn(() => new Promise<void>((resolve, reject) => ends.push({ resolve, reject })));
		const props = makeDialogsProps(store);
		const client = { ...props.client, [method]: action } as unknown as NodesClient;
		renderWithApi(
			<WorkspaceShellProvider store={store}>
				<WorkspaceDialogsLayer {...props} client={client} />
			</WorkspaceShellProvider>,
			createFakeServer({}).fetch,
			"/workspace",
		);
		const shown = () => screen.queryByRole("alertdialog");
		const button = (label: string) => screen.getByRole<HTMLButtonElement>("button", { name: label });
		const leave = [() => fireEvent.keyDown(shown()!, { key: "Escape" }), () => fireEvent.click(button("Cancel"))];
		for (const close of leave) {
			act(() => open(store));
			close();
			await waitFor(() => expect(shown()).toBeNull());
		}
		expect(action).not.toHaveBeenCalled();

		act(() => open(store));
		fireEvent.click(button(name));
		expect(action).toHaveBeenCalledTimes(1);
		const overlay = document.querySelector("[data-slot='alert-dialog-overlay']")!;
		for (const close of [...leave, () => (fireEvent.pointerDown(overlay), fireEvent.click(overlay))]) {
			close();
			expect(shown()).not.toBeNull();
		}
		// A failed action gives the way out back; one that succeeds closes the dialog itself.
		await act(async () => ends[0]!.reject(new Error("offline")));
		expect([shown() !== null, button("Cancel").disabled]).toEqual([true, false]);
		fireEvent.click(button(name));
		await act(async () => ends[1]!.resolve());
		await waitFor(() => expect(shown()).toBeNull());
	});
});

describe("WorkspaceDialogsLayer nested overlay stacks", () => {
	function renderDialogsLayer(store: WorkspaceShellStore) {
		const fetchImpl = createFakeServer({}).fetch;
		return renderWithApi(
			<WorkspaceShellProvider store={store}>
				<WorkspaceDialogsLayer {...makeDialogsProps(store)} />
			</WorkspaceShellProvider>,
			fetchImpl,
			"/workspace",
		);
	}

	it("preserves Settings → Nodes when Add node opens and closes on top", async () => {
		const store = createStore();
		renderDialogsLayer(store);

		act(() => store.openClientSettings("nodes"));
		expect(document.querySelector("[data-client-settings='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-add-node-modal]")).toBeNull();

		act(() => store.setAddNodeOpen(true));
		expect(document.querySelector("[data-client-settings='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-add-node-modal]")).not.toBeNull();

		// Close top layer via the AddNodeModal Cancel button; Settings → Nodes remains mounted underneath.
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-add-node-modal]")).toBeNull());
		expect(store.getState().addNodeOpen).toBe(false);
		expect(store.getState().clientSettingsSection).toBe("nodes");
		expect(document.querySelector("[data-client-settings='nodes']")).not.toBeNull();
	});

	it("preserves AgentSpawnDialog when Settings(models) opens and closes on top", () => {
		const store = createStore();
		renderDialogsLayer(store);

		act(() => store.setSpawningAgent({ node: "n1", place: DEFAULT_HOME }));
		expect(document.querySelector("[data-agent-spawn-dialog]")).not.toBeNull();

		act(() => store.openClientSettings("models", "n1"));
		expect(document.querySelector("[data-agent-spawn-dialog]")).not.toBeNull();
		expect(document.querySelector("[data-client-settings='models']")).not.toBeNull();
		expect(store.getState().settingsDirectNodeId).toBe("n1");

		// Close Settings; AgentSpawnDialog stays mounted with its target preserved.
		act(() => store.closeClientSettings());
		expect(document.querySelector("[data-client-settings]")).toBeNull();
		expect(document.querySelector("[data-agent-spawn-dialog]")).not.toBeNull();
		expect(store.getState().spawningAgent).toEqual({ node: "n1", place: DEFAULT_HOME });
	});

	it("unwinds a 3-level AgentSpawnDialog → Settings(nodes) → Add node stack with an active UndoToast", async () => {
		const store = createStore();
		renderDialogsLayer(store);

		act(() => {
			store.setSpawningAgent({ node: "n1", place: DEFAULT_HOME });
			store.openClientSettings("nodes");
			store.setAddNodeOpen(true);
			store.setNotice({ id: 42, message: "Removed worktree alpha" });
		});

		expect(document.querySelector("[data-agent-spawn-dialog]")).not.toBeNull();
		expect(document.querySelector("[data-client-settings='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-add-node-modal]")).not.toBeNull();
		expect(document.querySelector("[data-undo-notice]")).not.toBeNull();
		expect(document.querySelector("[data-undo-notice]")?.textContent).toContain("Removed worktree alpha");

		// Pop level 3: Add node → levels 1, 2, and toast stay mounted.
		act(() => store.setAddNodeOpen(false));
		expect(document.querySelector("[data-add-node-modal]")).toBeNull();
		expect(document.querySelector("[data-client-settings='nodes']")).not.toBeNull();
		expect(document.querySelector("[data-agent-spawn-dialog]")).not.toBeNull();
		expect(document.querySelector("[data-undo-notice]")).not.toBeNull();

		// Pop level 2: Settings → level 1 and toast stay mounted.
		act(() => store.closeClientSettings());
		expect(document.querySelector("[data-client-settings]")).toBeNull();
		expect(document.querySelector("[data-agent-spawn-dialog]")).not.toBeNull();
		expect(document.querySelector("[data-undo-notice]")).not.toBeNull();

		// Pop level 1: AgentSpawnDialog → toast stays mounted.
		act(() => store.setSpawningAgent(null));
		expect(document.querySelector("[data-agent-spawn-dialog]")).toBeNull();
		expect(document.querySelector("[data-undo-notice]")).not.toBeNull();

		// Dismiss toast.
		act(() => store.setNotice(null));
		await waitFor(() => expect(document.querySelector("[data-undo-notice]")).toBeNull());
	});

	it("opens Settings directly to the requested machine when openClientSettings('nodes', nodeId) is called", async () => {
		const store = createStore();
		const baseFetch = createFakeServer({}).fetch;
		const fetchImpl: typeof fetch = async (input, init) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			if (url.endsWith("/api/v1/nodes")) {
				return jsonResponse({ items: [{ id: "n1", name: "mac", online: true, readAccess: false, documentAccess: true }] });
			}
			return baseFetch(input, init);
		};
		renderWithApi(
			<WorkspaceShellProvider store={store}>
				<WorkspaceDialogsLayer {...makeDialogsProps(store)} />
			</WorkspaceShellProvider>,
			fetchImpl,
			"/workspace",
		);

		act(() => store.openClientSettings("nodes", "n1"));
		expect(document.querySelector("[data-client-settings='nodes']")).not.toBeNull();
		await waitFor(() => expect(document.querySelector("[data-node-id='n1']")).not.toBeNull());
	});
});
