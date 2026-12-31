import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodesSettingsSection } from "../src/components/settings/NodesSettingsSection";
import type { PikaDesktopBridge } from "../src/lib/desktop";
import type { NodeSummary } from "../src/lib/types";
import { CloneCheckoutDialog, repoNameFromUrl } from "../src/nodes/CloneCheckoutDialog";
import {
	buildQuickRoots,
	extractLocalNodeIdentity,
	isLocalDesktopNode,
	loadRecentFolders,
	makeNativeDirectoryPicker,
	makeNodeListFolders,
	RECENT_FOLDERS_STORAGE_KEY,
	saveRecentFolder,
} from "../src/nodes/chrome/folderPickerWiring";
import { AddCheckoutDialog } from "../src/nodes/chrome/RailDialogs";
import { NodesClient } from "../src/nodes/client";
import type { Body } from "../src/nodes/contract";
import type { NodeFiles } from "../src/nodes/files";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { NodesClientFactory, WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import type { WebSocketLike } from "../src/nodes/socket";
import { AgentSpawnDialog } from "../src/nodes/workspace/AgentSpawnDialog";
import { DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { nodeMenu, sidebarBackgroundMenu } from "../src/nodes/workspace/rail-menus";
import { folderCheckout, gitCheckout, rail } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";
import { DEFAULT_HOME as HOME, makeNodeView, reply, replyError, wireFakeNodeRpc } from "./support/workspace";
import { makeRailOps, RailHarness } from "./support/workspaceMount";

const noop = () => {};
const asyncNoop = async () => {};
const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)!;
const click = (sel: string, root?: ParentNode) => fireEvent.click(q(sel, root));
const typeIn = (el: Element, value: string) => fireEvent.change(el, { target: { value } });
const waitForEl = <T extends Element = HTMLElement>(sel: string, label = sel) =>
	waitFor(() => {
		const el = document.querySelector<T>(sel);
		if (!el) throw new Error(`${label} missing`);
		return el;
	});
const openDraftBrowsePicker = async () => {
	click("[data-draft-worktree-picker]");
	fireEvent.click(await waitForEl("[data-draft-browse-folder-option]"));
	return waitForEl("[data-dialog='folder-picker']", "picker");
};

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = noop;
});
beforeEach(() => {
	localStorage.clear();
	delete window.electronAPI;
});
afterEach(() => {
	localStorage.clear();
	delete window.electronAPI;
	vi.restoreAllMocks();
});

const renderClone = (props: Partial<ComponentProps<typeof CloneCheckoutDialog>> = {}) =>
	render(<CloneCheckoutDialog nodeName="mac" home={HOME} onClone={asyncNoop} onCreate={asyncNoop} onCancel={noop} {...props} />);
const renderDraft = (props: Partial<ComponentProps<typeof DraftThreadView>> = {}) =>
	render(<DraftThreadView nodeId="node-mac" nodeName="macbook" home={HOME} checkouts={[]} onSubmitDraft={asyncNoop} {...props} />);
const renderSpawn = (props: Partial<ComponentProps<typeof AgentSpawnDialog>> = {}) =>
	render(<AgentSpawnDialog nodeName="mac" defaultCwd={`${HOME}/repo`} home={HOME} onSpawn={asyncNoop} onCancel={noop} {...props} />);

