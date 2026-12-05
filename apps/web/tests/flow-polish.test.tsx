import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PikaDesktopBridge } from "../src/lib/desktop";
import type { NodeSummary } from "../src/lib/types";
import { CloneCheckoutDialog, repoNameFromUrl } from "../src/nodes/CloneCheckoutDialog";
import { AddCheckoutDialog } from "../src/nodes/chrome/RailDialogs";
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
import { NodesClient, type NodeView } from "../src/nodes/client";
import type { Body, ClientMessage, NodeMessage } from "../src/nodes/contract";
import type { NodeFiles } from "../src/nodes/files";
import { clientIdentity, MemoryKeyStore } from "../src/nodes/identity";
import { NodesClientFactory, WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import type { WebSocketLike } from "../src/nodes/socket";
import { AgentSpawnDialog } from "../src/nodes/workspace/AgentSpawnDialog";
import { AgentRail, useInbox, type RailOps } from "../src/nodes/workspace/AgentRail";
import { DraftThreadView } from "../src/nodes/workspace/DraftThreadView";
import { nodeMenu, sidebarBackgroundMenu } from "../src/nodes/workspace/rail-menus";
import { NodesPage } from "../src/pages/Devices";
import { folderCheckout, gitCheckout, rail } from "./support/checkouts";
import { FakeNode, nodeCrypto, settle } from "./support/fakeNode";
import { renderWithApi } from "./support/render";
import { createFakeServer } from "./support/server";

const HOME = "/home/me";

beforeAll(() => {
	vi.stubGlobal("crypto", nodeCrypto);
	Element.prototype.scrollIntoView = () => {};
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

function makeNodeView(overrides: {
	id?: string;
	name?: string;
	host?: string;
	publicKey?: string;
	readyFp?: string;
	pinFp?: string;
}): Pick<NodeView, "info" | "link" | "pin"> {
	return {
		info: {
			id: overrides.id ?? "n1",
			name: overrides.name ?? "mac",
			host: overrides.host ?? "mac.local",
			online: true,
			...(overrides.publicKey ? { publicKey: overrides.publicKey } : {}),
		},
		link: overrides.readyFp
			? {
					kind: "ready",
					nodeFingerprint: overrides.readyFp,
					welcome: { home: HOME, capabilities: [], version: "0.4.0" } as never,
				}
			: { kind: "idle" },
		...(overrides.pinFp
			? { pin: { node: overrides.id ?? "n1", fingerprint: overrides.pinFp, publicKey: "pk", name: "mac", pinnedAt: 1 } }
			: {}),
	};
}

describe("folderPickerWiring helpers", () => {
	it("verifies local Desktop node cryptographically by fingerprint or publicKey and never by hostname", async () => {
		const pickDirectory = vi.fn(async () => ({ canceled: false, path: "/home/me/code" }));
		const bridge = { platform: "darwin", pickDirectory } as unknown as PikaDesktopBridge;
		const localIdentity = extractLocalNodeIdentity({
			nodeFingerprint: "AA".repeat(32),
			nodePublicKey: "pk-local-1",
		});

		expect(localIdentity).toEqual({ fingerprint: "aa".repeat(32), publicKey: "pk-local-1" });

		// Ready channel with matching fingerprint (case-insensitive) -> true.
		const localReady = makeNodeView({ readyFp: "aa".repeat(32), host: "mac.local" });
		expect(isLocalDesktopNode(localReady, localIdentity, bridge)).toBe(true);

		// Disconnected/pinned node with matching pin fingerprint -> true.
		const localPinned = makeNodeView({ pinFp: "AA".repeat(32) });
		expect(isLocalDesktopNode(localPinned, localIdentity, bridge)).toBe(true);

		// Remote node with DIFFERENT fingerprint even if same hostname & name -> MUST be false!
		const remoteSameHost = makeNodeView({ id: "remote", name: "mac", host: "mac.local", readyFp: "bb".repeat(32), publicKey: "pk-local-1" });
		expect(isLocalDesktopNode(remoteSameHost, localIdentity, bridge)).toBe(false);

		// Fallback to publicKey ONLY when fingerprint is unavailable on either side.
		const pkOnlyIdentity = extractLocalNodeIdentity({ nodePublicKey: "pk-local-1" });
		expect(isLocalDesktopNode(makeNodeView({ publicKey: "pk-local-1" }), pkOnlyIdentity, bridge)).toBe(true);
		expect(isLocalDesktopNode(makeNodeView({ publicKey: "pk-other" }), pkOnlyIdentity, bridge)).toBe(false);

		// Browser (no bridge) or Desktop without pickDirectory -> false.
		expect(isLocalDesktopNode(localReady, localIdentity, undefined)).toBe(false);
		expect(isLocalDesktopNode(localReady, localIdentity, { platform: "darwin" } as unknown as PikaDesktopBridge)).toBe(false);
		expect(isLocalDesktopNode(localReady, undefined, bridge)).toBe(false);

		// Native picker callback returned ONLY for local Desktop node.
		expect(makeNativeDirectoryPicker(remoteSameHost, localIdentity, bridge)).toBeUndefined();
		const picker = makeNativeDirectoryPicker(localReady, localIdentity, bridge, { title: "Pick", buttonLabel: "Select" });
		expect(picker).toBeDefined();
		expect(await picker?.("/home/me")).toBe("/home/me/code");
		expect(pickDirectory).toHaveBeenCalledWith({ defaultPath: "/home/me", title: "Pick", buttonLabel: "Select" });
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
		const fn2 = makeNodeListFolders(files);
		expect(fn1).toBe(fn2);
		expect(await fn1?.("/home/me")).toEqual(["src"]);
		expect(makeNodeListFolders(undefined)).toBeUndefined();
		expect(makeNodeListFolders({ request: vi.fn() } as unknown as NodeFiles)).toBeUndefined();
	});

	it("builds deduped quickRoots with ~ Home first and persists per-node recent folders capped at 5", () => {
		const roots = buildQuickRoots(
			[
				gitCheckout("a", `${HOME}/code/pika`),
				folderCheckout("b", `${HOME}/`),
				gitCheckout("c", `${HOME}/code/pika/`),
				folderCheckout("d", "/srv/notes"),
			],
			HOME,
		);
		expect(roots).toEqual([
			{ label: "~", path: HOME, kind: "home" },
			{ label: "pika", path: `${HOME}/code/pika`, kind: "git" },
			{ label: "notes", path: "/srv/notes", kind: "folder" },
		]);

		for (let i = 1; i <= 6; i++) {
			saveRecentFolder("node-1", `/home/me/dir-${i}`);
		}
		// Duplicate moves to front without growing beyond 5.
		saveRecentFolder("node-1", "/home/me/dir-3/");
		expect(loadRecentFolders("node-1")).toEqual([
			"/home/me/dir-3",
			"/home/me/dir-6",
			"/home/me/dir-5",
			"/home/me/dir-4",
			"/home/me/dir-2",
		]);
		expect(loadRecentFolders("node-2")).toEqual([]);
		// Relative paths are ignored.
		saveRecentFolder("node-1", "relative/path");
		expect(loadRecentFolders("node-1")).toHaveLength(5);
		// Corrupt storage recovers cleanly.
		localStorage.setItem(RECENT_FOLDERS_STORAGE_KEY, "{not-json");
		expect(loadRecentFolders("node-1")).toEqual([]);
	});
});

describe("AddCheckoutDialog & CloneCheckoutDialog polish", () => {
	it("AddCheckoutDialog supports Browse (native & remote) and optional Clone/Create switch", async () => {
		const onSwitchToClone = vi.fn();
		const onAdd = vi.fn(async () => {});
		const onPickNative = vi.fn(async () => `${HOME}/code/atlas`);
		render(
			<AddCheckoutDialog
				nodeName="mac"
				home={HOME}
				listFolders={async () => ["code"]}
				onPickNative={onPickNative}
				onSwitchToClone={onSwitchToClone}
				onAdd={onAdd}
				onCancel={() => {}}
			/>,
		);

		fireEvent.click(document.querySelector("[data-folder-browse]")!);
		await waitFor(() => expect(document.querySelector<HTMLInputElement>("[data-add-checkout-path]")!.value).toBe("~/code/atlas"));
		fireEvent.click(document.querySelector("[data-add-checkout-submit]")!);
		await waitFor(() => expect(onAdd).toHaveBeenCalledWith(`${HOME}/code/atlas`));

		fireEvent.click(document.querySelector("[data-add-checkout-switch-clone]")!);
		expect(onSwitchToClone).toHaveBeenCalledTimes(1);
	});

	it("repoNameFromUrl extracts safe repo names across URL formats and rejects unsafe inputs", () => {
		expect(repoNameFromUrl("https://github.com/org/pika.git")).toBe("pika");
		expect(repoNameFromUrl("https://github.com/org/pika/")).toBe("pika");
		expect(repoNameFromUrl("ssh://git@github.com/org/atlas.git")).toBe("atlas");
		expect(repoNameFromUrl("git@github.com:org/zephyr.git")).toBe("zephyr");
		expect(repoNameFromUrl("file:///etc/passwd")).toBeUndefined();
		expect(repoNameFromUrl("--upload-pack=evil")).toBeUndefined();
		expect(repoNameFromUrl("https://github.com/org/..")).toBeUndefined();
		expect(repoNameFromUrl("https://github.com/org/.git")).toBeUndefined();
	});

	it("CloneCheckoutDialog defaults to ~/code, auto-derives repo folder from URL, preserves manual edits, and appends repo on Browse", async () => {
		const onClone = vi.fn(async () => {});
		const onCreate = vi.fn(async () => {});
		const onPickNative = vi.fn(async () => `${HOME}/work`);
		render(
			<CloneCheckoutDialog
				nodeName="mac"
				home={HOME}
				onPickNative={onPickNative}
				onClone={onClone}
				onCreate={onCreate}
				onCancel={() => {}}
			/>,
		);

		expect(screen.getByRole("dialog", { name: "Clone a repository on mac" })).toBeTruthy();
		expect(screen.queryByText(/admin role required/i)).toBeNull();

		const urlInput = screen.getByLabelText("Repository URL") as HTMLInputElement;
		const pathInput = screen.getByLabelText("Target path") as HTMLInputElement;
		expect(pathInput.value).toBe("~/code");

		// Pasting URL auto-derives ~/code/pika.
		fireEvent.change(urlInput, { target: { value: "https://github.com/org/pika.git" } });
		expect(pathInput.value).toBe("~/code/pika");

		// Changing URL updates derived name cleanly.
		fireEvent.change(urlInput, { target: { value: "git@github.com:org/atlas.git" } });
		expect(pathInput.value).toBe("~/code/atlas");

		// Clicking Browse… picks parent ~/work and appends /atlas.
		fireEvent.click(document.querySelector("[data-folder-browse]")!);
		await waitFor(() => expect(pathInput.value).toBe("~/work/atlas"));

		// Manually editing Target path locks it so subsequent URL edits NEVER overwrite it (desktop.spec.ts contract).
		fireEvent.change(pathInput, { target: { value: "/home/me/custom-dir" } });
		fireEvent.change(urlInput, { target: { value: "https://github.com/org/another.git" } });
		expect(pathInput.value).toBe("/home/me/custom-dir");

		fireEvent.click(document.querySelector("[data-clone-submit]")!);
		await waitFor(() =>
			expect(onClone).toHaveBeenCalledWith({
				url: "https://github.com/org/another.git",
				targetPath: "/home/me/custom-dir",
			}),
		);
	});

	it("CloneCheckoutDialog Create Folder mode uses shadcn Checkbox and submits initGit", async () => {
		const onCreate = vi.fn(async () => {});
		render(
			<CloneCheckoutDialog
				nodeName="mac"
				home={HOME}
				onClone={async () => {}}
				onCreate={onCreate}
				onCancel={() => {}}
			/>,
		);

		fireEvent.click(screen.getByRole("button", { name: "Create Folder" }));
		expect(screen.getByRole("dialog", { name: "Create a folder on mac" })).toBeTruthy();
		const checkbox = document.querySelector("[data-create-init-git]")!;
		expect(checkbox.getAttribute("role")).toBe("checkbox");
		expect(checkbox.getAttribute("aria-checked")).toBe("true");
		fireEvent.click(checkbox);
		expect(checkbox.getAttribute("aria-checked")).toBe("false");

		fireEvent.change(screen.getByLabelText("Target path"), { target: { value: "~/code/scratch" } });
		fireEvent.click(document.querySelector("[data-clone-submit]")!);
		await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ targetPath: `${HOME}/code/scratch`, initGit: false }));
	});
});