describe("folderPickerWiring helpers", () => {
	it("verifies local Desktop node cryptographically by fingerprint or publicKey and never by hostname", async () => {
		const pickDirectory = vi.fn(async () => ({ canceled: false, path: "/home/me/code" }));
		const bridge = { platform: "darwin", pickDirectory } as unknown as PikaDesktopBridge;
		const localIdentity = extractLocalNodeIdentity({ nodeFingerprint: "AA".repeat(32), nodePublicKey: "pk-local-1" });
		expect(localIdentity).toEqual({ fingerprint: "aa".repeat(32), publicKey: "pk-local-1" });

		const localReady = makeNodeView("n1", [], { host: "mac.local", fingerprint: "aa".repeat(32) });
		const localPinned = makeNodeView("n1", [], { ready: false, fingerprint: "AA".repeat(32) });
		const remoteSameHost = makeNodeView("remote", [], {
			name: "mac",
			host: "mac.local",
			fingerprint: "bb".repeat(32),
			publicKey: "pk-local-1",
		});
		expect(isLocalDesktopNode(localReady, localIdentity, bridge)).toBe(true);
		expect(isLocalDesktopNode(localPinned, localIdentity, bridge)).toBe(true);
		expect(isLocalDesktopNode(remoteSameHost, localIdentity, bridge)).toBe(false);

		const pkOnlyIdentity = extractLocalNodeIdentity({ nodePublicKey: "pk-local-1" });
		expect(
			isLocalDesktopNode(makeNodeView("n1", [], { ready: false, fingerprint: "", publicKey: "pk-local-1" }), pkOnlyIdentity, bridge),
		).toBe(true);
		expect(
			isLocalDesktopNode(makeNodeView("n1", [], { ready: false, fingerprint: "", publicKey: "pk-other" }), pkOnlyIdentity, bridge),
		).toBe(false);

		expect(isLocalDesktopNode(localReady, localIdentity, undefined)).toBe(false);
		expect(isLocalDesktopNode(localReady, localIdentity, { platform: "darwin" } as unknown as PikaDesktopBridge)).toBe(false);
		expect(isLocalDesktopNode(localReady, undefined, bridge)).toBe(false);

		expect(makeNativeDirectoryPicker(remoteSameHost, localIdentity, bridge)).toBeUndefined();
		const picker = makeNativeDirectoryPicker(localReady, localIdentity, bridge, { title: "Pick", buttonLabel: "Select" });
		expect(picker).toBeDefined();
		expect(await picker?.(HOME)).toBe("/home/me/code");
		expect(pickDirectory).toHaveBeenCalledWith({ defaultPath: HOME, title: "Pick", buttonLabel: "Select" });
	});

	it("returns referentially stable listFolders for a NodeFiles instance and undefined for mocks without readDir", async () => {
		const readDir = vi.fn(async () => ({
			entries: [
				{ name: "src", kind: "dir" as const, size: 0, mtimeMs: 1 },
				{ name: "README.md", kind: "file" as const, size: 10, mtimeMs: 1 },
			],
			truncated: false,
		}));
		const files = { readDir } as unknown as NodeFiles;
		const fn1 = makeNodeListFolders(files);
		expect(fn1).toBe(makeNodeListFolders(files));
		expect(await fn1?.(HOME)).toEqual(["src"]);
		expect(makeNodeListFolders(undefined)).toBeUndefined();
		expect(makeNodeListFolders({ request: vi.fn() } as unknown as NodeFiles)).toBeUndefined();
	});

	it("builds deduped quickRoots with ~ Home first and persists per-node recent folders capped at 5", () => {
		expect(
			buildQuickRoots(
				[
					gitCheckout("a", `${HOME}/code/pika`),
					folderCheckout("b", `${HOME}/`),
					gitCheckout("c", `${HOME}/code/pika/`),
					folderCheckout("d", "/srv/notes"),
				],
				HOME,
			),
		).toEqual([
			{ label: "~", path: HOME, kind: "home" },
			{ label: "pika", path: `${HOME}/code/pika`, kind: "git" },
			{ label: "notes", path: "/srv/notes", kind: "folder" },
		]);

		for (let i = 1; i <= 6; i++) saveRecentFolder("node-1", `${HOME}/dir-${i}`);
		saveRecentFolder("node-1", `${HOME}/dir-3/`);
		expect(loadRecentFolders("node-1")).toEqual(["/home/me/dir-3", "/home/me/dir-6", "/home/me/dir-5", "/home/me/dir-4", "/home/me/dir-2"]);
		expect(loadRecentFolders("node-2")).toEqual([]);
		saveRecentFolder("node-1", "relative/path");
		expect(loadRecentFolders("node-1")).toHaveLength(5);
		localStorage.setItem(RECENT_FOLDERS_STORAGE_KEY, "{not-json");
		expect(loadRecentFolders("node-1")).toEqual([]);
	});
});

describe("AddCheckoutDialog & CloneCheckoutDialog polish", () => {
	it("AddCheckoutDialog supports Browse (native & remote) and optional Clone/Create switch", async () => {
		const onSwitchToClone = vi.fn();
		const onAdd = vi.fn(asyncNoop);
		render(
			<AddCheckoutDialog
				nodeName="mac"
				home={HOME}
				listFolders={async () => ["code"]}
				onPickNative={vi.fn(async () => `${HOME}/code/atlas`)}
				onSwitchToClone={onSwitchToClone}
				onAdd={onAdd}
				onCancel={noop}
			/>,
		);

		click("[data-folder-browse]");
		await waitFor(() => expect(q<HTMLInputElement>("[data-add-checkout-path]").value).toBe("~/code/atlas"));
		click("[data-add-checkout-submit]");
		await waitFor(() => expect(onAdd).toHaveBeenCalledWith(`${HOME}/code/atlas`));
		click("[data-add-checkout-switch-clone]");
		expect(onSwitchToClone).toHaveBeenCalledTimes(1);
	});

	it("repoNameFromUrl extracts safe repo names across URL formats and rejects unsafe inputs", () => {
		for (const [url, expected] of [
			["https://github.com/org/pika.git", "pika"],
			["https://github.com/org/pika/", "pika"],
			["ssh://git@github.com/org/atlas.git", "atlas"],
			["git@github.com:org/zephyr.git", "zephyr"],
			["file:///etc/passwd", undefined],
			["--upload-pack=evil", undefined],
			["https://github.com/org/..", undefined],
			["https://github.com/org/.git", undefined],
		] as const)
			expect(repoNameFromUrl(url)).toBe(expected);
	});

	it("CloneCheckoutDialog defaults to ~/code, auto-derives repo folder from URL, preserves manual edits, and appends repo on Browse", async () => {
		const onClone = vi.fn(asyncNoop);
		renderClone({ onPickNative: vi.fn(async () => `${HOME}/work`), onClone });
		expect(screen.getByRole("dialog", { name: "Clone a repository on mac" })).toBeTruthy();
		expect(screen.queryByText(/admin role required/i)).toBeNull();

		const urlInput = screen.getByLabelText("Repository URL") as HTMLInputElement;
		const pathInput = screen.getByLabelText("Target path") as HTMLInputElement;
		expect(pathInput.value).toBe("~/code");

		typeIn(urlInput, "https://github.com/org/pika.git");
		expect(pathInput.value).toBe("~/code/pika");
		typeIn(urlInput, "git@github.com:org/atlas.git");
		expect(pathInput.value).toBe("~/code/atlas");

		click("[data-folder-browse]");
		await waitFor(() => expect(pathInput.value).toBe("~/work/atlas"));
		typeIn(pathInput, "/home/me/custom-dir");
		typeIn(urlInput, "https://github.com/org/another.git");
		expect(pathInput.value).toBe("/home/me/custom-dir");

		click("[data-clone-submit]");
		await waitFor(() =>
			expect(onClone).toHaveBeenCalledWith({ url: "https://github.com/org/another.git", targetPath: "/home/me/custom-dir" }),
		);
	});

	it("CloneCheckoutDialog Create Folder mode uses shadcn Checkbox and submits initGit", async () => {
		const onCreate = vi.fn(asyncNoop);
		renderClone({ onCreate });
		fireEvent.click(screen.getByRole("button", { name: "Create Folder" }));
		expect(screen.getByRole("dialog", { name: "Create a folder on mac" })).toBeTruthy();
		const checkbox = q("[data-create-init-git]");
		expect(checkbox.getAttribute("role")).toBe("checkbox");
		expect(checkbox.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(checkbox);
		expect(checkbox.getAttribute("aria-checked")).toBe("false");

		typeIn(screen.getByLabelText("Target path"), "~/code/scratch");
		click("[data-clone-submit]");
		await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ targetPath: `${HOME}/code/scratch`, initGit: false }));
	});
});