function socketToMany(entries: ReadonlyArray<{ node: FakeNode; name: string }>): () => WebSocketLike {
	return () => {
		const byId = new Map(entries.map((entry) => [entry.node.id, entry.node]));
		const routes = new Map<string, ReturnType<FakeNode["route"]>>();
		let channels = 0;
		const socket: WebSocketLike = {
			readyState: 0,
			onopen: null,
			onmessage: null,
			onclose: null,
			onerror: null,
			send(text: string) {
				const frame = JSON.parse(text) as { type: string; ref?: string; node?: string; channel?: string; body?: Body; code?: string };
				if (frame.type === "open" && frame.node) {
					const target = byId.get(frame.node);
					if (!target) return;
					const channel = `ch${++channels}`;
					const route = target.route(channel);
					route.onFrame = (body) => emit({ type: "frame", channel, body });
					route.onClose = (code) => emit({ type: "close", channel, code });
					routes.set(channel, route);
					emit({ type: "opened", ref: frame.ref, channel, node: target.id });
				} else if (frame.type === "frame") routes.get(frame.channel!)?.send(frame.body!);
				else if (frame.type === "close") routes.get(frame.channel!)?.close(frame.code!);
				else if (frame.type === "ping") emit({ type: "pong" });
			},
			close() {
				(socket as { readyState: number }).readyState = 3;
			},
		} as WebSocketLike;
		const emit = (frame: object) => {
			const data = JSON.stringify(frame);
			queueMicrotask(() => socket.onmessage?.(new MessageEvent("message", { data })));
		};
		queueMicrotask(() => {
			(socket as { readyState: number }).readyState = 1;
			socket.onopen?.(new Event("open"));
			emit({ type: "welcome", serverVersion: "0.9.0", transportVersion: 2, limits: { heartbeatSeconds: 20, maxFrameBytes: 2 << 20, maxChannels: 16 } });
			emit({ type: "nodes", items: entries.map((entry) => ({ id: entry.node.id, name: entry.name, online: true })) });
		});
		return socket;
	};
}