function socketToMany(entries: ReadonlyArray<{ node: FakeNode; name: string }>): () => WebSocketLike {
	return () => {
		const byId = new Map(entries.map((e) => [e.node.id, e.node]));
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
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
				if (f.type === "open" && f.node) {
					const target = byId.get(f.node);
					if (!target) return;
					const ch = `ch${++channels}`;
					const route = target.route(ch);
					route.onFrame = (body) => emit({ type: "frame", channel: ch, body });
					route.onClose = (code) => emit({ type: "close", channel: ch, code });
					routes.set(ch, route);
					emit({ type: "opened", ref: f.ref, channel: ch, node: target.id });
				} else if (f.type === "frame") routes.get(f.channel!)?.send(f.body!);
				else if (f.type === "close") routes.get(f.channel!)?.close(f.code!);
				else if (f.type === "ping") emit({ type: "pong" });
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
			emit({ type: "nodes", items: entries.map((e) => ({ id: e.node.id, name: e.name, online: true })) });
		});
		return socket;
	};
}

describe("NodesSettingsSection cloneNodeHome bug fix and folder-picker wiring", () => {
	it("passes cloneNode's own home and fs.readDir to CloneCheckoutDialog even when another node is managed (or none)", async () => {
		const [fakeA, fakeB] = await Promise.all([FakeNode.create("node-a"), FakeNode.create("node-b")]);
		const readDirCalls: Array<{ node: string; path: string }> = [];
		const clonedParams: unknown[] = [];
		const store = new MemoryKeyStore();
		const clientId = await clientIdentity(store);

		for (const [id, fake, home, name, pk] of [
			["node-a", fakeA, "/Users/alice", "Alice Mac", "ka"],
			["node-b", fakeB, "/srv/beta", "Beta Linux", "kb"],
		] as const) {
			fake.allowed.add(clientId.fingerprint);
			await store.pin({ node: fake.id, fingerprint: fake.identity.fingerprint, publicKey: pk, name, pinnedAt: 1 });
			wireFakeNodeRpc(fake, {
				home,
				clientRole: "admin",
				onMessage(msg, node) {
					if ("id" in msg && msg.type === "fs.readDir") {
						readDirCalls.push({ node: id, path: msg.path });
						if (id === "node-b" && msg.path === "/srv/beta/code") replyError(node, msg.id, "not_found", "ENOENT: /srv/beta/code");
						else
							reply(node, msg.id, {
								entries:
									id === "node-b" && msg.path === "/srv/beta" ? [{ name: "projects", kind: "dir" as const, size: 0, mtimeMs: 1 }] : [],
								truncated: false,
							});
						return true;
					}
					if ("id" in msg && msg.type === "checkout.clone") {
						clonedParams.push({ node: id, url: msg.url, targetPath: msg.targetPath });
						reply(node, msg.id, { checkout: gitCheckout("c1", msg.targetPath) });
						return true;
					}
				},
			});
		}

		let client: NodesClient | undefined;
		const factory = (options: ConstructorParameters<typeof NodesClient>[0]) =>
			(client = new NodesClient({
				...options,
				store,
				label: "admin",
				socket: {
					create: socketToMany([
						{ node: fakeA, name: "Alice Mac" },
						{ node: fakeB, name: "Beta Linux" },
					]),
				},
			}));
		const nodes: NodeSummary[] = [
			{ id: "node-a", name: "Alice Mac", online: true, readAccess: false, host: "alice.local", lastSeenAt: "2026-12-01T10:00:00Z" },
			{ id: "node-b", name: "Beta Linux", online: true, readAccess: false, host: "beta.local", lastSeenAt: "2026-12-01T10:00:00Z" },
		];
		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<WorkspaceRuntimeProvider>
					<NodesSettingsSection />
				</WorkspaceRuntimeProvider>
			</NodesClientFactory.Provider>,
			createFakeServer({ password: "pw", authenticated: true, nodes }).fetch,
			"/settings/nodes",
		);
		await waitFor(() => {
			expect(client?.channel("node-a")).toBeDefined();
			expect(client?.channel("node-b")).toBeDefined();
		});
		fireEvent.click(await waitForEl("[data-open-node='node-b']"));
		await waitForEl("[data-clone-node='node-b']");

		click("[data-clone-node='node-b']");
		const dialog = await waitForEl("[data-clone-checkout-dialog]", "clone dialog");
		const targetInput = within(dialog).getByLabelText("Target path") as HTMLInputElement;
		expect(targetInput.value).toBe("~/code");

		click("[data-folder-browse]", dialog);
		const picker = await waitForEl("[data-dialog='folder-picker']", "picker");
		await waitFor(() => expect(picker.textContent).toContain("projects"));
		expect(readDirCalls.some((c) => c.node === "node-b" && c.path === "/srv/beta")).toBe(true);
		fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-dialog='folder-picker']")).toBeNull());

		typeIn(within(dialog).getByLabelText("Repository URL"), "https://github.com/org/demo.git");
		expect(targetInput.value).toBe("~/code/demo");
		click("[data-clone-submit]", dialog);
		await waitFor(() =>
			expect(clonedParams).toEqual([{ node: "node-b", url: "https://github.com/org/demo.git", targetPath: "/srv/beta/code/demo" }]),
		);

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});
});

describe("DraftThreadView & AgentSpawnDialog polish", () => {
	it("supports Browse folder in target menu, smart-matches existing checkouts, persists per-node recent folders, and keeps More options accessible", async () => {
		const repo = gitCheckout("a", `${HOME}/pika`);
		const onOpenSpawnDialog = vi.fn();
		const listFolders = vi.fn(async (dir: string) => (dir === HOME ? ["scratch", "pika"] : dir === `${HOME}/scratch` ? ["demo"] : []));
		const { unmount } = renderDraft({ checkouts: [repo], listFolders, onOpenSpawnDialog });

		const moreBtn = q<HTMLButtonElement>("[data-draft-open-spawn-dialog]");
		expect(moreBtn).not.toBeNull();
		fireEvent.click(moreBtn);
		expect(onOpenSpawnDialog).toHaveBeenCalledTimes(1);

		const picker = await openDraftBrowsePicker();
		click("[data-folder-picker-up]", picker);
		fireEvent.doubleClick(await within(picker).findByRole("option", { name: "scratch" }));
		fireEvent.click(await within(picker).findByRole("option", { name: "demo" }));
		click("[data-folder-picker-confirm]", picker);

		await waitFor(() => expect(document.querySelector("[data-dialog='folder-picker']")).toBeNull());
		// No permanently visible Directory form bar at rest; trigger reflects the picked folder.
		expect(document.querySelector("[data-draft-custom-path-input]")).toBeNull();
		expect(q("[data-draft-worktree-picker]").textContent).toContain("~/scratch/demo");
		expect(loadRecentFolders("node-mac")).toEqual([`${HOME}/scratch/demo`]);

		click("[data-draft-worktree-picker]");
		await waitFor(() => expect(document.querySelector(`[data-draft-recent-folder-option="${HOME}/scratch/demo"]`)).not.toBeNull());
		expect(document.querySelector("[data-draft-custom-path-input]")).toBeNull();
		click("[data-draft-custom-path-toggle]");
		expect(q<HTMLInputElement>("[data-draft-custom-path-input]").value).toBe("~/scratch/demo");
		fireEvent.keyDown(q("[data-draft-worktree-menu]"), { key: "Escape" });

		// Smart-match: picking an existing checkout path via Browse switches back to that checkout target.
		unmount();
		renderDraft({ checkouts: [repo], onPickNative: vi.fn(async () => `${HOME}/pika`) });
		click("[data-draft-worktree-picker]");
		await waitForEl("[data-draft-target-popover]");
		click("[data-draft-custom-path-toggle]");
		const pathInput = await waitForEl<HTMLInputElement>("[data-draft-custom-path-input]");
		typeIn(pathInput, "~/scratch/other");
		fireEvent.keyDown(pathInput, { key: "Enter" });
		await waitFor(() => expect(q("[data-draft-worktree-picker]").textContent).toContain("~/scratch/other"));
		click("[data-draft-worktree-picker]");
		await waitForEl("[data-draft-target-popover]");
		expect(document.querySelector("[data-draft-custom-path-input]")).toBeNull();
		expect(document.querySelector("[data-draft-worktree-toggle]")).toBeNull();
		click("[data-folder-browse]");
		await waitFor(() => expect(q("[data-draft-worktree-picker]").textContent).toContain("pika"));
		click("[data-draft-worktree-picker]");
		await waitFor(() => expect(document.querySelector("[data-draft-worktree-toggle]")).not.toBeNull());
	});

	it("AgentSpawnDialog initializes cwd with ~ shorthand, supports Browse fill, and clears errors when editing cwd or name", async () => {
		const onSpawn = vi.fn(asyncNoop);
		renderSpawn({ onPickNative: vi.fn(async () => `${HOME}/code/service`), onSpawn });

		const cwdInput = q<HTMLInputElement>("[data-spawn-cwd]");
		expect(cwdInput.value).toBe("~/repo");

		typeIn(cwdInput, "relative");
		click("[data-spawn-submit]");
		expect(await waitFor(() => document.querySelector("[data-spawn-error]")?.textContent)).toContain("absolute path");
		typeIn(cwdInput, "~/repo");
		expect(document.querySelector("[data-spawn-error]")).toBeNull();

		typeIn(cwdInput, "relative");
		click("[data-spawn-submit]");
		expect(await waitFor(() => document.querySelector("[data-spawn-error]"))).not.toBeNull();
		typeIn(q("[data-spawn-name]"), "Build Fix");
		expect(document.querySelector("[data-spawn-error]")).toBeNull();

		click("[data-folder-browse]");
		await waitFor(() => expect(cwdInput.value).toBe("~/code/service"));
		click("[data-spawn-submit]");
		await waitFor(() =>
			expect(onSpawn).toHaveBeenCalledWith({ profile: { kind: "coding", cwd: `${HOME}/code/service` }, name: "Build Fix" }),
		);
	});

	it("AgentSpawnDialog does not auto-open floating folder suggestions on initial autoFocus until edited or ArrowDown", async () => {
		const listFolders = vi.fn(async (dir: string) => (dir === HOME ? ["repo", "scratch"] : dir === `${HOME}/repo` ? ["src"] : []));
		renderSpawn({ listFolders });
		const cwdInput = q<HTMLInputElement>("[data-spawn-cwd]");
		await waitFor(() => expect(document.activeElement).toBe(cwdInput));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(listFolders).not.toHaveBeenCalled();
		expect(document.querySelector("[data-folder-suggestions]")).toBeNull();

		typeIn(cwdInput, "~/r");
		await waitFor(() => expect(listFolders).toHaveBeenCalledWith(HOME));
		await waitFor(() => expect(document.querySelector("[data-folder='repo']")).not.toBeNull());
	});

	it("DraftThreadView keeps custom directory hidden at rest and initializes popover input with ~ shorthand matching the target trigger", async () => {
		const onSubmitDraft = vi.fn(asyncNoop);
		renderDraft({ nodeId: "node-empty", onSubmitDraft });
		expect(document.querySelector("[data-draft-node='macbook']")?.textContent).toContain("macbook");
		expect(q("[data-draft-worktree-picker]").textContent).toContain("~");
		expect(document.querySelector("[data-draft-custom-path-input]")).toBeNull();
		click("[data-draft-worktree-picker]");
		await waitForEl("[data-draft-target-popover]");
		expect(document.querySelector("[data-draft-custom-path-input]")).toBeNull();
		click("[data-draft-custom-path-toggle]");
		expect((await waitForEl<HTMLInputElement>("[data-draft-custom-path-input]")).value).toBe("~");
		fireEvent.keyDown(q("[data-draft-target-popover]"), { key: "Escape" });
		await waitFor(() => expect(document.querySelector("[data-draft-target-popover]")).toBeNull());
		typeIn(q<HTMLTextAreaElement>("[data-composer-textarea]"), "Hello home");
		click("[data-composer-send]");
		await waitFor(() => expect(onSubmitDraft).toHaveBeenCalledWith(expect.objectContaining({ cwd: HOME, message: "Hello home" })));
	});

	it("rail menus use unified Clone or Create Repository labels while keeping menu IDs", () => {
		const labelOf = (items: readonly unknown[], id: string) => {
			const entry = items.find((e) => typeof e === "object" && e !== null && "id" in e && e.id === id);
			return entry && typeof entry === "object" && "label" in entry ? entry.label : undefined;
		};
		expect(
			labelOf(
				nodeMenu(
					{ nodeName: "mac", connected: true, pinned: true, foldable: true, folded: false },
					{ newTerminal: noop, addCheckout: noop, cloneCheckout: noop, copyFingerprint: noop, repair: noop, fold: noop },
				),
				"clone-checkout",
			),
		).toBe("Clone or Create Repository…");
		expect(
			labelOf(
				sidebarBackgroundMenu(
					{
						groupBy: "project",
						groupByOptions: [{ id: "project", label: "Project" }],
						canNewThread: true,
						checkoutNodes: [{ id: "n1", name: "mac" }],
						hasFoldedGroups: false,
						canCollapseAll: false,
					},
					{ addCheckout: noop, cloneCheckout: noop, setGroupBy: noop },
				),
				"clone-checkout",
			),
		).toBe("Clone or Create Repository…");
	});

	it("AgentRail empty state exposes Clone or create… beside Add Repository… and unifies Create menu repo labels", () => {
		const cloneCheckout = vi.fn();
		const ops = { ...makeRailOps({}, ["terminal", "files", "agent"]), can: () => true, cloneCheckout };
		const { container } = render(
			<RailHarness
				nodes={[makeNodeView("mac", [], { home: HOME })]}
				railNodeOf={() => rail("mac", [])}
				currentNode="mac"
				currentPlace="other"
				ops={ops}
				wrapper="aside"
			/>,
		);
		click("[data-empty-clone-checkout]", container);
		expect(cloneCheckout).toHaveBeenCalledWith("mac");
		click("[data-rail-add]", container);
		const menu = q("[data-add-menu]");
		expect(within(menu).getByRole("menuitem", { name: "Add Existing Repository…" })).toBeTruthy();
		expect(within(menu).getByRole("menuitem", { name: "Clone or Create Repository…" })).toBeTruthy();
	});

	it("DraftThreadView falls back cleanly to FolderPickerDialog when native Browse folder fails in target menu", async () => {
		renderDraft({
			nodeId: "node-local",
			onPickNative: vi.fn(async () => {
				throw new Error("OS dialog unavailable");
			}),
			listFolders: vi.fn(async (dir: string) => (dir === HOME ? ["fallback-dir"] : [])),
		});
		const picker = await openDraftBrowsePicker();
		expect(picker.textContent).toContain("OS dialog unavailable");
		expect(await within(picker).findByRole("option", { name: "fallback-dir" })).toBeTruthy();
	});
});