describe("Devices.tsx cloneNodeHome bug fix and folder-picker wiring", () => {
	it("passes cloneNode's own home and fs.readDir to CloneCheckoutDialog even when another node is managed (or none)", async () => {
		const fakeA = await FakeNode.create("node-a");
		const fakeB = await FakeNode.create("node-b");
		const baseWelcomeA = fakeA.welcome.bind(fakeA);
		fakeA.welcome = () => ({ ...baseWelcomeA(), home: "/Users/alice", clientRole: "admin" });
		const baseWelcomeB = fakeB.welcome.bind(fakeB);
		fakeB.welcome = () => ({ ...baseWelcomeB(), home: "/srv/beta", clientRole: "admin" });

		const readDirCalls: Array<{ node: string; path: string }> = [];
		const clonedParams: unknown[] = [];

		for (const [id, fake] of [
			["node-a", fakeA],
			["node-b", fakeB],
		] as const) {
			const baseOnMessage = fake.onMessage;
			fake.onMessage = (msg: ClientMessage, node: FakeNode) => {
				if ("id" in msg && msg.type === "fs.readDir") {
					readDirCalls.push({ node: id, path: msg.path });
					if (id === "node-b" && msg.path === "/srv/beta/code") {
						void node.send({
							type: "reply",
							id: msg.id,
							error: { code: "not_found", message: "ENOENT: /srv/beta/code" },
						} as NodeMessage);
						return;
					}
					const entries =
						id === "node-b" && msg.path === "/srv/beta"
							? [{ name: "projects", kind: "dir" as const, size: 0, mtimeMs: 1 }]
							: [];
					void node.send({ type: "reply", id: msg.id, result: { entries, truncated: false } } as NodeMessage);
					return;
				}
				if ("id" in msg && msg.type === "checkout.clone") {
					clonedParams.push({ node: id, url: msg.url, targetPath: msg.targetPath });
					void node.send({
						type: "reply",
						id: msg.id,
						result: { checkout: gitCheckout("c1", msg.targetPath) },
					} as NodeMessage);
					return;
				}
				baseOnMessage(msg, node);
			};
		}

		const store = new MemoryKeyStore();
		const clientId = await clientIdentity(store);
		fakeA.allowed.add(clientId.fingerprint);
		fakeB.allowed.add(clientId.fingerprint);
		await store.pin({ node: fakeA.id, fingerprint: fakeA.identity.fingerprint, publicKey: "ka", name: "Alice Mac", pinnedAt: 1 });
		await store.pin({ node: fakeB.id, fingerprint: fakeB.identity.fingerprint, publicKey: "kb", name: "Beta Linux", pinnedAt: 1 });

		let client: NodesClient | undefined;
		const factory = (options: ConstructorParameters<typeof NodesClient>[0]) => {
			client = new NodesClient({
				...options,
				store,
				label: "admin",
				socket: {
					create: socketToMany([
						{ node: fakeA, name: "Alice Mac" },
						{ node: fakeB, name: "Beta Linux" },
					]),
				},
			});
			return client;
		};

		const nodes: NodeSummary[] = [
			{ id: "node-a", name: "Alice Mac", online: true, readAccess: false, legacyDeviceIds: [], host: "alice.local", lastSeenAt: "2026-12-01T10:00:00Z" },
			{ id: "node-b", name: "Beta Linux", online: true, readAccess: false, legacyDeviceIds: [], host: "beta.local", lastSeenAt: "2026-12-01T10:00:00Z" },
		];
		const server = createFakeServer({ password: "pw", authenticated: true, nodes });
		const view = renderWithApi(
			<NodesClientFactory.Provider value={factory}>
				<WorkspaceRuntimeProvider>
					<NodesPage />
				</WorkspaceRuntimeProvider>
			</NodesClientFactory.Provider>,
			server.fetch,
			"/devices",
		);
		await waitFor(() => {
			expect(client?.channel("node-a")).toBeDefined();
			expect(client?.channel("node-b")).toBeDefined();
		});
		await waitFor(() => expect(document.querySelector("[data-clone-node='node-b']")).not.toBeNull());

		// Click Clone on node-b WITHOUT first selecting/managing node-b (previously passed home="/"!).
		fireEvent.click(document.querySelector("[data-clone-node='node-b']")!);
		const dialog = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-clone-checkout-dialog]");
			if (!el) throw new Error("clone dialog not open");
			return el;
		});

		// Target path defaults to ~/code (non-root home resolved from node-b!).
		const targetInput = within(dialog).getByLabelText("Target path") as HTMLInputElement;
		expect(targetInput.value).toBe("~/code");

		// Browse opens remote FolderPickerDialog backed by node-b's fs.readDir at /srv/beta.
		fireEvent.click(dialog.querySelector("[data-folder-browse]")!);
		const picker = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-dialog='folder-picker']");
			if (!el) throw new Error("picker not open");
			return el;
		});
		await waitFor(() => expect(picker.textContent).toContain("projects"));
		expect(readDirCalls.some((c) => c.node === "node-b" && c.path === "/srv/beta")).toBe(true);
		// Close picker and submit clone -> expands ~ using node-b's /srv/beta (NOT /Users/alice or /)!
		fireEvent.click(within(picker).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(document.querySelector("[data-dialog='folder-picker']")).toBeNull());

		fireEvent.change(within(dialog).getByLabelText("Repository URL"), { target: { value: "https://github.com/org/demo.git" } });
		expect(targetInput.value).toBe("~/code/demo");
		fireEvent.click(dialog.querySelector("[data-clone-submit]")!);
		await waitFor(() =>
			expect(clonedParams).toEqual([{ node: "node-b", url: "https://github.com/org/demo.git", targetPath: "/srv/beta/code/demo" }]),
		);

		view.unmount();
		client?.dispose();
		await act(() => settle(10));
	});
});

function EmptyRailHarness({ emptyNode, ops }: { emptyNode: NodeView; ops: RailOps }) {
	const inbox = useInbox([], undefined, false);
	return (
		<AgentRail
			nodes={[emptyNode]}
			agents={new Map()}
			inbox={inbox}
			currentNode="mac"
			currentPlace="other"
			railNodeOf={() => rail("mac", [])}
			homeOf={() => HOME}
			onHover={() => {}}
			onAgent={() => {}}
			onNode={() => {}}
			onPlace={() => {}}
			canClosePane={() => false}
			onClosePane={() => {}}
			onKill={() => {}}
			ops={ops}
			commands={{ current: {} }}
		/>
	);
}

describe("DraftThreadView & AgentSpawnDialog polish", () => {
	it("supports Browse folder in target menu, smart-matches existing checkouts, persists per-node recent folders, and keeps More options accessible", async () => {
		const repo = gitCheckout("a", `${HOME}/pika`);
		const onSubmitDraft = vi.fn(async () => {});
		const onOpenSpawnDialog = vi.fn();
		const listFolders = vi.fn(async (dir: string) =>
			dir === HOME ? ["scratch", "pika"] : dir === `${HOME}/scratch` ? ["demo"] : [],
		);

		const { unmount } = render(
			<DraftThreadView
				nodeId="node-mac"
				nodeName="macbook"
				home={HOME}
				checkouts={[repo]}
				listFolders={listFolders}
				onOpenSpawnDialog={onOpenSpawnDialog}
				onSubmitDraft={onSubmitDraft}
			/>,
		);

		// "More options…" is visible immediately in checkout mode too (not hidden in custom-only mode).
		const moreBtn = document.querySelector<HTMLButtonElement>("[data-draft-open-spawn-dialog]")!;
		expect(moreBtn).not.toBeNull();
		fireEvent.click(moreBtn);
		expect(onOpenSpawnDialog).toHaveBeenCalledTimes(1);

		// Open target dropdown -> click "Browse folder…" -> opens remote FolderPickerDialog.
		fireEvent.click(document.querySelector("[data-draft-worktree-picker]")!);
		fireEvent.click(await waitFor(() => {
			const opt = document.querySelector("[data-draft-browse-folder-option]");
			if (!opt) throw new Error("browse option missing");
			return opt;
		}));

		const picker = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-dialog='folder-picker']");
			if (!el) throw new Error("picker not open");
			return el;
		});
		// Starts in current checkout ~/pika; go up to ~, navigate into scratch -> select demo.
		fireEvent.click(picker.querySelector("[data-folder-picker-up]")!);
		fireEvent.doubleClick(await within(picker).findByRole("option", { name: "scratch" }));
		const demoOpt = await within(picker).findByRole("option", { name: "demo" });
		fireEvent.click(demoOpt);
		fireEvent.click(picker.querySelector("[data-folder-picker-confirm]")!);

		await waitFor(() => expect(document.querySelector("[data-dialog='folder-picker']")).toBeNull());
		const customInput = document.querySelector<HTMLInputElement>("[data-draft-custom-path-input]")!;
		expect(customInput.value).toBe("~/scratch/demo");
		expect(loadRecentFolders("node-mac")).toEqual([`${HOME}/scratch/demo`]);

		// Re-opening target menu shows "Recent folders" with ~/scratch/demo.
		fireEvent.click(document.querySelector("[data-draft-worktree-picker]")!);
		await waitFor(() => expect(document.querySelector(`[data-draft-recent-folder-option="${HOME}/scratch/demo"]`)).not.toBeNull());
		fireEvent.keyDown(document.querySelector("[data-draft-worktree-menu]")!, { key: "Escape" });

		// Smart-match: picking an existing checkout path via Browse switches back to that checkout target!
		unmount();
		const onPickNative = vi.fn(async () => `${HOME}/pika`);
		render(
			<DraftThreadView
				nodeId="node-mac"
				nodeName="macbook"
				home={HOME}
				checkouts={[repo]}
				onPickNative={onPickNative}
				onSubmitDraft={onSubmitDraft}
			/>,
		);
		// Start in custom mode, then Browse and pick ~/pika -> smart-matches checkout and shows isolated worktree toggle!
		fireEvent.click(document.querySelector("[data-draft-worktree-picker]")!);
		fireEvent.click(await screen.findByText("Custom path…"));
		expect(document.querySelector("[data-draft-worktree-toggle]")).toBeNull();
		fireEvent.click(document.querySelector("[data-folder-browse]")!);
		await waitFor(() => expect(document.querySelector("[data-draft-worktree-toggle]")).not.toBeNull());
		expect(document.querySelector("[data-draft-custom-path-input]")).toBeNull();
	});

	it("AgentSpawnDialog initializes cwd with ~ shorthand, supports Browse fill, and clears errors when editing cwd or name", async () => {
		const onSpawn = vi.fn(async () => {});
		const onPickNative = vi.fn(async () => `${HOME}/code/service`);

		render(
			<AgentSpawnDialog
				nodeName="mac"
				defaultCwd={`${HOME}/repo`}
				home={HOME}
				onPickNative={onPickNative}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);

		const cwdInput = document.querySelector<HTMLInputElement>("[data-spawn-cwd]")!;
		expect(cwdInput.value).toBe("~/repo");

		// Trigger validation error on relative cwd, then verify editing cwd clears it.
		fireEvent.change(cwdInput, { target: { value: "relative" } });
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		expect(await waitFor(() => document.querySelector("[data-spawn-error]")?.textContent)).toContain("absolute path");
		fireEvent.change(cwdInput, { target: { value: "~/repo" } });
		expect(document.querySelector("[data-spawn-error]")).toBeNull();

		// Trigger validation error again, then verify editing name clears it too.
		fireEvent.change(cwdInput, { target: { value: "relative" } });
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		expect(await waitFor(() => document.querySelector("[data-spawn-error]"))).not.toBeNull();
		fireEvent.change(document.querySelector("[data-spawn-name]")!, { target: { value: "Build Fix" } });
		expect(document.querySelector("[data-spawn-error]")).toBeNull();

		// Browse fills cwd with ~ shorthand and submit expands to absolute path.
		fireEvent.click(document.querySelector("[data-folder-browse]")!);
		await waitFor(() => expect(cwdInput.value).toBe("~/code/service"));
		fireEvent.click(document.querySelector("[data-spawn-submit]")!);
		await waitFor(() => expect(onSpawn).toHaveBeenCalledWith({ cwd: `${HOME}/code/service`, name: "Build Fix" }));
	});

	it("AgentSpawnDialog does not auto-open floating folder suggestions on initial autoFocus until edited or ArrowDown", async () => {
		const listFolders = vi.fn(async (dir: string) => (dir === HOME ? ["repo", "scratch"] : dir === `${HOME}/repo` ? ["src"] : []));

		render(
			<AgentSpawnDialog
				nodeName="mac"
				defaultCwd={`${HOME}/repo`}
				home={HOME}
				listFolders={listFolders}
				onSpawn={async () => {}}
				onCancel={() => {}}
			/>,
		);

		const cwdInput = document.querySelector<HTMLInputElement>("[data-spawn-cwd]")!;
		await waitFor(() => expect(document.activeElement).toBe(cwdInput));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(listFolders).not.toHaveBeenCalled();
		expect(document.querySelector("[data-folder-suggestions]")).toBeNull();

		// Editing the path opens floating suggestions cleanly.
		fireEvent.change(cwdInput, { target: { value: "~/r" } });
		await waitFor(() => expect(listFolders).toHaveBeenCalledWith(HOME));
		await waitFor(() => expect(document.querySelector("[data-folder='repo']")).not.toBeNull());
	});

	it("DraftThreadView initializes custom directory input with ~ shorthand matching the target trigger", async () => {
		const onSubmitDraft = vi.fn(async () => {});
		render(<DraftThreadView nodeId="node-empty" nodeName="macbook" home={HOME} checkouts={[]} onSubmitDraft={onSubmitDraft} />);

		expect(document.querySelector("[data-draft-worktree-picker]")!.textContent).toContain("~");
		const customInput = document.querySelector<HTMLInputElement>("[data-draft-custom-path-input]")!;
		expect(customInput.value).toBe("~");

		fireEvent.change(document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!, { target: { value: "Hello home" } });
		fireEvent.click(document.querySelector("[data-composer-send]")!);
		await waitFor(() => expect(onSubmitDraft).toHaveBeenCalledWith(expect.objectContaining({ cwd: HOME, message: "Hello home" })));
	});

	it("rail menus use unified Clone or Create Repository labels while keeping menu IDs", () => {
		const nMenu = nodeMenu(
			{ nodeName: "mac", connected: true, canCheckouts: true, pinned: true, foldable: true, folded: false },
			{ newTerminal: () => {}, addCheckout: () => {}, cloneCheckout: () => {}, copyFingerprint: () => {}, repair: () => {}, fold: () => {} },
		);
		const cloneEntry = nMenu.find((e) => typeof e === "object" && e !== null && "id" in e && e.id === "clone-checkout");
		expect(cloneEntry && typeof cloneEntry === "object" && "label" in cloneEntry ? cloneEntry.label : undefined).toBe(
			"Clone or Create Repository…",
		);

		const bgMenu = sidebarBackgroundMenu(
			{
				groupBy: "project",
				groupByOptions: [{ id: "project", label: "Project" }],
				canNewThread: true,
				checkoutNodes: [{ id: "n1", name: "mac" }],
				hasFoldedGroups: false,
				canCollapseAll: false,
			},
			{ addCheckout: () => {}, cloneCheckout: () => {}, setGroupBy: () => {} },
		);
		const bgClone = bgMenu.find((e) => typeof e === "object" && e !== null && "id" in e && e.id === "clone-checkout");
		expect(bgClone && typeof bgClone === "object" && "label" in bgClone ? bgClone.label : undefined).toBe(
			"Clone or Create Repository…",
		);
	});

	it("AgentRail empty state exposes Clone or create… beside Add Repository… and unifies Add Project menu labels", () => {
		const addCheckout = vi.fn();
		const cloneCheckout = vi.fn();
		const emptyNode = {
			info: { id: "mac", name: "mac", online: true },
			pin: { node: "mac", fingerprint: "f".repeat(64), publicKey: "k", name: "mac", pinnedAt: 0 },
			link: { kind: "ready", nodeFingerprint: "f".repeat(64), welcome: { home: HOME } },
			terminals: [],
			agents: [],
			listed: true,
			agentsListed: true,
			epoch: 1,
		} as unknown as NodeView;
		const ops = {
			can: () => true,
			connected: () => true,
			fingerprint: () => "f".repeat(64),
			newTerminal: vi.fn(),
			addCheckout,
			cloneCheckout,
			newWorktree: vi.fn(),
			revealPlace: vi.fn(),
			renameProject: vi.fn(),
			setCollapsed: vi.fn(),
			renameCheckout: vi.fn(),
			checkoutSettings: vi.fn(),
			keepCheckout: vi.fn(),
			hideCheckout: vi.fn(),
			removeWorktree: vi.fn(),
			renameAgent: vi.fn(),
			markRead: vi.fn(),
			markUnread: vi.fn(),
			split: vi.fn(),
			restart: vi.fn(),
			repair: vi.fn(),
		} as unknown as RailOps;

		const { container } = render(<EmptyRailHarness emptyNode={emptyNode} ops={ops} />);

		fireEvent.click(container.querySelector("[data-empty-clone-checkout]")!);
		expect(cloneCheckout).toHaveBeenCalledWith("mac");

		fireEvent.click(container.querySelector("[data-rail-add-project]")!);
		const menu = document.querySelector<HTMLElement>("[data-add-project-menu]")!;
		expect(within(menu).getByRole("menuitem", { name: "Add Existing Repository…" })).toBeTruthy();
		expect(within(menu).getByRole("menuitem", { name: "Clone or Create Repository…" })).toBeTruthy();
	});

	it("DraftThreadView falls back cleanly to FolderPickerDialog when native Browse folder fails in target menu", async () => {
		const onPickNative = vi.fn(async () => {
			throw new Error("OS dialog unavailable");
		});
		const listFolders = vi.fn(async (dir: string) => (dir === HOME ? ["fallback-dir"] : []));

		render(
			<DraftThreadView
				nodeId="node-local"
				nodeName="macbook"
				home={HOME}
				checkouts={[]}
				onPickNative={onPickNative}
				listFolders={listFolders}
				onSubmitDraft={async () => {}}
			/>,
		);

		fireEvent.click(document.querySelector("[data-draft-worktree-picker]")!);
		fireEvent.click(await waitFor(() => {
			const opt = document.querySelector("[data-draft-browse-folder-option]");
			if (!opt) throw new Error("browse option missing");
			return opt;
		}));

		const picker = await waitFor(() => {
			const el = document.querySelector<HTMLElement>("[data-dialog='folder-picker']");
			if (!el) throw new Error("fallback picker did not open");
			return el;
		});
		expect(picker.textContent).toContain("OS dialog unavailable");
		expect(await within(picker).findByRole("option", { name: "fallback-dir" })).toBeTruthy();
	});
});
